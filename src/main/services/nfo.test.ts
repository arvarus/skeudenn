import { chmod, lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildNfo,
  completeNfo,
  MAX_NFO_BYTES,
  nfoPathFor,
  parseNfo,
  parseNfoFacts,
  readNfoFor,
  spliceNfoFacts,
  writeNfo,
  writeNfoIfMissing,
} from './nfo';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  dirs.length = 0;
});

describe('parseNfo', () => {
  it('reads the fields and the credits', () => {
    const update = parseNfo(`<?xml version="1.0"?>
      <book>
        <title>Arctic-Nation</title><series>Blacksad</series><volume>2</volume>
        <releasedate>2003-05-12</releasedate><language>FR</language>
        <author role="writer">Juan Díaz Canales</author>
        <author role="artist">Guarnido, Juanjo</author>
        <author>Anonyme</author>
      </book>`);
    expect(update).toEqual({
      title: 'Arctic-Nation',
      series: 'Blacksad',
      volume: '2',
      releaseDate: '2003-05-12',
      language: 'fr',
      credits: [
        { firstName: 'Juan Díaz', lastName: 'Canales', role: 'writer' },
        { firstName: 'Juanjo', lastName: 'Guarnido', role: 'artist' },
        { firstName: '', lastName: 'Anonyme', role: 'author' },
      ],
    });
  });

  it('falls back on <year>, role elements and an unknown role', () => {
    const update = parseNfo('<year>2003</year><writer>Hergé</writer><author role="boss">X Y</author>');
    expect(update?.releaseDate).toBe('2003');
    expect(update?.credits).toEqual([
      { firstName: 'X', lastName: 'Y', role: 'author' },
      { firstName: '', lastName: 'Hergé', role: 'writer' },
    ]);
  });

  it('drops invalid values and returns null when nothing is usable', () => {
    expect(parseNfo('<releasedate>2003-02-31</releasedate><language>français</language>')).toBeNull();
    expect(parseNfo('not xml at all')).toBeNull();
  });

  it('decodes the predefined entities and strips markup and control characters', () => {
    const update = parseNfo('<title><![CDATA[A <b>&amp;</b>\u0000B]]></title><series>Tom &amp; Jerry &#x41;&bogus;</series>');
    expect(update?.title).toBe('A & B');
    expect(update?.series).toBe('Tom & Jerry A&bogus;');
  });

  it('bounds the length of a value and the number of credits', () => {
    const authors = Array.from({ length: 80 }, (_, i) => `<author>P${i} Name</author>`).join('');
    const update = parseNfo(`<title>${'x'.repeat(1000)}</title>${authors}`);
    expect(update?.title).toHaveLength(300);
    expect(update?.credits).toHaveLength(50);
  });
});

describe('parseNfo on hostile input', () => {
  // These made the lazy regexes re-scan the whole file for every opening tag: 4 to 19 s at 256 KiB, in the main process.
  it.each(['<title>', '<author>', '<writer ', '<![CDATA[', '<', '<author role="a">x</author '])(
    'stays fast on a file full of %j',
    (unit) => {
      const xml = unit.repeat(Math.floor(MAX_NFO_BYTES / unit.length));
      const start = performance.now();
      parseNfo(xml);
      expect(performance.now() - start).toBeLessThan(500);
    },
  );

  it('still reads an element after an unclosed lookalike and with spaced closing tags', () => {
    const nfo = parseNfo('<titlefoo>x</titlefoo><title>Un</title ><author role="writer">Jean Van Hamme</author  >');
    expect(nfo?.title).toBe('Un');
    expect(nfo?.credits).toEqual([{ firstName: 'Jean', lastName: 'Van Hamme', role: 'writer' }]);
  });
});

const UNMEASURED = { pageCount: 0, fileCount: 0, fileSize: 0, avgPageWidth: null, avgPageHeight: null };
const FACTS = { pageCount: 3, fileCount: 4, avgPageWidth: 800, avgPageHeight: 1200, fileSize: 5 };
const ELEMENT = '<skeudenn pages="3" files="4" width="800" height="1200" size="5"/>';

