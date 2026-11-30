/**
 * Test support: small PDFs and JPEGs made on the fly, so the tests of the scanned-PDF conversion run on
 * documents whose every page is known. Only the tests import it.
 * @module
 */
import { createCanvas } from '@napi-rs/canvas';
import { Readable } from 'node:stream';
import { createDeflate, deflateSync } from 'node:zlib';
import { PDFDocument, PDFName, type PDFRef } from 'pdf-lib';

/** A real JPEG (three components), made by the canvas: `seed` changes its colour, so two pages differ. */
export function realJpeg(width = 40, height = 60, seed = 0): Uint8Array {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = `hsl(${(seed * 47) % 360}, 70%, 50%)`;
  context.fillRect(0, 0, width, height);
  context.fillStyle = 'white';
  context.fillRect(width / 4, height / 4, width / 2, height / 2);
  return new Uint8Array(canvas.toBuffer('image/jpeg'));
}

/** What {@link fakeJpeg} writes in the header. */
export interface FakeJpegOptions {
  width?: number;
  height?: number;
  /** Colour components in the frame header (1, 3 or 4). */
  components?: number;
  /** The start-of-frame marker byte after `0xFF`: `0xC0` baseline (the default), `0xC2` progressive, `0xC3` lossless… */
  frame?: number;
  /** Bits per sample. */
  precision?: number;
  /** The transform byte of an Adobe APP14 marker; none when absent. */
  adobeTransform?: number;
  /** The Orientation tag of an Exif APP1 segment; none when absent. */
  exifOrientation?: number;
  /** Writes the Exif block big-endian (`MM`) instead of little-endian (`II`). */
  exifBigEndian?: boolean;
}

/**
 * Bytes that read as a JPEG of the given coding (SOI, optional Adobe marker, frame header, a stub scan, EOI):
 * enough for the header checks, not for a decoder. For the codings the canvas doesn't write (gray, CMYK, YCCK).
 */
export function fakeJpeg({ width = 40, height = 60, components = 1, frame = 0xc0, precision = 8, adobeTransform, exifOrientation, exifBigEndian = false }: FakeJpegOptions = {}): Uint8Array {
  const bytes: number[] = [0xff, 0xd8];
  if (adobeTransform !== undefined) {
    bytes.push(0xff, 0xee, 0x00, 0x0e, 0x41, 0x64, 0x6f, 0x62, 0x65, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, adobeTransform);
  }
  if (exifOrientation !== undefined) {
    const word = (n: number) => (exifBigEndian ? [n >> 8, n & 0xff] : [n & 0xff, n >> 8]);
    const long = (n: number) => (exifBigEndian ? [0, 0, n >> 8, n & 0xff] : [n & 0xff, n >> 8, 0, 0]);
    // Exif, then a TIFF block: header, an IFD at offset 8 with one entry (Orientation, SHORT, 1 value).
    const tiff = [...(exifBigEndian ? [0x4d, 0x4d] : [0x49, 0x49]), ...word(42), ...long(8), ...word(1), ...word(0x0112), ...word(3), ...long(1), ...word(exifOrientation), 0, 0, 0, 0, 0, 0];
    const segment = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
    bytes.push(0xff, 0xe1, (segment.length + 2) >> 8, (segment.length + 2) & 0xff, ...segment);
  }
  const length = 8 + components * 3;
  bytes.push(0xff, frame, length >> 8, length & 0xff, precision, height >> 8, height & 0xff, width >> 8, width & 0xff, components);
  for (let c = 0; c < components; c++) bytes.push(c + 1, 0x11, 0x00);
  bytes.push(0xff, 0xda, 0x00, 0x02, 0x12, 0x34, 0xff, 0xd9);
  return new Uint8Array(bytes);
}

/** `jpeg` followed by `extra` bytes of padding, which header checks don't see: a large file of a known header. */
export function paddedJpeg(jpeg: Uint8Array, extra: number): Uint8Array {
  const bytes = new Uint8Array(jpeg.length + extra);
  bytes.set(jpeg);
  return bytes;
}

/** An image of a test page: its stream, and what its dictionary says besides the JPEG's own size. */
export interface TestImage {
  /** The stream's bytes; a JPEG unless `filter` says otherwise. */
  data: Uint8Array;
  width: number;
  height: number;
  /** `/ColorSpace`: a name (`DeviceRGB` by default) or `null` for none. */
  colorSpace?: string | null;
  /** `/Filter`: `DCTDecode` by default. */
  filter?: string;
  /** More entries of the image dictionary (`SMask`, `Mask`, `Decode`, `ImageMask`…), as plain values for `context.obj()`. */
  extra?: Record<string, unknown>;
}

