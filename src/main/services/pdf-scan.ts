/**
 * Telling whether a PDF is a pure scan, and finding the JPEG of each of its pages. A PDF is a scan when every
 * page paints exactly one image, a JPEG a reader can show as it is, over the whole page, and nothing else
 * visible: then each page's JPEG stream is the page, and can be copied byte for byte into a CBZ. Anything
 * else (text, drawings, several images, masks, rotated or trimmed pages, CMYK JPEGs, other image codecs,
 * encryption) makes the whole PDF unsupported. The PDF is read with `pdf-lib` and its content streams by
 * `pdf-content.ts`; nothing is rendered. Reads untrusted input, so everything is bounded.
 * @module
 */
import { inflateSync, constants as zlibConstants } from 'node:zlib';
import {
  type PDFContext,
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  ParseSpeeds,
} from 'pdf-lib';

import { t } from '../../shared/i18n';
import { MAX_ENTRY_SIZE, readWholeFile } from './comic-archive';
import { MAX_IMAGE_PIXELS, readImageSize } from './image-size';
import { isPlainJpeg, readJpegInfo } from './jpeg-info';
import {
  type ContentEnv,
  type ContentIssue,
  type FormInfo,
  type Matrix,
  type PlacedImage,
  type Rect,
  type XObjectInfo,
  IDENTITY,
  intersectRects,
  interpretContent,
  isAxisAligned,
  MAX_PAGE_CONTENT_BYTES,
  rectArea,
  unitSquareBounds,
} from './pdf-content';

/** Most pages a PDF may have to be considered: a book is a few hundred. */
export const MAX_PDF_PAGES = 10_000;
/** Most decoded content bytes read over a whole PDF (512 MiB): a pure scan's pages hold a few lines each. */
export const MAX_PDF_CONTENT_BYTES = 512 * 1024 * 1024;
/** Deepest nesting of page tree nodes read. */
const MAX_TREE_DEPTH = 32;
/** Most page tree nodes (inner and leaves) read. */
const MAX_TREE_NODES = 2 * MAX_PDF_PAGES;
/** Most unsupported pages looked for: the scan stops after that many, since one more won't change the answer. */
export const MAX_UNSUPPORTED_PAGES = 20;
/** Most annotations looked at on a page. */
const MAX_ANNOTATIONS = 1000;
/** Most content streams a page may be made of. */
const MAX_CONTENT_STREAMS = 1000;
/**
 * The share of the page the image must cover, and of the image the page must show: a copy of the image shows
 * the whole of it, so it must be what the reader shows (less than 2 % trimmed, or left bare).
 */
export const MIN_COVERAGE = 0.98;

/** Why a page can't be copied as it is. */
export type PageIssue =
  | ContentIssue
  | 'noImage'
  | 'multipleImages'
  | 'rotated'
  | 'pageBox'
  | 'content'
  | 'annotation'
  | 'imageFormat'
  | 'imageGeometry'
  | 'unreadable';

/** What a scan leaves to its caller. */
export interface ScanContext {
  /** Aborted to stop the scan before its next page. */
  signal: AbortSignal;
  /** Called after each page with the number of pages done and the total. */
  progress(processed: number, total: number): void;
}

/** The result of {@link scanPdf}. */
export type PdfScan =
  | { status: 'cancelled' }
  | {
      status: 'scanned';
      /** Pages of the PDF. */
      pageCount: number;
      /** Pages that are not a scanned image (all of them for an encrypted PDF); only the first `MAX_UNSUPPORTED_PAGES` are looked for, see `truncated`. */
      unsupportedPages: number;
      /** True when the scan stopped at `MAX_UNSUPPORTED_PAGES` unsupported pages: `unsupportedPages` is then "at least", and `jpegs` and `issues` only cover the pages looked at. */
      truncated: boolean;
      /** True when every page is a scanned image but the JPEGs to write add up to more than the PDF's size allows (one image painted on many pages): not converted. */
      oversized: boolean;
      /** The most bytes of JPEG a conversion may write: the PDF's size plus 5 % (at least 1 MiB). */
      outputLimit: number;
      /** The JPEG stream of each page, as the PDF holds it; null for a page that isn't a scanned image. */
      jpegs: Array<Uint8Array | null>;
      /** What rules out each page; null for a page that is a scanned image. */
      issues: Array<PageIssue | null>;
    };

