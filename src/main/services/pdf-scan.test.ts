import { PDFDict, PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import { deflateSync } from 'node:zlib';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { applyLanguage } from '../../shared/i18n';
import { buildPdf, fakeJpeg, fullPageImage, paddedJpeg, realJpeg, scanPage, type TestPage } from '../test-pdf';
import { isConvertible, MAX_PDF_PAGES, MAX_UNSUPPORTED_PAGES, scanPdfBytes, type PdfScan, type ScanContext } from './pdf-scan';

beforeAll(() => applyLanguage('fr'));

const context = (): ScanContext => ({ signal: new AbortController().signal, progress: () => undefined });

/** Scans the PDF made of `pages` and returns what the scan found. */
async function scan(pages: TestPage[], options?: Parameters<typeof buildPdf>[1]): Promise<Extract<PdfScan, { status: 'scanned' }>> {
  const result = await scanPdfBytes(await buildPdf(pages, options), context());
  if (result.status !== 'scanned') throw new Error('cancelled');
  return result;
}

/** The only issue of a one-page PDF. */
async function issueOf(page: TestPage): Promise<string | null> {
  return (await scan([page])).issues[0]!;
}

/** A scanned page with `change` applied to it. */
const scanned = (change: (page: TestPage) => void, seed = 0): TestPage => {
  const page = scanPage(seed);
  change(page);
  return page;
};

describe('scanPdfBytes: scanned pages', () => {
  it('finds the JPEG of every page of a pure scan, byte for byte', async () => {
    const jpegs = [realJpeg(60, 90, 1), realJpeg(60, 90, 2), realJpeg(60, 90, 3)];
    const pages = jpegs.map((data): TestPage => ({ ...scanPage(), images: [{ data, width: 60, height: 90 }] }));
    const result = await scan(pages);

    expect(result).toMatchObject({ pageCount: 3, unsupportedPages: 0, issues: [null, null, null] });
    expect(isConvertible(result)).toBe(true);
    expect(result.jpegs.map((jpeg) => Buffer.from(jpeg!).equals(Buffer.from(jpegs[result.jpegs.indexOf(jpeg)]!)))).toEqual([true, true, true]);
  });

  it('reads a Flate-coded content stream and a PDF written with object streams', async () => {
    const page = scanned((p) => (p.flate = true));
    expect((await scan([page])).issues).toEqual([null]);
    expect((await scan([page, page], { objectStreams: true })).issues).toEqual([null, null]);
  });

  it('accepts a gray JPEG, and calibrated or ICC-based colour spaces', async () => {
    const gray = scanned((p) => (p.images = [{ data: fakeJpeg({ width: 60, height: 90, components: 1 }), width: 60, height: 90, colorSpace: 'DeviceGray' }]));
    expect(await issueOf(gray)).toBeNull();
    const progressive = scanned((p) => (p.images = [{ data: fakeJpeg({ width: 60, height: 90, components: 3, frame: 0xc2 }), width: 60, height: 90 }]));
    expect(await issueOf(progressive)).toBeNull();
  });

  it('lets an invisible OCR text layer through, but not visible text', async () => {
    const ocr = scanned((p) => (p.content += ' BT 3 Tr /F1 12 Tf 10 10 Td (bonjour) Tj ET'));
    expect(await issueOf(ocr)).toBeNull();
    const visible = scanned((p) => (p.content += ' BT 0 Tr /F1 12 Tf 10 10 Td (bonjour) Tj ET'));
    expect(await issueOf(visible)).toBe('text');
  });

  it('reads an image painted by a form of the page', async () => {
    const page: TestPage = {
      ...scanPage(),
      content: '/Fm0 Do',
      forms: [{ content: `q 600 0 0 900 0 0 cm /Im0 Do Q`, bbox: [0, 0, 600, 900], uses: { Im0: 'Im0' } }],
    };
    expect(await issueOf(page)).toBeNull();
  });

  it('lets a full-page rectangular clip through', async () => {
    expect(await issueOf(scanned((p) => (p.content = `q 0 0 600 900 re W n ${p.content} Q`)))).toBeNull();
  });

  it('accepts an image that covers 98 % of the page, no less', async () => {
    expect(await issueOf(scanned((p) => (p.content = 'q 595 0 0 895 2 2 cm /Im0 Do Q')))).toBeNull();
    expect(await issueOf(scanned((p) => (p.content = 'q 540 0 0 810 30 45 cm /Im0 Do Q')))).toBe('imageGeometry');
  });

  it('lets link annotations and hidden ones through', async () => {
    const links = scanned((p) => (p.extra = { Annots: [{ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10] }, { Subtype: 'Text', Rect: [0, 0, 1, 1], F: 2 }] }));
    expect(await issueOf(links)).toBeNull();
  });
});