describe('parseNfoFacts', () => {
  it('reads the element, alone or among the information', () => {
    expect(parseNfoFacts(ELEMENT)).toEqual(FACTS);
    expect(parseNfoFacts(`<book><title>A</title>\n ${ELEMENT}\n</book>`)).toEqual(FACTS);
  });

  it.each([
    ['a missing value', '<skeudenn pages="3" files="4" width="800" height="1200"/>'],
    ['a repeated value', ELEMENT.replace('/>', ' size="5"/>')],
    ['a zero', ELEMENT.replace('width="800"', 'width="0"')],
    ['a negative value', ELEMENT.replace('width="800"', 'width="-8"')],
    ['a fraction', ELEMENT.replace('width="800"', 'width="8.5"')],
    ['a value out of bounds', ELEMENT.replace('pages="3"', 'pages="999999999"')],
    ['a huge value', ELEMENT.replace('size="5"', 'size="99999999999999999999"')],
    ['fewer files than pages', ELEMENT.replace('files="4"', 'files="2"')],
    ['two elements', `${ELEMENT}${ELEMENT}`],
    ['an element inside a comment', `<!-- ${ELEMENT} -->`],
    ['an element inside CDATA', `<a><![CDATA[${ELEMENT}]]></a>`],
    ['an unclosed comment', `${ELEMENT}<!--`],
    ['an overlong element', ELEMENT.replace('/>', ` ${'x'.repeat(600)}/>`)],
    ['no element', '<title>A</title>'],
  ])('ignores %s', (_name, text) => {
    expect(parseNfoFacts(text)).toBeNull();
  });

  it.each(['<a ', '<a "', '<!--', '<![CDATA[', '<?', '</a ', '<a>', '</a>', '<!---->', '<', '<skeudenn x '])(
    'takes linear time on a file of %j',
    (piece) => {
      const text = piece.repeat(Math.floor(MAX_NFO_BYTES / piece.length));
      const start = performance.now();
      parseNfoFacts(text);
      spliceNfoFacts(Buffer.from(text), FACTS);
      expect(performance.now() - start).toBeLessThan(1000);
    },
  );
});

describe('spliceNfoFacts', () => {
  const splice = (text: string) => spliceNfoFacts(Buffer.from(text, 'latin1'), FACTS)?.toString('latin1') ?? null;

  it('adds the element before the closing tag of the root, keeping every other byte', () => {
    const before = '<?xml version="1.0" encoding="ISO-8859-1"?>\r\n<movie>\r\n  <title>Ast\xe9rix</title>\r\n</movie>\r\nhttp://example.org/x\r\n';
    expect(splice(before)).toBe(before.replace('</movie>', `  ${ELEMENT}\r\n</movie>`));
  });

  it('is not fooled by a closing tag in a comment or CDATA', () => {
    const before = '<book><a>x</a></book><!-- </book> --><![CDATA[</book>]]>';
    expect(splice(before)).toBe(`<book><a>x</a>${ELEMENT}</book><!-- </book> --><![CDATA[</book>]]>`);
  });

  it('replaces its own element where it is, and keeps one only', () => {
    const old = ELEMENT.replace('size="5"', 'size="9"');
    expect(splice(`<book>${old}<title>A</title></book>`)).toBe(`<book>${ELEMENT}<title>A</title></book>`);
    expect(splice(`<book>${old}<t>A</t>${old}</book>`)).toBe(`<book>${ELEMENT}<t>A</t></book>`);
  });

  it('accepts a prologue before the root', () => {
    const before = '\xef\xbb\xbf<?xml version="1.0"?>\n<!-- by me -->\n<book><a>x</a></book>';
    expect(splice(before)).toBe(before.replace('</book>', `${ELEMENT}</book>`));
  });

  it('changes nothing when the facts are already there', () => {
    expect(splice(`<book>${ELEMENT}</book>`)).toBeNull();
  });

  it.each([
    ['plain text', 'Scanned by someone'],
    ['loose elements', '<title>A</title>\n<series>B</series>'],
    ['a single value', '<title>A</title>'],
    ['markup in plain text', 'Release <b><i>x</i></b> text <b><u>y</u></b> end'],
    ['two elements of the same name', '<title>x</title><title><i>y</i></title>'],
    ['elements before the root', '<a/><book><t>x</t></book>'],
    ['elements after the root', '<book><t>x</t></book><b></b>'],
    ['mismatched tags', '<book><a></b></book>'],
    ['no closing tag', '<book><title>'],
    ['an unclosed comment', '<book><a>x</a></book><!--'],
    ['UTF-16', '\xff\xfe<\x00a\x00>\x00'],
    ['a result over the size limit', `<book><a>${'x'.repeat(MAX_NFO_BYTES - 30)}</a></book>`],
    ['a file over the size limit', `<book><a>${'x'.repeat(MAX_NFO_BYTES)}</a></book>`],
  ])('leaves %s alone', (_name, text) => {
    expect(splice(text)).toBeNull();
  });
});

