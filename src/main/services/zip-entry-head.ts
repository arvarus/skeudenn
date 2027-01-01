/**
 * Reading only the beginning of a ZIP entry, for what an image header tells.
 *
 * node-stream-zip's streams aren't used for this: destroying one only destroys the last stage of its
 * pipe, and the reader under it may have an `fs.read` in flight whose error (the file closed meanwhile)
 * is emitted with no listener, which takes the decoder process down. Here every read is awaited.
 * @module
 */
import type { FileHandle } from 'node:fs/promises';
import type StreamZip from 'node-stream-zip';
import { promisify } from 'node:util';
import { constants, inflateRaw } from 'node:zlib';

const inflate = promisify(inflateRaw);

/** Compressed bytes read at the first step; each further step reads four times as many in all. */
export const FIRST_STEP_BYTES = 16 * 1024;

const LOCAL_HEADER_BYTES = 30;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;

/** What the central directory tells about the entry to read. */
export type EntryLocation = Pick<StreamZip.ZipEntry, 'offset' | 'compressedSize'>;

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  for (let done = 0; done < length; ) {
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (bytesRead === 0) throw new Error('Truncated ZIP entry');
    done += bytesRead;
  }
  return buffer;
}

/**
 * Gives `examine` a growing beginning of the entry's uncompressed content until it returns something
 * other than undefined, reading no more of the file than that takes. `complete` says the beginning is
 * the whole entry, and `examine`'s answer is then returned whatever it is.
 *
 * `limit` bounds both what is read and what is inflated, whatever sizes the archive declares: past it
 * this rejects. It also rejects on an encrypted entry, a compression method other than stored or
 * deflate, a damaged header or stream, and a file shorter than the entry.
 */
export async function examineEntryHead<T>(
  handle: FileHandle,
  entry: EntryLocation,
  limit: number,
  examine: (head: Buffer, complete: boolean) => T | undefined,
): Promise<T | undefined> {
  const header = await readAt(handle, entry.offset, LOCAL_HEADER_BYTES);
  if (header.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) throw new Error('Invalid local header');
  if (header.readUInt16LE(6) & 1) throw new Error('Entry encrypted');
  const method = header.readUInt16LE(8);
  if (method !== STORED && method !== DEFLATED) throw new Error(`Unknown compression method: ${method}`);
  // The local header's name and extra field, which may differ in length from the central directory's.
  const start = entry.offset + LOCAL_HEADER_BYTES + header.readUInt16LE(26) + header.readUInt16LE(28);

  const chunks: Buffer[] = [];
  let read = 0;
  for (let step = FIRST_STEP_BYTES; ; step *= 4) {
    // A deflate stream is barely larger than its content at worst: this leaves room for that.
    const target = Math.min(step, entry.compressedSize, limit + Math.ceil(limit / 100) + 1);
    chunks.push(await readAt(handle, start + read, target - read));
    read = target;
    const compressed = Buffer.concat(chunks);
    const head =
      method === STORED
        ? compressed
        : // Z_SYNC_FLUSH gives what a truncated stream holds instead of failing on its missing end.
          await inflate(compressed, { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: limit });
    if (head.length > limit) throw new Error('Entry too large');
    const complete = read === entry.compressedSize;
    const result = examine(head, complete);
    if (result !== undefined || complete) return result;
    if (step >= limit + Math.ceil(limit / 100) + 1) throw new Error('Entry too large');
  }
}