/** One page of a test PDF. */
export interface TestPage {
  /** Page size in points (`[600, 900]` by default). */
  size?: [number, number];
  /** The content stream, as text, naming the XObjects `/Im0`, `/Im1`… and `/Fm0`… */
  content?: string;
  /** The images, named `Im0`, `Im1`… */
  images?: TestImage[];
  /** Forms, named `Fm0`…: their content, and the XObjects of the page (`Im0`, `Fm1`…) they name, under the name they know them by. */
  forms?: Array<{ content: string; matrix?: number[]; bbox?: number[]; uses?: Record<string, string> }>;
  /** Graphics state parameter dictionaries, named `GS0`… in the order given (`gs`). */
  graphicsStates?: Array<Record<string, unknown>>;
  /** Entries of the page dictionary (`Rotate`, `CropBox`, `Annots`…). */
  extra?: Record<string, unknown>;
  /** Flate-codes the content stream, as nearly every PDF does. */
  flate?: boolean;
}

/** The content that paints image `Im0` over a page of the given size, the way a scanner's PDF does. */
export function fullPageImage([width, height]: [number, number] = [600, 900]): string {
  return `q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q`;
}

/** The default page of a scan: a real JPEG of the page's proportions painted over all of it. */
export function scanPage(seed = 0, size: [number, number] = [600, 900]): TestPage {
  return {
    size,
    content: fullPageImage(size),
    images: [{ data: realJpeg(size[0] / 10, size[1] / 10, seed), width: size[0] / 10, height: size[1] / 10 }],
  };
}

/**
 * Builds a PDF of the given pages and returns its bytes. `encrypted` adds an `/Encrypt` entry to the trailer;
 * `mutate` changes the document (its page tree, what pages share…) just before it is saved.
 */
export async function buildPdf(
  pages: TestPage[],
  options: { encrypted?: boolean; objectStreams?: boolean; mutate?: (document: PDFDocument) => void } = {},
): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const context = doc.context;
  for (const spec of pages) {
    const page = doc.addPage(spec.size ?? [600, 900]);
    const xobjects: Record<string, PDFRef> = {};
    (spec.images ?? []).forEach((image, index) => {
      const dict: Record<string, unknown> = {
        Type: 'XObject',
        Subtype: 'Image',
        Width: image.width,
        Height: image.height,
        BitsPerComponent: 8,
        Filter: image.filter ?? 'DCTDecode',
        ...image.extra,
      };
      if (image.colorSpace !== null) dict.ColorSpace = image.colorSpace ?? 'DeviceRGB';
      xobjects[`Im${index}`] = context.register(context.stream(image.data, dict as never));
    });
    // Forms get their numbers first, so that they can name each other (and themselves).
    const formRefs = (spec.forms ?? []).map(() => context.nextRef());
    formRefs.forEach((ref, index) => {
      xobjects[`Fm${index}`] = ref;
    });
    (spec.forms ?? []).forEach((form, index) => {
      const names = Object.fromEntries(Object.entries(form.uses ?? {}).map(([local, name]) => [local, xobjects[name]]));
      const stream = context.stream(form.content, {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: form.bbox ?? [0, 0, 1, 1],
        ...(form.matrix ? { Matrix: form.matrix } : {}),
        Resources: { XObject: names },
      } as never);
      context.assign(formRefs[index]!, stream);
    });
    const states = Object.fromEntries((spec.graphicsStates ?? []).map((state, index) => [`GS${index}`, state]));
    page.node.set(PDFName.Resources, context.obj({ XObject: xobjects, ExtGState: states } as never));
    const content = spec.content ?? '';
    const contentStream = spec.flate
      ? context.stream(deflateSync(Buffer.from(content)), { Filter: 'FlateDecode', DecodeParms: [null] } as never)
      : context.stream(content);
    page.node.set(PDFName.Contents, context.register(contentStream));
    for (const [key, value] of Object.entries(spec.extra ?? {})) page.node.set(PDFName.of(key), context.obj(value as never));
  }
  options.mutate?.(doc);
  if (options.encrypted) {
    context.trailerInfo.Encrypt = context.register(context.obj({ Filter: 'Standard', V: 1, R: 2 }));
  }
  return doc.save({ useObjectStreams: options.objectStreams ?? false });
}

/**
 * A small, booby-trapped PDF: its one object stream (`/ObjStm`, Flate) is a few hundred kilobytes that inflate to
 * `megabytes` MiB of NUL bytes (whitespace to a PDF parser). `pdf-lib` inflates object streams with no output cap, so
 * loading it costs about that much memory and time, in external buffers a V8 heap limit doesn't count (ADR 0035). It
 * is streamed through the compressor: the test that builds it never holds the inflated bytes.
 */
export async function hostileObjectStreamPdf(megabytes: number): Promise<Uint8Array> {
  const zeros = Buffer.alloc(1024 * 1024);
  const chunks = (function* () {
    yield Buffer.from('10 0 null');
    for (let i = 0; i < megabytes; i++) yield zeros;
  })();
  const deflated: Buffer[] = [];
  for await (const chunk of Readable.from(chunks).pipe(createDeflate({ level: 9 }))) deflated.push(chunk as Buffer);
  const stream = Buffer.concat(deflated);
  return Buffer.concat([
    Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n'),
    Buffer.from(`3 0 obj\n<< /Type /ObjStm /N 1 /First 5 /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`),
    stream,
    Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R /Size 4 >>\n%%EOF\n'),
  ]);
}
