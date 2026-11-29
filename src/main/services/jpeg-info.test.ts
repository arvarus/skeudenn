import { describe, expect, it } from 'vitest';

import { fakeJpeg, realJpeg } from '../test-pdf';
import { isPlainJpeg, readJpegInfo } from './jpeg-info';

describe('readJpegInfo', () => {
  it('reads a real JPEG', () => {
    expect(readJpegInfo(realJpeg(40, 60))).toMatchObject({ width: 40, height: 60, components: 3, precision: 8, adobeTransform: null });
  });

  it('reads the frame header and the Adobe marker', () => {
    expect(readJpegInfo(fakeJpeg({ width: 300, height: 500, components: 4, adobeTransform: 2, frame: 0xc2 }))).toEqual({
      width: 300,
      height: 500,
      components: 4,
      precision: 8,
      frameMarker: 0xc2,
      adobeTransform: 2,
      exifOrientation: null,
    });
  });

  it.each([
    ['not a JPEG', new Uint8Array([1, 2, 3, 4, 5, 6])],
    ['empty', new Uint8Array(0)],
    ['cut inside the frame header', fakeJpeg().subarray(0, 8)],
    ['a scan with no frame before it', new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x00, 0x00])],
    ['an empty frame', fakeJpeg({ width: 0 })],
    ['a segment longer than the data', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 1, 2, 3])],
  ])('refuses %s', (_label, bytes) => {
    expect(readJpegInfo(bytes)).toBeNull();
  });
});

describe('Exif orientation', () => {
  it.each([
    [6, false],
    [8, true],
    [3, false],
  ])('reads orientation %i (big-endian: %s)', (orientation, bigEndian) => {
    expect(readJpegInfo(fakeJpeg({ components: 3, exifOrientation: orientation, exifBigEndian: bigEndian }))?.exifOrientation).toBe(orientation);
  });

  it('is null with no Exif segment, and for an Exif block that points outside itself', () => {
    expect(readJpegInfo(fakeJpeg({ components: 3 }))?.exifOrientation).toBeNull();
    // The IFD offset (bytes 4 to 7 of the TIFF block, after FF E1, the length and "Exif\0\0") made absurd.
    const lost = fakeJpeg({ components: 3, exifOrientation: 6 }).slice();
    lost[2 + 2 + 2 + 6 + 5] = 0xff;
    lost[2 + 2 + 2 + 6 + 6] = 0xff;
    expect(readJpegInfo(lost)?.exifOrientation).toBeNull();
  });
});

describe('isPlainJpeg', () => {
  const plain = (options: Parameters<typeof fakeJpeg>[0]) => isPlainJpeg(readJpegInfo(fakeJpeg(options))!);

  it('accepts gray and colour, baseline and progressive', () => {
    expect(plain({ components: 1 })).toBe(true);
    expect(plain({ components: 3, frame: 0xc2 })).toBe(true);
    expect(plain({ components: 3, adobeTransform: 1 })).toBe(true);
    expect(isPlainJpeg(readJpegInfo(realJpeg())!)).toBe(true);
  });

  it('refuses an Exif orientation other than 1', () => {
    expect(plain({ components: 3, exifOrientation: 1 })).toBe(true);
    expect(plain({ components: 3, exifOrientation: 6 })).toBe(false);
    expect(plain({ components: 1, exifOrientation: 0 })).toBe(false);
  });

  it('refuses CMYK and YCCK, 12-bit and lossless or arithmetic coding', () => {
    expect(plain({ components: 4 })).toBe(false);
    expect(plain({ components: 4, adobeTransform: 2 })).toBe(false);
    expect(plain({ components: 3, precision: 12 })).toBe(false);
    expect(plain({ components: 3, frame: 0xc3 })).toBe(false);
    expect(plain({ components: 3, frame: 0xc9 })).toBe(false);
  });
});
