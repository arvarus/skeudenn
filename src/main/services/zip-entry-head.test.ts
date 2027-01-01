import type { FileHandle } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { readImageSize, readImageSizeFromPrefix } from './image-size';
import { examineEntryHead, FIRST_STEP_BYTES } from './zip-entry-head';

const BODY = 2 * 1024 * 1024;

/** A local header followed by the entry's data, read through a handle that counts the bytes asked for. */
function entryOf(content: Buffer, { method = 8, flags = 0 } = {}) {
  const data = method === 8 ? deflateRawSync(content) : content;
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(flags, 6);
  header.writeUInt16LE(method, 8);
  header.writeUInt16LE(3, 26); // name
  header.writeUInt16LE(5, 28); // extra field
  const file = Buffer.concat([header, Buffer.alloc(8), data]);
  const counter = { bytes: 0 };
  const handle = {
    read: async (target: Buffer, offset: number, length: number, position: number) => {
      const bytesRead = file.copy(target, offset, position, position + length);
      counter.bytes += bytesRead;
      return { bytesRead, buffer: target };
    },
  } as unknown as FileHandle;
  return { handle, counter, entry: { offset: 0, compressedSize: data.length } };
}

const measure = (source: ReturnType<typeof entryOf>, limit = 10 * BODY) =>
  examineEntryHead(source.handle, source.entry, limit, readImageSizeFromPrefix);

/** `header` then incompressible bytes, as image data is. */
const withBody = (header: Buffer): Buffer => Buffer.concat([header, randomBytes(BODY)]);

function png(): Buffer {
  const header = Buffer.alloc(24);
  header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(1200, 16);
  header.writeUInt32BE(1800, 20);
  return header;
}

/** A JPEG whose frame header comes after `segments` maximal APP2 segments (an EXIF or ICC profile). */
function jpeg(segments: number): Buffer {
  const app = Buffer.concat([Buffer.from([0xff, 0xe2, 0xff, 0xff]), randomBytes(0xfffd)]);
  const frame = Buffer.from([0xff, 0xc0, 0, 17, 8, 0x07, 0x08, 0x04, 0xb0, 3, 0, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...Array<Buffer>(segments).fill(app), frame]);
}

function gif(): Buffer {
  const header = Buffer.from('GIF89a\0\0\0\0', 'binary');
  header.writeUInt16LE(1200, 6);
  header.writeUInt16LE(1800, 8);
  return header;
}

function webp(): Buffer {
  const header = Buffer.alloc(30);
  header.write('RIFF', 0, 'ascii');
  header.write('WEBPVP8X', 8, 'ascii');
  header.writeUIntLE(1199, 24, 3);
  header.writeUIntLE(1799, 27, 3);
  return header;
}

function bmp(): Buffer {
  const header = Buffer.alloc(30);
  header.write('BM', 0, 'ascii');
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(1200, 18);
  header.writeInt32LE(-1800, 22);
  return header;
}

function ispe(width: number, height: number): Buffer {
  const box = Buffer.alloc(20);
  box.writeUInt32BE(20, 0);
  box.write('ispe', 4, 'ascii');
  box.writeUInt32BE(width, 12);
  box.writeUInt32BE(height, 16);
  return box;
}

/** An AVIF with a thumbnail's `ispe` at the start and the image's one 50 KB further. */
function avif(): Buffer {
  const ftyp = Buffer.alloc(16);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write('ftypavif', 4, 'ascii');
  return Buffer.concat([ftyp, ispe(120, 180), randomBytes(50_000), ispe(1200, 1800)]);
}

describe('examineEntryHead', () => {
  const size = { width: 1200, height: 1800 };

  it.each([
    ['PNG', png()],
    ['JPEG', jpeg(0)],
    ['GIF', gif()],
    ['WebP', webp()],
    ['BMP', bmp()],
  ])('reads only the beginning of a %s, whether deflated or stored', async (_name, header) => {
    const content = withBody(header);
    for (const method of [8, 0]) {
      const source = entryOf(content, { method });
      expect(await measure(source)).toEqual(size);
      expect(readImageSize(content)).toEqual(size);
      expect(source.counter.bytes).toBeLessThanOrEqual(30 + FIRST_STEP_BYTES);
    }
  });

  it('reads further when the JPEG frame header is far into the file', async () => {
    const source = entryOf(withBody(jpeg(5)));
    expect(await measure(source)).toEqual(size);
    expect(source.counter.bytes).toBeGreaterThan(5 * 0xffff);
    expect(source.counter.bytes).toBeLessThan(BODY);
  });

  it('reads the part of an AVIF where a larger image may be declared, whatever comes first', async () => {
    const content = withBody(avif());
    const source = entryOf(content);
    expect(await measure(source)).toEqual(size);
    expect(readImageSize(content)).toEqual(size);
    expect(source.counter.bytes).toBeLessThan(BODY / 2);
  });

  it('reads the whole entry of an unknown format, and gives null', async () => {
    const source = entryOf(randomBytes(200_000));
    expect(await measure(source)).toBeNull();
    expect(source.counter.bytes).toBeGreaterThan(200_000);
  });

  it.each([8, 0])('gives up past the limit, whatever the sizes declared (method %i)', async (method) => {
    const source = entryOf(Buffer.alloc(4 * 1024 * 1024), { method });
    await expect(measure(source, 1024 * 1024)).rejects.toThrow();
    expect(source.counter.bytes).toBeLessThan(2 * 1024 * 1024);
  });

  it('refuses an encrypted entry, another compression method and a truncated file', async () => {
    await expect(measure(entryOf(png(), { flags: 1 }))).rejects.toThrow('encrypted');
    await expect(measure(entryOf(png(), { method: 9 }))).rejects.toThrow('compression method');
    const cut = entryOf(randomBytes(1000));
    cut.entry.compressedSize += 100;
    await expect(measure(cut)).rejects.toThrow('Truncated');
  });
});