/** Whether a finished scan found a PDF that can be copied page by page: at least one page, every one a scanned image, and a CBZ no larger than the PDF allows. */
export function isConvertible(scan: Extract<PdfScan, { status: 'scanned' }>): boolean {
  return scan.pageCount > 0 && scan.unsupportedPages === 0 && !scan.oversized;
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

function nameOf(ctx: PDFContext, value: unknown): string | undefined {
  const resolved = ctx.lookup(value as never);
  return resolved instanceof PDFName ? resolved.decodeText() : undefined;
}

function numberOf(ctx: PDFContext, value: unknown): number | undefined {
  const resolved = ctx.lookup(value as never);
  return resolved instanceof PDFNumber ? resolved.asNumber() : undefined;
}

function dictOf(ctx: PDFContext, value: unknown): PDFDict | undefined {
  const resolved = ctx.lookup(value as never);
  return resolved instanceof PDFDict ? resolved : undefined;
}

/** Whether the dictionary holds `key` with a value other than null. */
function has(ctx: PDFContext, dict: PDFDict, key: string): boolean {
  const value = ctx.lookup(dict.get(PDFName.of(key)));
  return value !== undefined && value !== PDFNull;
}

/** The `count` numbers of an array, or undefined when it isn't one of that length. */
function numbersOf(ctx: PDFContext, value: unknown, count: number): number[] | undefined {
  const array = ctx.lookup(value as never);
  if (!(array instanceof PDFArray) || array.size() !== count) return undefined;
  const numbers: number[] = [];
  for (let i = 0; i < count; i++) {
    const n = numberOf(ctx, array.get(i));
    if (n === undefined || !Number.isFinite(n)) return undefined;
    numbers.push(n);
  }
  return numbers;
}

/** A box `[x0 y0 x1 y1]` of an array of four numbers, its corners put in order. */
function rectOf(ctx: PDFContext, value: unknown): Rect | undefined {
  const n = numbersOf(ctx, value, 4);
  return n ? [Math.min(n[0]!, n[2]!), Math.min(n[1]!, n[3]!), Math.max(n[0]!, n[2]!), Math.max(n[1]!, n[3]!)] : undefined;
}

/** An entry of a page dictionary, or of the nearest ancestor that has one (`MediaBox`, `CropBox`, `Rotate`, `Resources`). */
function inherited(ctx: PDFContext, page: PDFDict, key: PDFName): unknown {
  let node: PDFDict | undefined = page;
  // The depth is bounded: a /Parent that loops back must not loop here.
  for (let depth = 0; node && depth < 64; depth++) {
    const value = node.get(key);
    if (value !== undefined) return value;
    node = dictOf(ctx, node.get(PDFName.Parent));
  }
  return undefined;
}

/** The filters of a stream's `/Filter`, in order. */
function filtersOf(ctx: PDFContext, dict: PDFDict): string[] | undefined {
  const value = ctx.lookup(dict.get(PDFName.of('Filter')));
  if (value === undefined || value === PDFNull) return [];
  if (value instanceof PDFName) return [value.decodeText()];
  if (!(value instanceof PDFArray) || value.size() > 8) return undefined;
  const names: string[] = [];
  for (let i = 0; i < value.size(); i++) {
    const name = nameOf(ctx, value.get(i));
    if (name === undefined) return undefined;
    names.push(name);
  }
  return names;
}

/**
 * The decoded content of a stream within `maxBytes`: stored as it is or Flate coded (no predictor), the two
 * ways content streams are written; null for any other filter, a stream too large once inflated, or a corrupt one.
 * The inflation is capped, so a stream built to expand enormously can't exhaust memory, and what it costs (the
 * bytes produced, or the cap when it was reached, or the bytes of a corrupt stream read) is added to `spent`, which
 * is what `MAX_PDF_CONTENT_BYTES` bounds, whether the stream was usable or not.
 */
function decodeContent(ctx: PDFContext, stream: PDFStream, maxBytes: number, spent: Spent): Uint8Array | null {
  if (!(stream instanceof PDFRawStream)) return null;
  maxBytes = Math.min(maxBytes, MAX_PDF_CONTENT_BYTES - spent.bytes);
  if (maxBytes <= 0) return null;
  const filters = filtersOf(ctx, stream.dict);
  if (!filters || filters.length > 1) return null;
  if (filters.length === 0) {
    spent.bytes += Math.min(stream.contents.length, maxBytes);
    return stream.contents.length <= maxBytes ? stream.contents : null;
  }
  if (filters[0] !== 'FlateDecode' && filters[0] !== 'Fl') return null;
  // The parameters are a dictionary, or an array with one per filter (`[ null ]` is common): none may ask for a predictor.
  const parameters = ctx.lookup(stream.dict.get(PDFName.of('DecodeParms')));
  const entries = parameters instanceof PDFArray && parameters.size() <= 8 ? parameters.asArray().map((entry) => ctx.lookup(entry)) : [parameters];
  for (const entry of entries) {
    if (entry === undefined || entry === PDFNull) continue;
    if (!(entry instanceof PDFDict)) return null;
    const predictor = numberOf(ctx, entry.get(PDFName.of('Predictor')));
    if (predictor !== undefined && predictor > 1) return null;
  }
  try {
    // A stream cut short still gives what it holds, as readers do.
    const inflated = inflateSync(stream.contents, { maxOutputLength: maxBytes, finishFlush: zlibConstants.Z_SYNC_FLUSH });
    spent.bytes += inflated.length;
    return inflated;
  } catch (error) {
    // The cap was reached (the whole of it was produced), or the stream is corrupt (what was read of it is charged).
    spent.bytes += (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? maxBytes : stream.contents.length;
    return null;
  }
}

/** What the scan of a PDF has spent so far. */
interface Spent {
  /** Content bytes decoded, or attempted, over the whole PDF. */
  bytes: number;
}

/** The default `/Decode` array of an image with `components` components: `[0 1]` for each. */
function isDefaultDecode(ctx: PDFContext, value: unknown, components: number): boolean {
  const decode = numbersOf(ctx, value, components * 2);
  return decode !== undefined && decode.every((n, i) => n === i % 2);
}

/**
 * The number of components the image's `/ColorSpace` gives, for the colour spaces a plain JPEG goes with:
 * gray and RGB, calibrated or ICC based (the profile is not carried by a raw copy of the JPEG). Null for
 * CMYK, indexed, separation, Lab, a space named in the resources, or none.
 */
function colorSpaceComponents(ctx: PDFContext, value: unknown): number | null {
  const space = ctx.lookup(value as never);
  if (space instanceof PDFName) {
    const name = space.decodeText();
    if (name === 'DeviceGray' || name === 'CalGray') return 1;
    if (name === 'DeviceRGB' || name === 'CalRGB') return 3;
    return null;
  }
  if (!(space instanceof PDFArray) || space.size() < 2) return null;
  const family = nameOf(ctx, space.get(0));
  if (family === 'CalGray') return 1;
  if (family === 'CalRGB') return 3;
  if (family === 'ICCBased') {
    const profile = ctx.lookup(space.get(1));
    const n = profile instanceof PDFStream ? numberOf(ctx, profile.dict.get(PDFName.of('N'))) : undefined;
    return n === 1 || n === 3 ? n : null;
  }
  return null;
}

/**
 * Whether the image's `/DecodeParms` ask for no colour transform (`/ColorTransform 0`): a three-component JPEG is
 * then RGB as stored, where a reader that goes by the file alone (no Adobe marker) takes it for YCbCr.
 */
function asksNoColorTransform(ctx: PDFContext, dict: PDFDict): boolean {
  const parameters = ctx.lookup(dict.get(PDFName.of('DecodeParms')));
  const entries = parameters instanceof PDFArray && parameters.size() <= 8 ? parameters.asArray().map((entry) => ctx.lookup(entry)) : [parameters];
  return entries.some((entry) => entry instanceof PDFDict && numberOf(ctx, entry.get(PDFName.of('ColorTransform'))) === 0);
}

/** The JPEG of an image XObject when a reader shows it as it is; null (with what was wrong) otherwise. */
function plainJpegOf(ctx: PDFContext, stream: PDFStream): Uint8Array | null {
  if (!(stream instanceof PDFRawStream)) return null;
  const dict = stream.dict;
  const filters = filtersOf(ctx, dict);
  if (!filters || filters.length !== 1 || filters[0] !== 'DCTDecode') return null;
  // Masks, soft masks and optional content change what shows of the image.
  if (['SMask', 'Mask', 'OC', 'Alternates'].some((key) => has(ctx, dict, key))) return null;
  const imageMask = ctx.lookup(dict.get(PDFName.of('ImageMask')));
  if (imageMask instanceof PDFBool && imageMask.asBoolean()) return null;

  const bytes = stream.contents;
  if (bytes.length === 0 || bytes.length > MAX_ENTRY_SIZE) return null;
  const info = readJpegInfo(bytes);
  const size = readImageSize(bytes);
  if (!info || !size || !isPlainJpeg(info)) return null;
  if (size.width !== info.width || size.height !== info.height || size.width * size.height > MAX_IMAGE_PIXELS) return null;
  if (numberOf(ctx, dict.get(PDFName.of('Width'))) !== info.width || numberOf(ctx, dict.get(PDFName.of('Height'))) !== info.height) {
    return null;
  }
  if (colorSpaceComponents(ctx, dict.get(PDFName.of('ColorSpace'))) !== info.components) return null;
  // The Adobe marker, when there is one, wins over the dictionary: only without it does `/ColorTransform 0` change the colours.
  if (info.components === 3 && info.adobeTransform === null && asksNoColorTransform(ctx, dict)) return null;
  if (has(ctx, dict, 'Decode') && !isDefaultDecode(ctx, dict.get(PDFName.of('Decode')), info.components)) return null;
  return bytes;
}

/**
 * The resources of a content stream as the interpreter reads them. `images` collects the image streams
 * named, by object number; `fallback` stands for the resources of the page when a form has none of its own.
 */
function makeEnv(ctx: PDFContext, resources: PDFDict | undefined, images: Map<string, PDFStream>, spent: Spent): ContentEnv {
  return {
    xobject(name): XObjectInfo | null {
      const entry = dictOf(ctx, resources?.get(PDFName.of('XObject')))?.get(PDFName.of(name));
      if (entry === undefined) return null;
      const object = ctx.lookup(entry);
      if (!(object instanceof PDFStream)) return { kind: 'other' };
      const id = entry instanceof PDFRef ? entry.tag : `direct:${name}`;
      const subtype = nameOf(ctx, object.dict.get(PDFName.of('Subtype')));
      if (subtype === 'Image') {
        images.set(id, object);
        return { kind: 'image', id };
      }
      if (subtype !== 'Form') return { kind: 'other' };
      const form: FormInfo = {
        id,
        matrix: (numbersOf(ctx, object.dict.get(PDFName.of('Matrix')), 6) as unknown as Matrix | undefined) ?? IDENTITY,
        bbox: rectOf(ctx, object.dict.get(PDFName.of('BBox'))) ?? null,
        hidden: has(ctx, object.dict, 'OC'),
        content: (maxBytes) => decodeContent(ctx, object, maxBytes, spent),
        env: makeEnv(ctx, dictOf(ctx, object.dict.get(PDFName.Resources)) ?? resources, images, spent),
      };
      return { kind: 'form', form };
    },
    isPlainGraphicsState(name) {
      const state = dictOf(ctx, dictOf(ctx, resources?.get(PDFName.of('ExtGState')))?.get(PDFName.of(name)));
      if (!state) return false;
      for (const key of ['CA', 'ca']) {
        if (has(ctx, state, key) && numberOf(ctx, state.get(PDFName.of(key))) !== 1) return false;
      }
      if (has(ctx, state, 'SMask') && nameOf(ctx, state.get(PDFName.of('SMask'))) !== 'None') return false;
      if (has(ctx, state, 'BM')) {
        const mode = nameOf(ctx, state.get(PDFName.of('BM')));
        if (mode !== 'Normal' && mode !== 'Compatible') return false;
      }
      return true;
    },
  };
}

/** The page's content streams decoded and joined with a space, within `MAX_PAGE_CONTENT_BYTES`; null when they can't be read. */
function pageContent(ctx: PDFContext, page: PDFDict, spent: Spent): Uint8Array | null {
  const contents = ctx.lookup(page.get(PDFName.Contents));
  if (contents === undefined) return new Uint8Array(0);
  const streams: PDFStream[] = [];
  if (contents instanceof PDFStream) {
    streams.push(contents);
  } else if (contents instanceof PDFArray && contents.size() <= MAX_CONTENT_STREAMS) {
    for (let i = 0; i < contents.size(); i++) {
      const stream = ctx.lookup(contents.get(i));
      if (!(stream instanceof PDFStream)) return null;
      streams.push(stream);
    }
  } else {
    return null;
  }
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const stream of streams) {
    const decoded = decodeContent(ctx, stream, MAX_PAGE_CONTENT_BYTES - total, spent);
    if (decoded === null) return null;
    total += decoded.length + 1;
    parts.push(decoded, new Uint8Array([0x20]));
  }
  return Buffer.concat(parts);
}

/** Whether the page shows something besides its content: any annotation other than a link or a popup, unless hidden. */
function hasVisibleAnnotations(ctx: PDFContext, page: PDFDict): boolean {
  const annotations = ctx.lookup(page.get(PDFName.Annots));
  if (!(annotations instanceof PDFArray)) return false;
  if (annotations.size() > MAX_ANNOTATIONS) return true;
  for (let i = 0; i < annotations.size(); i++) {
    const annotation = dictOf(ctx, annotations.get(i));
    if (!annotation) continue;
    const subtype = nameOf(ctx, annotation.get(PDFName.of('Subtype')));
    if (subtype === 'Link' || subtype === 'Popup') continue;
    const flags = numberOf(ctx, annotation.get(PDFName.of('F'))) ?? 0;
    // Hidden (bit 2) and NoView (bit 6) annotations don't show.
    if ((flags & 2) === 0 && (flags & 32) === 0) return true;
  }
  return false;
}

/** The area of the page a reader shows: the crop box within the media box. */
function pageBoxOf(ctx: PDFContext, page: PDFDict): Rect | null {
  const media = rectOf(ctx, inherited(ctx, page, PDFName.MediaBox));
  if (!media) return null;
  const crop = rectOf(ctx, inherited(ctx, page, PDFName.CropBox));
  const box = crop ? intersectRects(media, crop) : media;
  return rectArea(box) > 0 ? box : null;
}

/** Whether the image is drawn upright over the page: not rotated or flipped, covering `MIN_COVERAGE` of the page without being trimmed by more than that. */
function coversPage(image: PlacedImage, pageBox: Rect): boolean {
  const m = image.matrix;
  if (!isAxisAligned(m) || m[0] <= 0 || m[3] <= 0) return false;
  const bounds = unitSquareBounds(m);
  const area = rectArea(bounds);
  if (!(area > 0)) return false;
  let visible = intersectRects(bounds, pageBox);
  if (image.clip) visible = intersectRects(visible, image.clip);
  const shown = rectArea(visible);
  return shown / area >= MIN_COVERAGE && shown / rectArea(pageBox) >= MIN_COVERAGE;
}

/** Looks at one page: its JPEG when it is a scanned image, else what rules it out. `spent` counts the content read so far in the whole PDF. */
function scanPage(ctx: PDFContext, page: PDFDict, spent: Spent): { jpeg: Uint8Array } | { issue: PageIssue } {
  const rotation = numberOf(ctx, inherited(ctx, page, PDFName.Rotate)) ?? 0;
  if (rotation % 360 !== 0) return { issue: 'rotated' };
  const pageBox = pageBoxOf(ctx, page);
  if (!pageBox) return { issue: 'pageBox' };
  if (hasVisibleAnnotations(ctx, page)) return { issue: 'annotation' };
  if (spent.bytes >= MAX_PDF_CONTENT_BYTES) return { issue: 'limits' };

  const content = pageContent(ctx, page, spent);
  if (content === null) return { issue: 'content' };
  const images = new Map<string, PDFStream>();
  const resources = dictOf(ctx, inherited(ctx, page, PDFName.Resources));
  const result = interpretContent(content, makeEnv(ctx, resources, images, spent));

  if (result.issue) return { issue: result.issue };
  if (result.images.length === 0) return { issue: 'noImage' };
  if (result.images.length > 1) return { issue: 'multipleImages' };

  const placed = result.images[0]!;
  const stream = images.get(placed.id);
  const jpeg = stream ? plainJpegOf(ctx, stream) : null;
  if (!jpeg) return { issue: 'imageFormat' };
  if (!coversPage(placed, pageBox)) return { issue: 'imageGeometry' };
  return { jpeg };
}

/** What a scan that looked at no page says (an encrypted PDF, a document with too many pages): every page counts as unsupported. */
function unsupported(pageCount: number, outputLimit: number): PdfScan {
  return {
    status: 'scanned',
    pageCount,
    unsupportedPages: pageCount,
    truncated: false,
    oversized: false,
    outputLimit,
    jpegs: new Array<Uint8Array | null>(pageCount).fill(null),
    issues: new Array<PageIssue | null>(pageCount).fill('unreadable'),
  };
}

/** The result of {@link pageLeaves}: the pages in reading order, or why the tree can't be trusted. */
type PageTree = { leaves: PDFDict[] } | { tooMany: true } | { unreliable: true };

/**
 * The pages of the document, in reading order, from its page tree, which is untrusted: pdf-lib's own `getPages()`
 * has no guard against a node listed several times (a tiny file then expands to billions of pages) or against
 * a loop. The tree is walked here with an explicit stack, each node read once (a node reached twice makes the
 * tree unreliable), within `MAX_TREE_DEPTH` and `MAX_TREE_NODES`, and stops at `MAX_PDF_PAGES` pages. A node with
 * no `/Kids` is a page, whatever its `/Type` says, as pdf.js (which the reader uses) takes it, and the pages found
 * must be as many as the root's `/Count`, or a page the reader shows would be left out of the copy.
 */
function pageLeaves(ctx: PDFContext, catalog: PDFDict): PageTree {
  const rootEntry = catalog.get(PDFName.of('Pages'));
  const root = dictOf(ctx, rootEntry);
  if (!root) return { unreliable: true };
  const expected = numberOf(ctx, root.get(PDFName.of('Count')));
  const leaves: PDFDict[] = [];
  const seen = new Set<unknown>();
  const stack: Array<{ entry: unknown; depth: number }> = [{ entry: rootEntry, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const { entry, depth } = stack.pop()!;
    // An object is read once: a repeat is a shared node or a loop, which a page tree has none of.
    const key = entry instanceof PDFRef ? entry.tag : entry;
    if (seen.has(key)) return { unreliable: true };
    seen.add(key);
    if (++nodes > MAX_TREE_NODES || depth > MAX_TREE_DEPTH) return { unreliable: true };
    const node = dictOf(ctx, entry);
    if (!node) return { unreliable: true };
    const kids = ctx.lookup(node.get(PDFName.of('Kids')));
    if (kids === undefined || kids === PDFNull) {
      leaves.push(node);
      if (leaves.length > MAX_PDF_PAGES) return { tooMany: true };
      continue;
    }
    if (!(kids instanceof PDFArray) || kids.size() > MAX_TREE_NODES) return { unreliable: true };
    // Pushed backwards, so that the first kid is read first.
    for (let i = kids.size() - 1; i >= 0; i--) stack.push({ entry: kids.get(i), depth: depth + 1 });
  }
  return leaves.length === expected ? { leaves } : { unreliable: true };
}

/**
 * Scans the PDF in `bytes` page by page: which pages are a scanned image and what their JPEG is. Reports
 * each page through `context.progress` and yields to the event loop between pages, so a stop (`context.signal`)
 * takes effect before the next one. Stops after `MAX_UNSUPPORTED_PAGES` unsupported pages (`truncated`), and finds
 * a PDF whose JPEGs, painted once per page they appear on, would add up to more than `outputLimit` `oversized`.
 * Rejects with a translated error for data that isn't a readable PDF or whose page tree can't be trusted.
 * Loading the document can't be interrupted: a stop asked meanwhile takes effect once it is loaded.
 */
export async function scanPdfBytes(bytes: Uint8Array, context: ScanContext): Promise<PdfScan> {
  const outputLimit = Math.max(Math.floor(bytes.length * 1.05), 1024 * 1024);
  let document: PDFDocument;
  try {
    // Encryption is looked at below, not refused here: the page count still tells how much isn't a scan.
    document = await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      updateMetadata: false,
      throwOnInvalidObject: false,
      parseSpeed: ParseSpeeds.Fast,
    });
  } catch {
    throw new Error(t('errors:pdfConversion.unreadable'));
  }
  if (context.signal.aborted) return { status: 'cancelled' };
  const ctx = document.context;
  let tree: PageTree;
  try {
    tree = pageLeaves(ctx, document.catalog);
  } catch {
    tree = { unreliable: true };
  }
  if ('tooMany' in tree) return unsupported(MAX_PDF_PAGES + 1, outputLimit);
  if ('unreliable' in tree) {
    // Nothing is known of an encrypted PDF's pages, and it isn't converted anyway.
    if (document.isEncrypted) return unsupported(0, outputLimit);
    throw new Error(t('errors:pdfConversion.pageTree'));
  }
  const pages = tree.leaves;
  if (document.isEncrypted) return unsupported(pages.length, outputLimit);

  const spent: Spent = { bytes: 0 };
  const jpegs: Array<Uint8Array | null> = [];
  const issues: Array<PageIssue | null> = [];
  let unsupportedPages = 0;
  let truncated = false;
  let output = 0;
  for (const [index, page] of pages.entries()) {
    if (context.signal.aborted) return { status: 'cancelled' };
    let outcome: { jpeg: Uint8Array } | { issue: PageIssue };
    try {
      outcome = scanPage(ctx, page, spent);
    } catch {
      outcome = { issue: 'unreadable' };
    }
    jpegs.push('jpeg' in outcome ? outcome.jpeg : null);
    issues.push('issue' in outcome ? outcome.issue : null);
    if ('jpeg' in outcome) output += outcome.jpeg.length;
    else unsupportedPages++;
    context.progress(index + 1, pages.length);
    // One more unsupported page can't change the answer: a PDF of thousands of pages sharing one bad stream is not read to the end.
    if (unsupportedPages >= MAX_UNSUPPORTED_PAGES && index + 1 < pages.length) {
      truncated = true;
      break;
    }
    await yieldToEventLoop();
  }
  return { status: 'scanned', pageCount: pages.length, unsupportedPages, truncated, oversized: output > outputLimit, outputLimit, jpegs, issues };
}

/** Scans the PDF file at `filePath` (read whole, within `MAX_WHOLE_FILE_SIZE`); see {@link scanPdfBytes}. */
export async function scanPdf(filePath: string, context: ScanContext): Promise<PdfScan> {
  return scanPdfBytes(await readWholeFile(filePath), context);
}
