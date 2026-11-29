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
      /** Pages that are not a scanned image (all of them for an encrypted PDF). */
      unsupportedPages: number;
      /** The JPEG stream of each page, as the PDF holds it; null for a page that isn't a scanned image. */
      jpegs: Array<Uint8Array | null>;
      /** What rules out each page; null for a page that is a scanned image. */
      issues: Array<PageIssue | null>;
    };

/** Whether a finished scan found a PDF that can be copied page by page: at least one page, every one a scanned image. */
export function isConvertible(scan: Extract<PdfScan, { status: 'scanned' }>): boolean {
  return scan.pageCount > 0 && scan.unsupportedPages === 0;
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
 * The inflation is capped, so a stream built to expand enormously can't exhaust memory.
 */
function decodeContent(ctx: PDFContext, stream: PDFStream, maxBytes: number): Uint8Array | null {
  if (!(stream instanceof PDFRawStream)) return null;
  const filters = filtersOf(ctx, stream.dict);
  if (!filters || filters.length > 1) return null;
  if (filters.length === 0) return stream.contents.length <= maxBytes ? stream.contents : null;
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
    return inflateSync(stream.contents, { maxOutputLength: maxBytes, finishFlush: zlibConstants.Z_SYNC_FLUSH });
  } catch {
    return null;
  }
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
  if (has(ctx, dict, 'Decode') && !isDefaultDecode(ctx, dict.get(PDFName.of('Decode')), info.components)) return null;
  return bytes;
}

/**
 * The resources of a content stream as the interpreter reads them. `images` collects the image streams
 * named, by object number; `fallback` stands for the resources of the page when a form has none of its own.
 */
function makeEnv(ctx: PDFContext, resources: PDFDict | undefined, images: Map<string, PDFStream>): ContentEnv {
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
        content: (maxBytes) => decodeContent(ctx, object, maxBytes),
        env: makeEnv(ctx, dictOf(ctx, object.dict.get(PDFName.Resources)) ?? resources, images),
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
function pageContent(ctx: PDFContext, page: PDFDict): Uint8Array | null {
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
    const decoded = decodeContent(ctx, stream, MAX_PAGE_CONTENT_BYTES - total);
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
function scanPage(ctx: PDFContext, page: PDFDict, spent: { bytes: number }): { jpeg: Uint8Array } | { issue: PageIssue } {
  const rotation = numberOf(ctx, inherited(ctx, page, PDFName.Rotate)) ?? 0;
  if (rotation % 360 !== 0) return { issue: 'rotated' };
  const pageBox = pageBoxOf(ctx, page);
  if (!pageBox) return { issue: 'pageBox' };
  if (hasVisibleAnnotations(ctx, page)) return { issue: 'annotation' };
  if (spent.bytes >= MAX_PDF_CONTENT_BYTES) return { issue: 'limits' };

  const content = pageContent(ctx, page);
  if (content === null) return { issue: 'content' };
  const images = new Map<string, PDFStream>();
  const resources = dictOf(ctx, inherited(ctx, page, PDFName.Resources));
  const result = interpretContent(content, makeEnv(ctx, resources, images));
  spent.bytes += result.bytes;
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

/** The unsupported scan of a PDF none of whose pages can be looked at (encrypted, or beyond the limits). */
function unsupported(pageCount: number): PdfScan {
  return {
    status: 'scanned',
    pageCount,
    unsupportedPages: pageCount,
    jpegs: new Array<Uint8Array | null>(pageCount).fill(null),
    issues: new Array<PageIssue | null>(pageCount).fill('unreadable'),
  };
}

/**
 * Scans the PDF in `bytes` page by page: which pages are a scanned image and what their JPEG is. Reports
 * each page through `context.progress` and yields to the event loop between pages, so a stop (`context.signal`)
 * takes effect before the next one. Rejects with a translated error for data that isn't a readable PDF.
 */
export async function scanPdfBytes(bytes: Uint8Array, context: ScanContext): Promise<PdfScan> {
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
  let pages: ReturnType<PDFDocument['getPages']>;
  try {
    pages = document.getPages();
  } catch {
    throw new Error(t('errors:pdfConversion.unreadable'));
  }
  if (document.isEncrypted || pages.length > MAX_PDF_PAGES) return unsupported(pages.length);

  const ctx = document.context;
  const spent = { bytes: 0 };
  const jpegs: Array<Uint8Array | null> = [];
  const issues: Array<PageIssue | null> = [];
  for (const [index, page] of pages.entries()) {
    if (context.signal.aborted) return { status: 'cancelled' };
    let outcome: { jpeg: Uint8Array } | { issue: PageIssue };
    try {
      outcome = scanPage(ctx, page.node, spent);
    } catch {
      outcome = { issue: 'unreadable' };
    }
    jpegs.push('jpeg' in outcome ? outcome.jpeg : null);
    issues.push('issue' in outcome ? outcome.issue : null);
    context.progress(index + 1, pages.length);
    await yieldToEventLoop();
  }
  return {
    status: 'scanned',
    pageCount: pages.length,
    unsupportedPages: issues.filter((issue) => issue !== null).length,
    jpegs,
    issues,
  };
}

/** Scans the PDF file at `filePath` (read whole, within `MAX_WHOLE_FILE_SIZE`); see {@link scanPdfBytes}. */
export async function scanPdf(filePath: string, context: ScanContext): Promise<PdfScan> {
  return scanPdfBytes(await readWholeFile(filePath), context);
}
