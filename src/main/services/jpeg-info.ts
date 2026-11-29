/**
 * What the header of a JPEG says about how it is coded, read without decoding a pixel: enough to tell
 * whether a reader can show the file as it is (the raw copy of a scanned PDF's page, see `pdf-scan.ts`).
 * @module
 */

/** The coding of a JPEG, from its start-of-frame and Adobe markers. */
export interface JpegInfo {
  /** Width in pixels. */
  width: number;
  /** Height in pixels. */
  height: number;
  /** Colour components: 1 (gray), 3 (YCbCr or RGB), 4 (CMYK or YCCK). */
  components: number;
  /** Bits per sample (8, or 12 for the rare 12-bit files). */
  precision: number;
  /** The start-of-frame marker (`0xC0` baseline, `0xC1` extended, `0xC2` progressive, others being lossless or arithmetic coded). */
  frameMarker: number;
  /** The `transform` byte of the Adobe APP14 marker (0 none, 1 YCbCr, 2 YCCK), or null when the file has no such marker. */
  adobeTransform: number | null;
}

/** Start-of-frame markers a reader decodes: baseline, extended sequential and progressive Huffman. */
const READABLE_FRAMES: ReadonlySet<number> = new Set([0xc0, 0xc1, 0xc2]);

/**
 * Reads the frame header of a JPEG: its size, number of components, precision and Adobe transform. Walks the
 * marker segments once from the start and stops at the frame header, so the time is linear in the number of
 * segments. Null for anything that isn't a JPEG with a complete, non-empty frame header before its scan.
 */
export function readJpegInfo(bytes: Uint8Array): JpegInfo | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let adobeTransform: number | null = null;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset += 1; // fill byte
      continue;
    }
    // Markers with no payload, then the end of the image and the start of the scan, which a frame header must precede.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    if (length < 2 || offset + 2 + length > bytes.length) return null;
    if (marker === 0xee && length >= 14 && String.fromCharCode(...bytes.subarray(offset + 4, offset + 9)) === 'Adobe') {
      adobeTransform = bytes[offset + 15]!;
    }
    // Start of frame: C4 (Huffman tables), C8 (reserved) and CC (arithmetic conditioning) share the range but aren't frames.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 8) return null;
      const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!;
      const components = bytes[offset + 9]!;
      if (width === 0 || height === 0 || components === 0) return null;
      return { width, height, components, precision: bytes[offset + 4]!, frameMarker: marker, adobeTransform };
    }
    offset += 2 + length;
  }
  return null;
}

/**
 * Whether `info` is a JPEG that a reader shows right as it is, with the colours the PDF gave it: 8-bit,
 * Huffman coded, one component (gray) or three (colour). Four components (CMYK, or YCCK with an Adobe
 * transform of 2) are refused: browsers and decoders disagree on them, and the usual Photoshop CMYK files
 * come out with inverted colours.
 */
export function isPlainJpeg(info: JpegInfo): boolean {
  return (
    info.precision === 8 &&
    READABLE_FRAMES.has(info.frameMarker) &&
    (info.components === 1 || info.components === 3) &&
    info.adobeTransform !== 2
  );
}