describe('scanPdfBytes: pages that are not scans', () => {
  it('refuses a page of vector drawing, a shading and an inline image', async () => {
    expect(await issueOf(scanned((p) => (p.content += ' 0 0 100 100 re f')))).toBe('vector');
    expect(await issueOf(scanned((p) => (p.content += ' /Sh0 sh')))).toBe('shading');
    expect(await issueOf(scanned((p) => (p.content += ' BI /W 1 /H 1 /CS /G /BPC 8 ID x EI')))).toBe('inlineImage');
  });

  it('refuses a page with no image or with several', async () => {
    expect(await issueOf({ content: 'q Q' })).toBe('noImage');
    const two: TestPage = { ...scanPage(), content: `${fullPageImage()} ${fullPageImage()}` };
    expect(await issueOf(two)).toBe('multipleImages');
    const other = scanned((p) => {
      p.images!.push(p.images![0]!);
      p.content = `q 300 0 0 900 0 0 cm /Im0 Do Q q 300 0 0 900 300 0 cm /Im1 Do Q`;
    });
    expect(await issueOf(other)).toBe('multipleImages');
  });

  it('refuses a whole PDF for one page that is not a scan, and counts those pages', async () => {
    const result = await scan([scanPage(1), { content: 'BT /F1 12 Tf (text) Tj ET' }, scanPage(2), { content: '0 0 5 5 re f' }]);
    expect(result).toMatchObject({ pageCount: 4, unsupportedPages: 2, issues: [null, 'text', null, 'vector'] });
    expect(result.jpegs.map((jpeg) => jpeg !== null)).toEqual([true, false, true, false]);
    expect(isConvertible(result)).toBe(false);
  });

  it('refuses CMYK and YCCK JPEGs, whose colours would come out inverted', async () => {
    const cmyk = (extra: { adobeTransform?: number }) =>
      scanned((p) => (p.images = [{ data: fakeJpeg({ width: 60, height: 90, components: 4, ...extra }), width: 60, height: 90, colorSpace: 'DeviceCMYK' }]));
    expect(await issueOf(cmyk({}))).toBe('imageFormat');
    expect(await issueOf(cmyk({ adobeTransform: 2 }))).toBe('imageFormat');
    // A CMYK file described as RGB is no better.
    const lying = scanned((p) => (p.images = [{ data: fakeJpeg({ width: 60, height: 90, components: 4 }), width: 60, height: 90 }]));
    expect(await issueOf(lying)).toBe('imageFormat');
  });

  it.each([
    ['a Flate image', (p: TestPage) => (p.images![0]!.filter = 'FlateDecode')],
    ['an ASCII85 + DCT chain', (p: TestPage) => (p.images![0]!.filter = 'ASCII85Decode')],
    ['a soft mask', (p: TestPage) => (p.images![0]!.extra = { SMask: 99 })],
    ['a mask', (p: TestPage) => (p.images![0]!.extra = { Mask: [0, 5] })],
    ['an inverted /Decode', (p: TestPage) => (p.images![0]!.extra = { Decode: [1, 0, 1, 0, 1, 0] })],
    ['an image mask', (p: TestPage) => (p.images![0]!.extra = { ImageMask: true })],
    ['an optional content group', (p: TestPage) => (p.images![0]!.extra = { OC: 99 })],
    ['no colour space', (p: TestPage) => (p.images![0]!.colorSpace = null)],
    ['an indexed colour space', (p: TestPage) => (p.images![0]!.colorSpace = 'Pattern')],
    ['a size that is not the JPEG\'s', (p: TestPage) => (p.images![0]!.width = 41)],
    ['a colour space that is not the JPEG\'s', (p: TestPage) => (p.images![0]!.colorSpace = 'DeviceGray')],
    ['a stream that is not a JPEG', (p: TestPage) => (p.images![0]!.data = new Uint8Array([1, 2, 3, 4, 5]))],
  ])('refuses %s', async (_label, change) => {
    expect(await issueOf(scanned(change))).toBe('imageFormat');
  });

  it('keeps a decode array that says the default', async () => {
    expect(await issueOf(scanned((p) => (p.images![0]!.extra = { Decode: [0, 1, 0, 1, 0, 1] })))).toBeNull();
  });

  it('refuses an image of an absurd size, whatever the dictionary says', async () => {
    const huge = fakeJpeg({ width: 20000, height: 20000, components: 3 });
    expect(await issueOf(scanned((p) => (p.images = [{ data: huge, width: 20000, height: 20000 }])))).toBe('imageFormat');
  });

  it('refuses a rotated page, a page box that trims the image and an image that does not fill the page', async () => {
    expect(await issueOf(scanned((p) => (p.extra = { Rotate: 90 })))).toBe('rotated');
    expect(await issueOf(scanned((p) => (p.extra = { Rotate: 360 })))).toBeNull();
    expect(await issueOf(scanned((p) => (p.extra = { CropBox: [15, 25, 585, 875] })))).toBe('imageGeometry');
    expect(await issueOf(scanned((p) => (p.content = 'q 300 0 0 450 0 0 cm /Im0 Do Q')))).toBe('imageGeometry');
  });

  it('refuses an image that is flipped or turned', async () => {
    expect(await issueOf(scanned((p) => (p.content = 'q -600 0 0 900 600 0 cm /Im0 Do Q')))).toBe('imageGeometry');
    expect(await issueOf(scanned((p) => (p.content = 'q 600 0 0 -900 0 900 cm /Im0 Do Q')))).toBe('imageGeometry');
    expect(await issueOf(scanned((p) => (p.content = 'q 0 900 -600 0 600 0 cm /Im0 Do Q')))).toBe('imageGeometry');
  });

  it('refuses a clip that is not the whole page, and a bounding box that trims', async () => {
    expect(await issueOf(scanned((p) => (p.content = `q 0 0 500 900 re W n ${p.content} Q`)))).toBe('imageGeometry');
    expect(await issueOf(scanned((p) => (p.content = `q 0 0 m 600 0 l 300 900 l h W n ${p.content} Q`)))).toBe('clip');
    const trimmed: TestPage = {
      ...scanPage(),
      content: '/Fm0 Do',
      forms: [{ content: 'q 600 0 0 900 0 0 cm /Im0 Do Q', bbox: [0, 0, 500, 900], uses: { Im0: 'Im0' } }],
    };
    expect(await issueOf(trimmed)).toBe('imageGeometry');
  });

  it('refuses transparency, and a visible annotation', async () => {
    const faded = scanned((p) => {
      p.graphicsStates = [{ ca: 0.5 }];
      p.content = `/GS0 gs ${p.content}`;
    });
    expect(await issueOf(faded)).toBe('graphicsState');
    const normal = scanned((p) => {
      p.graphicsStates = [{ ca: 1, BM: 'Normal' }];
      p.content = `/GS0 gs ${p.content}`;
    });
    expect(await issueOf(normal)).toBeNull();
    expect(await issueOf(scanned((p) => (p.extra = { Annots: [{ Subtype: 'Highlight', Rect: [0, 0, 10, 10] }] })))).toBe('annotation');
  });

  it('refuses a form that invokes itself, without looping', async () => {
    const page: TestPage = { ...scanPage(), content: '/Fm0 Do', forms: [{ content: '/Fm0 Do', uses: { Fm0: 'Fm0' } }] };
    expect(await issueOf(page)).toBe('unreadableXObject');
  });

  it('refuses content it cannot read', async () => {
    const page = scanned((p) => (p.extra = { Contents: 'not a stream' }));
    expect(await issueOf(page)).toBe('content');
  });

  it('refuses an encrypted PDF, every page of it', async () => {
    const result = await scan([scanPage(1), scanPage(2)], { encrypted: true });
    expect(result).toMatchObject({ pageCount: 2, unsupportedPages: 2 });
    expect(isConvertible(result)).toBe(false);
  });

  it('does not convert a PDF with no page', () => {
    expect(isConvertible({ status: 'scanned', pageCount: 0, unsupportedPages: 0, truncated: false, oversized: false, outputLimit: 1, jpegs: [], issues: [] })).toBe(false);
  });
});