describe('completeNfo', () => {
  async function comic(nfo: string | Buffer): Promise<string> {
    const d = await mkdtemp(path.join(tmpdir(), 'skeudenn-nfo-'));
    dirs.push(d);
    const file = path.join(d, 'Tome 1.cbz');
    await writeFile(file, '12345');
    await writeFile(nfoPathFor(file), nfo);
    return file;
  }
  const entry = (file: string) => ({
    title: 'Un', series: null, volume: null, releaseDate: null, language: null, credits: [], path: file, ...FACTS,
  });

  it('adds the facts to an existing file, byte for byte otherwise, then leaves it alone', async () => {
    const latin1 = Buffer.from('<book>\n  <title>Ast\xe9rix</title>\n</book>\n', 'latin1');
    const file = await comic(latin1);
    expect(await completeNfo(entry(file))).toBe(true);
    const after = await readFile(nfoPathFor(file));
    expect(after.toString('latin1')).toBe(latin1.toString('latin1').replace('</book>', `  ${ELEMENT}\n</book>`));
    expect(await completeNfo(entry(file))).toBe(false);
    expect(await readdir(path.dirname(file))).toEqual(['Tome 1.cbz', 'Tome 1.nfo']);
  });

  it('writes nothing for unmeasured pages, another file size, a missing comic or no .nfo', async () => {
    const text = '<book><a>x</a></book>';
    const file = await comic(text);
    expect(await completeNfo({ ...entry(file), avgPageWidth: null })).toBe(false);
    expect(await completeNfo({ ...entry(file), fileSize: 6 })).toBe(false);
    await rm(file);
    expect(await completeNfo(entry(file))).toBe(false);
    expect(await readFile(nfoPathFor(file), 'utf8')).toBe(text);
    await rm(nfoPathFor(file));
    await writeFile(file, '12345');
    expect(await completeNfo(entry(file))).toBe(false);
  });

  it('keeps the mode of the file it replaces', async () => {
    const file = await comic('<book><a>x</a></book>');
    await chmod(nfoPathFor(file), 0o400);
    const { mode } = await lstat(nfoPathFor(file));
    // Windows refuses to rename over a read-only file: nothing changes there.
    if (process.platform === 'win32') {
      expect(await completeNfo(entry(file))).toBe(false);
      await chmod(nfoPathFor(file), 0o600);
      expect(await readdir(path.dirname(file))).toEqual(['Tome 1.cbz', 'Tome 1.nfo']);
    } else {
      expect(await completeNfo(entry(file))).toBe(true);
      expect((await lstat(nfoPathFor(file))).mode).toBe(mode);
    }
  });

  it('writes no facts to a .nfo two comics share', async () => {
    const file = await comic('<book><a>x</a></book>');
    await writeFile(file.replace(/cbz$/, 'pdf'), '12345');
    expect(await completeNfo(entry(file))).toBe(false);
    await writeNfo(entry(file));
    expect(parseNfoFacts(await readFile(nfoPathFor(file), 'utf8'))).toBeNull();
  });

  it('does not touch a symbolic link', async (ctx) => {
    const file = await comic('');
    const precious = path.join(path.dirname(file), 'precious.txt');
    await writeFile(precious, '<book><a>x</a></book>');
    await rm(nfoPathFor(file));
    try {
      await symlink(precious, nfoPathFor(file));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES') ctx.skip('symbolic links cannot be created here');
      throw error;
    }
    expect(await completeNfo(entry(file))).toBe(false);
    expect(await readFile(precious, 'utf8')).toBe('<book><a>x</a></book>');
  });

  it('is part of a file written whole', async () => {
    const file = await comic('');
    await writeNfo(entry(file));
    expect((await readNfoFor(file))?.facts).toEqual(FACTS);
  });
});

describe('readNfoFor', () => {
  async function dir(): Promise<string> {
    const d = await mkdtemp(path.join(tmpdir(), 'skeudenn-nfo-'));
    dirs.push(d);
    return d;
  }

  it('reads the sidecar of the same name', async () => {
    const d = await dir();
    await writeFile(nfoPathFor(path.join(d, 'Tome 1.cbz')), '<title>Un</title>');
    expect(await readNfoFor(path.join(d, 'Tome 1.cbz'))).toEqual({ metadata: { title: 'Un' }, facts: null });
  });

  it('ignores a missing or oversized file', async () => {
    const d = await dir();
    expect(await readNfoFor(path.join(d, 'a.cbz'))).toBeNull();
    await writeFile(path.join(d, 'b.nfo'), `<title>${'x'.repeat(MAX_NFO_BYTES)}</title>`);
    expect(await readNfoFor(path.join(d, 'b.cbz'))).toBeNull();
  });
});

