/**
 * Image dimensions read from the file header, without decoding the pixels: a few kilobytes of
 * well-compressed PNG can declare tens of thousands of pixels per side, and decoding it allocates
 * four bytes per pixel.
 * @module
 */
import type { ComicPage } from '../../shared/comic';
import { t } from '../../shared/i18n';

/** Largest image decoded, in pixels (100 megapixels, about 400 MB once decoded). */
export const MAX_IMAGE_PIXELS = 100_000_000;

/** Width and height of an image, in pixels. */
export interface ImageSize {
  width: number;
  height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

function readPng(bytes: Uint8Array, view: DataView): ImageSize | null {
  // 8-byte signature, then the IHDR chunk: length, "IHDR", width, height.
  if (bytes.length < 24 || ascii(bytes, 12, 4) !== 'IHDR') {
    return null;
  }
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function readGif(bytes: Uint8Array, view: DataView): ImageSize | null {
  return bytes.length < 10 ? null : { width: view.getUint16(6, true), height: view.getUint16(8, true) };
}

/**
 * Walks the marker segments as libjpeg does: whatever isn't a marker where one is expected (a segment length a
 * little off, a stray byte) is skipped up to the next 0xFF, as are fill bytes and stuffed `FF 00`. The offset only
 * moves forward, so a hostile buffer costs one pass.
 */
function readJpeg(bytes: Uint8Array, view: DataView): ImageSize | null {
  let offset = 2;
  for (;;) {
    offset = bytes.indexOf(0xff, offset);
    if (offset < 0) {
      return null;
    }
    while (bytes[offset] === 0xff) {
      offset += 1;
    }
    const marker = bytes[offset];
    offset += 1;
    // The end of the data or of the image, the entropy-coded data (start of scan), which no size is read from,
    // and a second start of image (an embedded picture reached by skipping), which libjpeg refuses.
    if (marker === undefined || marker === 0xd8 || marker === 0xd9 || marker === 0xda) {
      return null;
    }
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue; // a stuffed byte, or a marker with no payload
    }
    // Start-of-frame markers (baseline, progressive…) carry the size; C4, C8 and CC don't.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return offset + 7 > bytes.length
        ? null
        : { height: view.getUint16(offset + 3), width: view.getUint16(offset + 5) };
    }
    if (offset + 2 > bytes.length) {
      return null;
    }
    offset += Math.max(view.getUint16(offset), 2);
  }
}

function readWebp(bytes: Uint8Array, view: DataView): ImageSize | null {
  if (bytes.length < 30) {
    return null;
  }
  const format = ascii(bytes, 12, 4);
  if (format === 'VP8X') {
    return {
      width: 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)),
      height: 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)),
    };
  }
  if (format === 'VP8L') {
    const bits = view.getUint32(21, true);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
  }
  if (format === 'VP8 ') {
    return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
  }
  return null;
}

function readBmp(bytes: Uint8Array, view: DataView): ImageSize | null {
  // 14-byte file header, then the DIB header, whose first field is its own size.
  if (bytes.length < 26) {
    return null;
  }
  if (view.getUint32(14, true) === 12) {
    // BITMAPCOREHEADER: 16-bit unsigned width and height.
    return { width: view.getUint16(18, true), height: view.getUint16(20, true) };
  }
  // BITMAPINFOHEADER and later: signed 32-bit, a negative height meaning rows stored top-down.
  return bytes.length < 26 ? null : { width: Math.abs(view.getInt32(18, true)), height: Math.abs(view.getInt32(22, true)) };
}

/** How far into an AVIF file the `ispe` boxes are looked for: the `meta` box comes first. */
const AVIF_SCAN_BYTES = 64 * 1024;

function readAvif(bytes: Uint8Array, view: DataView): ImageSize | null {
  // The `ispe` (image spatial extents) properties: box size 20, "ispe", version and flags, then width and
  // height as big-endian 32-bit numbers. A file can hold several (a thumbnail, grid tiles): the largest counts.
  let largest: ImageSize | null = null;
  const end = Math.min(bytes.length, AVIF_SCAN_BYTES) - 15;
  for (let at = 4; at < end; at += 1) {
    if (bytes[at] !== 0x69 || ascii(bytes, at, 4) !== 'ispe' || view.getUint32(at - 4) !== 20) {
      continue;
    }
    const size = { width: view.getUint32(at + 8), height: view.getUint32(at + 12) };
    if (largest === null || size.width * size.height > largest.width * largest.height) {
      largest = size;
    }
  }
  return largest;
}

function isAvif(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && ascii(bytes, 4, 4) === 'ftyp' && ['avif', 'avis'].includes(ascii(bytes, 8, 4));
}

/** Dimensions declared by a PNG, JPEG, GIF, WebP, BMP or AVIF header, or null for any other (or truncated) data. */
export function readImageSize(bytes: Uint8Array): ImageSize | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
    return readPng(bytes, view);
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    return readJpeg(bytes, view);
  }
  const magic = ascii(bytes, 0, 4);
  if (magic === 'GIF8') {
    return readGif(bytes, view);
  }
  if (magic === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    return readWebp(bytes, view);
  }
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return readBmp(bytes, view);
  }
  if (isAvif(bytes)) {
    return readAvif(bytes, view);
  }
  return null;
}

/**
 * `readImageSize()` of a file of which only the beginning is held: undefined when more of it is needed
 * to give the answer the whole file would. `complete` says `bytes` is the whole file.
 */
export function readImageSizeFromPrefix(bytes: Uint8Array, complete: boolean): ImageSize | null | undefined {
  const size = readImageSize(bytes);
  // An AVIF holds several `ispe` boxes and the largest counts: one found early may be a thumbnail's.
  if (!complete && (size === null || (isAvif(bytes) && bytes.length < AVIF_SCAN_BYTES))) {
    return undefined;
  }
  return size;
}

/**
 * Throws a translated error when the image declares more than `MAX_IMAGE_PIXELS`. Data in a format
 * whose header isn't read here passes: only an image known to be too large is refused.
 */
export function assertImageWithinLimit(data: Uint8Array, name: string): void {
  assertSizeWithinLimit(readImageSize(data), name);
}

/** `assertImageWithinLimit()` for a size already read from the header. */
export function assertSizeWithinLimit(size: ImageSize | null, name: string): void {
  if (size && size.width * size.height > MAX_IMAGE_PIXELS) {
    throw new Error(t('errors:archive.imageTooLarge', { entry: name, width: size.width, height: size.height }));
  }
}

/** `page` itself once checked by `assertImageWithinLimit()`, for the archives' `readPage()`. */
export function checkedPage(page: ComicPage, name: string): ComicPage {
  assertImageWithinLimit(page.data, name);
  return page;
}
