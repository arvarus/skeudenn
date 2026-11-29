/**
 * What the decoder process does for each `DecoderMethods` call. Free of Electron, so it runs under Vitest.
 * @module
 */
import { convertCbrToCbz } from '../services/cbr-converter';
import { convertDeflate64, hasDeflate64 } from '../services/cbz-deflate64';
import { listJunkEntries, removeEntries } from '../services/cbz-cleaner';
import { comicFormat } from '../../shared/comic';
import { ComicService, openArchive } from '../services/comic-service';
import { measureArchive } from '../services/image-stats';
import { analyzePdf, convertPdfToCbz } from '../services/pdf-converter';
import { ThumbnailCache } from '../services/thumbnail-cache';
import type { CallContext, DecoderMethod, DecoderMethods, StreamedMethod } from './protocol';

/**
 * One implementation per `DecoderMethods` call, each resolving to what the call returns. The ones that run long
 * ({@link StreamedMethod}) get a {@link CallContext} first, to report their progress and see when they are stopped.
 */
export type DecoderHandlers = {
  [M in Exclude<DecoderMethod, StreamedMethod>]: (...args: Parameters<DecoderMethods[M]>) => Promise<ReturnType<DecoderMethods[M]>>;
} & {
  [M in StreamedMethod]: (context: CallContext, ...args: Parameters<DecoderMethods[M]>) => Promise<ReturnType<DecoderMethods[M]>>;
};

/** Builds the handlers around one `ComicService` (the open archives) and one `ThumbnailCache`. */
export function createDecoderHandlers(
  thumbnailsDirectory: string,
  sidecarCovers = true,
): DecoderHandlers & { setSidecarCovers(enabled: boolean): void } {
  const service = new ComicService();
  const thumbnails = new ThumbnailCache(thumbnailsDirectory);
  thumbnails.sidecars = sidecarCovers;
  return {
    setSidecarCovers: (enabled) => {
      thumbnails.sidecars = enabled;
    },
    open: (filePath) => service.open(filePath),
    readPage: (id, index) => service.readPage(id, index),
    close: (id) => service.close(id),
    async inspect(filePath) {
      const archive = await openArchive(filePath);
      try {
        // A book without a cover only goes without a thumbnail: not a reason to refuse it.
        await thumbnails.storeFromArchive(archive).catch(() => undefined);
        return { pageCount: archive.pages.length, fileCount: archive.fileCount };
      } finally {
        await archive.close();
      }
    },
    async measure(filePath) {
      const archive = await openArchive(filePath);
      try {
        return await measureArchive(archive);
      } finally {
        await archive.close();
      }
    },
    listJunk: (filePath) => (comicFormat(filePath) === 'CBZ' ? listJunkEntries(filePath) : Promise.resolve(null)),
    cleanArchive: (filePath, names) => removeEntries(filePath, names),
    convertCbr: (cbrPath, cbzPath) => convertCbrToCbz(cbrPath, cbzPath),
    analyzePdf: (context, filePath) => analyzePdf(filePath, context),
    convertPdf: (context, pdfPath, cbzPath) => convertPdfToCbz(pdfPath, cbzPath, context),
    hasDeflate64: (filePath) => (comicFormat(filePath) === 'CBZ' ? hasDeflate64(filePath) : Promise.resolve(false)),
    convertDeflate64: (filePath) => convertDeflate64(filePath),
    thumbnail: (filePath, archiveId, cachedOnly) =>
      cachedOnly
        ? thumbnails.read(filePath)
        : thumbnails.ensure(filePath, archiveId ? () => service.readPage(archiveId, 0) : undefined),
    coverState: (filePath) => thumbnails.state(filePath),
    setThumbnail: (filePath, image) => thumbnails.replace(filePath, image),
    removeThumbnail: (filePath) => thumbnails.remove(filePath),
    pruneThumbnails: (filePaths) => thumbnails.prune(filePaths),
    rebuildThumbnails: (filePaths) => thumbnails.rebuild(filePaths),
  };
}