describe('buildNfo', () => {
  const entry = {
    title: 'Tom & <Jerry>',
    series: 'Cartoons',
    volume: '3',
    releaseDate: '2003-05',
    language: 'fr',
    credits: [
      { personId: '1', firstName: 'Jean', lastName: 'Van Hamme', role: 'writer' as const },
      { personId: '2', firstName: '', lastName: 'Moebius', role: 'artist' as const },
    ],
  };

  it('is read back by parseNfo', () => {
    expect(parseNfo(buildNfo(entry))).toEqual({
      title: 'Tom & <Jerry>',
      series: 'Cartoons',
      volume: '3',
      releaseDate: '2003-05',
      language: 'fr',
      credits: [
        { firstName: 'Jean', lastName: 'Van Hamme', role: 'writer' },
        { firstName: '', lastName: 'Moebius', role: 'artist' },
      ],
    });
  });

  it('leaves out the unknown fields', () => {
    const text = buildNfo({ title: 'Seul', series: null, volume: null, releaseDate: null, language: null, credits: [] });
    expect(parseNfo(text)).toEqual({ title: 'Seul' });
  });
});

describe('writeNfo', () => {
  const base = { title: 'Un', series: null, volume: null, releaseDate: null, language: null, credits: [], ...UNMEASURED };

  it('replaces the sidecar, leaving no temporary file', async () => {
    const d = await mkdtemp(path.join(tmpdir(), 'skeudenn-nfo-'));
    dirs.push(d);
    const comic = path.join(d, 'Tome 1.cbz');
    await writeFile(nfoPathFor(comic), '<title>Ancien</title>');
    expect(await writeNfo({ ...base, path: comic })).toBe(true);
    expect(await readFile(nfoPathFor(comic), 'utf8')).toContain('<title>Un</title>');
    expect(await readdir(d)).toEqual(['Tome 1.nfo']);
  });

  it('does not write through a symbolic link planted as the sidecar', async (ctx) => {
    const d = await mkdtemp(path.join(tmpdir(), 'skeudenn-nfo-'));
    dirs.push(d);
    const comic = path.join(d, 'Tome 1.cbz');
    const precious = path.join(d, 'precious.txt');
    await writeFile(precious, 'keep me');
    try {
      await symlink(precious, nfoPathFor(comic));
    } catch (error) {
      // Windows only lets an administrator, or Developer Mode, create a symbolic link.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES') ctx.skip('symbolic links cannot be created here');
      throw error;
    }

    expect(await writeNfo({ ...base, path: comic })).toBe(true);
    expect(await readFile(precious, 'utf8')).toBe('keep me');
    expect((await lstat(nfoPathFor(comic))).isSymbolicLink()).toBe(false);
    expect(await readFile(nfoPathFor(comic), 'utf8')).toContain('<title>Un</title>');
  });

  it('returns false when the folder is missing', async () => {
    expect(await writeNfo({ ...base, path: path.join(tmpdir(), 'skeudenn-nfo-none', 'a.cbz') })).toBe(false);
  });
});

describe('writeNfoIfMissing', () => {
  const base = { title: 'Un', series: null, volume: null, releaseDate: null, language: null, credits: [], ...UNMEASURED };

  it('creates the sidecar, then never overwrites it', async () => {
    const d = await mkdtemp(path.join(tmpdir(), 'skeudenn-nfo-'));
    dirs.push(d);
    const comic = path.join(d, 'Tome 1.cbz');
    expect(await writeNfoIfMissing({ ...base, path: comic })).toBe(true);
    expect(await readFile(nfoPathFor(comic), 'utf8')).toContain('<title>Un</title>');
    await writeFile(nfoPathFor(comic), '<title>Mien</title>');
    expect(await writeNfoIfMissing({ ...base, path: comic })).toBe(false);
    expect(await readFile(nfoPathFor(comic), 'utf8')).toBe('<title>Mien</title>');
  });

  it('returns false when the folder is missing', async () => {
    expect(await writeNfoIfMissing({ ...base, path: path.join(tmpdir(), 'skeudenn-nfo-none', 'a.cbz') })).toBe(false);
  });
});