describe('scanPdfBytes: the page tree', () => {
  /** The root node of the page tree. */
  const root = (document: PDFDocument) => document.catalog.lookup(PDFName.of('Pages'), PDFDict);
  /** Makes the root list `kids` and say it has `count` pages. */
  const kidsOf = (document: PDFDocument, kids: unknown[], count: number) => {
    const tree = root(document);
    tree.set(PDFName.of('Kids'), document.context.obj(kids as never));
    tree.set(PDFName.of('Count'), PDFNumber.of(count));
  };
  const node = (document: PDFDocument, kids: unknown[]) =>
    document.context.register(document.context.obj({ Type: 'Pages', Kids: kids, Count: kids.length } as never));

  it('refuses a node listed many times in two levels, which pdf-lib would expand to billions of pages, at once', async () => {
    const N = 20_000;
    const bytes = await buildPdf([scanPage()], {
      mutate(document) {
        const leaf = document.getPage(0).ref;
        const middle = node(document, new Array(N).fill(leaf));
        kidsOf(document, new Array(N).fill(middle), N * N);
      },
    });
    expect(bytes.length).toBeLessThan(500_000);
    const started = Date.now();
    await expect(scanPdfBytes(bytes, context())).rejects.toThrow('La structure des pages de ce PDF n’est pas fiable');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('refuses the same node listed twice, whatever the depth', async () => {
    const twice = await buildPdf([scanPage(), scanPage()], {
      mutate(document) {
        const first = document.getPage(0).ref;
        kidsOf(document, [first, first], 2);
      },
    });
    await expect(scanPdfBytes(twice, context())).rejects.toThrow('pas fiable');

    const deep = await buildPdf([scanPage()], {
      mutate(document) {
        const leaf = document.getPage(0).ref;
        const bottom = node(document, [leaf, leaf]);
        const middle = node(document, [bottom, bottom]);
        kidsOf(document, [middle], 4);
      },
    });
    await expect(scanPdfBytes(deep, context())).rejects.toThrow('pas fiable');
  });

  it('refuses a page tree that loops, and one nested absurdly deep', async () => {
    const loop = await buildPdf([scanPage()], {
      mutate(document) {
        const middle = node(document, [document.catalog.get(PDFName.of('Pages'))]);
        kidsOf(document, [middle], 1);
      },
    });
    await expect(scanPdfBytes(loop, context())).rejects.toThrow('pas fiable');

    const chain = await buildPdf([scanPage()], {
      mutate(document) {
        let inner: unknown = document.getPage(0).ref;
        for (let i = 0; i < 60; i++) inner = node(document, [inner]);
        kidsOf(document, [inner], 1);
      },
    });
    await expect(scanPdfBytes(chain, context())).rejects.toThrow('pas fiable');
  });

  it('stops at the maximum number of pages without reading the rest', async () => {
    const bytes = await buildPdf([scanPage()], {
      mutate(document) {
        const leaves = Array.from({ length: MAX_PDF_PAGES + 50 }, () =>
          document.context.register(document.context.obj({ Type: 'Page', MediaBox: [0, 0, 10, 10] } as never)),
        );
        kidsOf(document, leaves, leaves.length);
      },
    });
    const scanned = await scanPdfBytes(bytes, context());
    expect(scanned).toMatchObject({ status: 'scanned', pageCount: MAX_PDF_PAGES + 1 });
    expect(isConvertible(scanned as never)).toBe(false);
  }, 120_000);

  it('counts a page that has no /Type, as the reader does, instead of dropping it', async () => {
    const result = await scan([scanPage(1), scanPage(2), scanPage(3)], {
      mutate: (document) => document.getPage(1).node.delete(PDFName.of('Type')),
    });
    expect(result).toMatchObject({ pageCount: 3, unsupportedPages: 0 });
    expect(result.jpegs.every((jpeg) => jpeg !== null)).toBe(true);
  });

  it('refuses a tree whose pages are not as many as its /Count says', async () => {
    const fewer = await buildPdf([scanPage(1), scanPage(2), scanPage(3)], {
      mutate: (document) => root(document).set(PDFName.of('Count'), PDFNumber.of(2)),
    });
    await expect(scanPdfBytes(fewer, context())).rejects.toThrow('pas fiable');
    const none = await buildPdf([scanPage(1)], { mutate: (document) => root(document).delete(PDFName.of('Count')) });
    await expect(scanPdfBytes(none, context())).rejects.toThrow('pas fiable');
  });
});

describe('scanPdfBytes: what a copy would show differently', () => {
  const image = (options: Parameters<typeof fakeJpeg>[0], extra?: Record<string, unknown>) =>
    scanned((p) => (p.images = [{ data: fakeJpeg({ width: 60, height: 90, components: 3, ...options }), width: 60, height: 90, extra }]));

  it('refuses a JPEG the reader would turn (Exif orientation other than 1), in either byte order', async () => {
    expect(await issueOf(image({ exifOrientation: 6 }))).toBe('imageFormat');
    expect(await issueOf(image({ exifOrientation: 3, exifBigEndian: true }))).toBe('imageFormat');
    expect(await issueOf(image({ exifOrientation: 1 }))).toBeNull();
    expect(await issueOf(image({ exifOrientation: 1, exifBigEndian: true }))).toBeNull();
  });

  it('refuses a colour JPEG with /ColorTransform 0 and no Adobe marker, but not one the marker settles', async () => {
    expect(await issueOf(image({}, { DecodeParms: { ColorTransform: 0 } }))).toBe('imageFormat');
    expect(await issueOf(image({}, { DecodeParms: [{ ColorTransform: 0 }] }))).toBe('imageFormat');
    expect(await issueOf(image({ adobeTransform: 1 }, { DecodeParms: { ColorTransform: 0 } }))).toBeNull();
    expect(await issueOf(image({}, { DecodeParms: { ColorTransform: 1 } }))).toBeNull();
  });

  it('refuses a page whose image sits in an optional content group', async () => {
    expect(await issueOf(scanned((p) => (p.content = `/OC /MC0 BDC ${p.content} EMC`)))).toBe('optionalContent');
    expect(await issueOf(scanned((p) => (p.content = `/Artifact BMC ${p.content} EMC`)))).toBeNull();
  });
});

describe('scanPdfBytes: the work and the output are bounded', () => {
  const big = paddedJpeg(fakeJpeg({ width: 60, height: 90, components: 3 }), 50_000);
  const bigPage = (): TestPage => ({ ...scanPage(), images: [{ data: big, width: 60, height: 90 }] });

  it('refuses a scan whose images, painted once per page, would make a CBZ larger than the PDF', async () => {
    // 40 pages that paint one and the same image object, which the PDF holds once.
    const bytes = await buildPdf(Array.from({ length: 40 }, (): TestPage => ({ content: fullPageImage() })), {
      mutate(document) {
        const shared = document.context.register(
          document.context.stream(big, { Type: 'XObject', Subtype: 'Image', Width: 60, Height: 90, BitsPerComponent: 8, Filter: 'DCTDecode', ColorSpace: 'DeviceRGB' } as never),
        );
        for (const page of document.getPages()) page.node.Resources()!.lookup(PDFName.of('XObject'), PDFDict).set(PDFName.of('Im0'), shared);
      },
    });
    const result = await scanPdfBytes(bytes, context());
    expect(result).toMatchObject({ status: 'scanned', pageCount: 40, unsupportedPages: 0, oversized: true });
    expect(isConvertible(result as never)).toBe(false);
    // 40 distinct images are the size of the PDF: fine.
    expect((await scan(Array.from({ length: 40 }, bigPage))).oversized).toBe(false);
  });

  it('stops after the first unsupported pages, quickly, when thousands of pages share one oversized stream', async () => {
    const bomb = deflateSync(Buffer.alloc(120 * 1024 * 1024));
    const bytes = await buildPdf(
      Array.from({ length: 3000 }, (): TestPage => ({ content: 'q Q' })),
      {
        mutate(document) {
          const stream = document.context.register(document.context.stream(bomb, { Filter: 'FlateDecode' } as never));
          for (const page of document.getPages()) page.node.set(PDFName.Contents, stream);
        },
      },
    );
    const started = Date.now();
    const result = await scanPdfBytes(bytes, context());
    expect(result).toMatchObject({ status: 'scanned', pageCount: 3000, unsupportedPages: MAX_UNSUPPORTED_PAGES, truncated: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 120_000);

  it('does not stop for fewer unsupported pages than the maximum', async () => {
    const pages = [...Array.from({ length: MAX_UNSUPPORTED_PAGES - 1 }, (): TestPage => ({ content: 'q Q' })), scanPage(), scanPage()];
    expect(await scan(pages)).toMatchObject({ pageCount: MAX_UNSUPPORTED_PAGES + 1, unsupportedPages: MAX_UNSUPPORTED_PAGES - 1, truncated: false });
  });
});

describe('scanPdfBytes: unreadable files', () => {
  it.each([
    ['empty', new Uint8Array(0)],
    ['text', new TextEncoder().encode('this is not a PDF at all')],
    ['garbage', new Uint8Array(5000).map((_, i) => (i * 7919) % 256)],
  ])('rejects %s with a translated message', async (_label, bytes) => {
    await expect(scanPdfBytes(bytes, context())).rejects.toThrow('Ce PDF n’a pas pu être lu.');
  });

  it('does not take a truncated PDF for a scan', async () => {
    const bytes = await buildPdf([scanPage(1), scanPage(2), scanPage(3)]);
    const outcome = await scanPdfBytes(bytes.subarray(0, Math.floor(bytes.length / 2)), context()).then(
      (result) => result,
      () => 'rejected' as const,
    );
    if (outcome !== 'rejected') {
      expect(outcome.status === 'scanned' && isConvertible(outcome)).toBe(false);
    }
  });
});

describe('scanPdfBytes: progress and stopping', () => {
  it('reports each page', async () => {
    const progress = vi.fn();
    await scanPdfBytes(await buildPdf([scanPage(1), scanPage(2), scanPage(3)]), { signal: new AbortController().signal, progress });
    expect(progress.mock.calls).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });

  it('stops before the next page when asked', async () => {
    const controller = new AbortController();
    const progress = vi.fn((processed: number) => {
      if (processed === 1) controller.abort();
    });
    const result = await scanPdfBytes(await buildPdf([scanPage(1), scanPage(2), scanPage(3)]), { signal: controller.signal, progress });
    expect(result).toEqual({ status: 'cancelled' });
    expect(progress).toHaveBeenCalledTimes(1);
  });

  it('stops at once when it is already asked to', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await scanPdfBytes(await buildPdf([scanPage()]), { signal: controller.signal, progress: () => undefined })).toEqual({ status: 'cancelled' });
  });
});

describe('the fixtures', () => {
  it('make documents pdf-lib reads back with their pages', async () => {
    const document = await PDFDocument.load(await buildPdf([scanPage(1), scanPage(2)]));
    expect(document.getPageCount()).toBe(2);
  });
});
