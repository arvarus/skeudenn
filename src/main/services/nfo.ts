/**
 * Reads the `.nfo` file that can sit next to a comic (same name, `.nfo` extension) and turns it
 * into the metadata of the book. The file is user-supplied text, so nothing in it is trusted:
 * it is read through a size cap, tags are matched flatly (no XML parser, hence no entities beyond
 * the five predefined ones, no DTD, no external reference), every value is cleaned and bounded, and
 * a value that doesn't fit its field is dropped.
 *
 * It can also carry the facts of the archive (`<skeudenn pages files width height size/>`, ADR 0038),
 * which let a scan register the comic without opening it. That element is added to a user's file by
 * splicing bytes, never by decoding and re-encoding it. Everything here runs in linear time.
 * @module
 */
import { lstat, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { SUPPORTED_COMIC_EXTENSIONS } from '../../shared/comic';
import { CREDIT_ROLES, type CreditInput, type CreditRole, type LibraryEntry, type MetadataUpdate } from '../../shared/library';
import { validReleaseDate } from '../../shared/release-date';
import { splitPersonName } from '../../shared/title-parsing';
import { foldPath } from '../path-containment';

/** Largest `.nfo` that is read (bytes); a bigger file is ignored. */
export const MAX_NFO_BYTES = 256 * 1024;
/** Longest accepted text value (characters). */
const MAX_VALUE_LENGTH = 300;
/** Most credits taken from one file. */
const MAX_CREDITS = 50;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(text: string): string {
  return text.replace(/&(?:#(\d{1,6})|#x([0-9a-f]{1,5})|(amp|lt|gt|quot|apos));/gi, (_all, dec, hex, name) => {
    if (name) return ENTITIES[name.toLowerCase()];
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
  });
}

/** Longest raw text looked at when cleaning one value: values are cut to {@link MAX_VALUE_LENGTH} anyway. */
const MAX_RAW_LENGTH = 4000;
/** Most elements of one name taken from a file. */
const MAX_ELEMENTS = 200;

/** `text` without its `<…>` tags (an unclosed `<` stays as text), in one pass. */
function stripTags(text: string): string {
  let result = '';
  let from = 0;
  for (;;) {
    const open = text.indexOf('<', from);
    if (open === -1) break;
    const close = text.indexOf('>', open);
    // No `>` left: no later `<` can close either.
    if (close === -1) break;
    result += `${text.slice(from, open)} `;
    from = close + 1;
  }
  return result + text.slice(from);
}

/** `text` with its `<![CDATA[…]]>` wrappers removed (an unclosed one stays as text), in one pass. */
function unwrapCdata(text: string): string {
  let result = '';
  let from = 0;
  for (;;) {
    const open = text.indexOf('<![CDATA[', from);
    if (open === -1) break;
    const close = text.indexOf(']]>', open + 9);
    if (close === -1) break;
    result += text.slice(from, open) + text.slice(open + 9, close);
    from = close + 3;
  }
  return result + text.slice(from);
}

/** The text of a value: CDATA unwrapped, entities decoded, control characters and extra spaces removed, cut to length. */
function cleanValue(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const text = decode(stripTags(unwrapCdata(raw.slice(0, MAX_RAW_LENGTH)))).replace(/[\u0000-\u001f\u007f]/g, ' ');
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_VALUE_LENGTH);
}

interface Element {
  attributes: string;
  text: string;
}

const isSpace = (char: string | undefined) => char !== undefined && /\s/.test(char);

/**
 * Every `<name …>text</name>` of the file, in order (names compared ignoring case), at most
 * {@link MAX_ELEMENTS}. Found with `indexOf` rather than a lazy regex, which re-scans the rest of the file
 * for each opening tag that has no closing one: a 256 KiB file of `<author>` took seconds.
 */
function elements(xml: string, name: string): Element[] {
  const lower = xml.toLowerCase();
  const open = `<${name.toLowerCase()}`;
  const close = `</${name.toLowerCase()}`;
  const found: Element[] = [];
  let from = 0;
  while (found.length < MAX_ELEMENTS) {
    const start = lower.indexOf(open, from);
    if (start === -1) break;
    const afterName = start + open.length;
    const next = xml[afterName];
    if (next !== '>' && !isSpace(next)) {
      from = afterName;
      continue;
    }
    const tagEnd = xml.indexOf('>', afterName);
    if (tagEnd === -1) break;
    // A closing tag is `</name`, optional spaces, `>`; one that isn't is skipped.
    let end = lower.indexOf(close, tagEnd + 1);
    let afterClose = -1;
    while (end !== -1) {
      let cursor = end + close.length;
      while (isSpace(xml[cursor])) cursor++;
      if (xml[cursor] === '>') {
        afterClose = cursor + 1;
        break;
      }
      end = lower.indexOf(close, end + close.length);
    }
    // No closing tag here: none can follow a later opening tag either.
    if (afterClose === -1) break;
    found.push({
      attributes: xml.slice(afterName, tagEnd).slice(0, 1000),
      text: cleanValue(xml.slice(tagEnd + 1, end)),
    });
    from = afterClose;
  }
  return found;
}

function firstText(xml: string, ...names: string[]): string {
  for (const name of names) {
    const found = elements(xml, name).find((element) => element.text !== '');
    if (found) return found.text;
  }
  return '';
}

function attribute(attributes: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attributes);
  return cleanValue(match?.[1] ?? match?.[2] ?? '');
}

function creditRole(attributes: string): CreditRole {
  const role = attribute(attributes, 'role').toLowerCase();
  return (CREDIT_ROLES as readonly string[]).includes(role) ? (role as CreditRole) : 'author';
}

/**
 * The metadata a `.nfo` holds: `<title>`, `<series>`, `<volume>` (or `<number>`), the date from
 * `<releasedate>`, `<premiered>` or `<year>`, `<language>` (a 2 or 3 letter code) and one
 * `<author role="writer">Name</author>` per credit (`<writer>`/`<artist>`… are read too; a missing or
 * unknown role is `author`). Only the fields present and valid are in the result, which is `null`
 * when the file holds nothing usable.
 */
export function parseNfo(text: string): MetadataUpdate | null {
  const update: MetadataUpdate = {};

  const title = firstText(text, 'title');
  if (title) update.title = title;
  const series = firstText(text, 'series');
  if (series) update.series = series;
  const volume = firstText(text, 'volume', 'number');
  if (volume) update.volume = volume;
  const date = validReleaseDate(firstText(text, 'releasedate', 'premiered', 'year'));
  if (date) update.releaseDate = date;
  const language = firstText(text, 'language').toLowerCase();
  if (/^[a-z]{2,3}$/.test(language)) update.language = language;

  const credits: CreditInput[] = [];
  const addCredit = (name: string, role: CreditRole) => {
    const person = splitPersonName(name);
    if (person.lastName !== '') credits.push({ ...person, role });
  };
  for (const author of elements(text, 'author')) addCredit(author.text, creditRole(author.attributes));
  for (const role of CREDIT_ROLES.filter((r) => r !== 'author')) {
    for (const element of elements(text, role)) addCredit(element.text, role);
  }
  if (credits.length > 0) update.credits = credits.slice(0, MAX_CREDITS);

  return Object.keys(update).length > 0 ? update : null;
}

/** What a `.nfo` records about the archive itself, so that a scan doesn't have to open it. */
export interface ArchiveFacts {
  pageCount: number;
  fileCount: number;
  avgPageWidth: number;
  avgPageHeight: number;
  /** Size of the comic file the other values were read from: they only count for a file of that size. */
  fileSize: number;
}

/** The element holding the facts, and the attribute of each. */
const FACTS_ELEMENT = 'skeudenn';
const FACT_ATTRIBUTES: [string, keyof ArchiveFacts, number][] = [
  ['pages', 'pageCount', 100_000],
  ['files', 'fileCount', 1_000_000],
  ['width', 'avgPageWidth', 1_000_000],
  ['height', 'avgPageHeight', 1_000_000],
  ['size', 'fileSize', Number.MAX_SAFE_INTEGER],
];
/** Longest attribute text of the facts element that is looked at. */
const MAX_FACTS_ATTRIBUTES = 500;

/** The values when all five are whole numbers in their bounds and agree with each other, else null. */
function validFacts(values: Partial<ArchiveFacts>): ArchiveFacts | null {
  for (const [, key, max] of FACT_ATTRIBUTES) {
    const value = values[key];
    if (value === undefined || !Number.isSafeInteger(value) || value < 1 || value > max) return null;
  }
  const facts = values as ArchiveFacts;
  // Every page is a file of the archive.
  return facts.fileCount >= facts.pageCount ? facts : null;
}

function factsElement(facts: ArchiveFacts): string {
  const attributes = FACT_ATTRIBUTES.map(([name, key]) => `${name}="${facts[key]}"`).join(' ');
  return `<${FACTS_ELEMENT} ${attributes}/>`;
}

interface Tag {
  kind: 'open' | 'close' | 'empty';
  /** Lower case. */
  name: string;
  start: number;
  end: number;
  /** Between the name and the end of an opening tag. */
  attributes: string;
}

const TAG_NAME = /[A-Za-z_:][\w.:-]*/y;

/**
 * The tags of `text`, in order, leaving out what is inside comments, CDATA sections and processing
 * instructions, in one pass. Null when one of those, or a quoted attribute, is never closed: nothing can
 * then be said about where the elements are.
 */
function scanTags(text: string): Tag[] | null {
  const tags: Tag[] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf('<', from);
    if (start === -1) return tags;
    const skipped = (['<!--', '<![CDATA[', '<?'] as const).find((opening) => text.startsWith(opening, start));
    if (skipped) {
      const closing = skipped === '<!--' ? '-->' : skipped === '<?' ? '?>' : ']]>';
      const end = text.indexOf(closing, start + skipped.length);
      if (end === -1) return null;
      from = end + closing.length;
      continue;
    }
    const isClose = text[start + 1] === '/';
    TAG_NAME.lastIndex = start + (isClose ? 2 : 1);
    const name = TAG_NAME.exec(text)?.[0];
    const afterName = TAG_NAME.lastIndex;
    const next = text[afterName];
    from = start + 1;
    if (!name || !(next === '>' || (next === '/' && !isClose) || isSpace(next))) continue;
    let cursor = afterName;
    while (cursor < text.length && text[cursor] !== '>' && text[cursor] !== '<') {
      const quote = text[cursor];
      if (!isClose && (quote === '"' || quote === "'")) {
        const closing = text.indexOf(quote, cursor + 1);
        if (closing === -1) return null;
        cursor = closing;
      }
      cursor++;
    }
    // Not a tag after all: go on from whatever interrupted it.
    from = cursor;
    if (text[cursor] !== '>') continue;
    from = cursor + 1;
    const empty = !isClose && text[cursor - 1] === '/';
    tags.push({
      kind: isClose ? 'close' : empty ? 'empty' : 'open',
      name: name.toLowerCase(),
      start,
      end: cursor + 1,
      attributes: isClose ? '' : text.slice(afterName, empty ? cursor - 1 : cursor),
    });
  }
}

const isFactsElement = (tag: Tag) => tag.kind === 'empty' && tag.name === FACTS_ELEMENT;

/** Whether only a byte order mark, whitespace, comments and processing instructions make up `prologue`. */
function isPrologue(prologue: string): boolean {
  // The UTF-8 byte order mark, as read one byte per character.
  let from = prologue.startsWith('\xef\xbb\xbf') ? 3 : 0;
  for (;;) {
    while (' \t\r\n'.includes(prologue[from] ?? '-')) from++;
    if (from === prologue.length) return true;
    const closing = prologue.startsWith('<!--', from) ? '-->' : prologue.startsWith('<?', from) ? '?>' : null;
    if (!closing) return false;
    const end = prologue.indexOf(closing, from + 2);
    if (end === -1) return false;
    from = end + closing.length;
  }
}

/**
 * The closing tag of the document's root element, when there is a real one: nothing but a prologue before
 * the first tag, every element closed in order, and that first element closed by the very last tag and
 * only then. Null otherwise (markup inside plain text, several top-level elements, mismatched tags).
 */
function rootClosingTag(text: string, tags: Tag[]): Tag | null {
  const root = tags[0];
  if (root?.kind !== 'open' || !isPrologue(text.slice(0, root.start))) return null;
  const opened: string[] = [];
  for (const [index, tag] of tags.entries()) {
    if (tag.kind === 'open') {
      opened.push(tag.name);
    } else if (tag.kind === 'close') {
      if (opened.pop() !== tag.name) return null;
      if (opened.length === 0) return index === tags.length - 1 ? tag : null;
    }
  }
  return null;
}

/**
 * The archive facts a `.nfo` holds: its single `<skeudenn … />` element (outside comments and CDATA),
 * with the five values present and plausible. Null otherwise: several elements, a missing, repeated or
 * out of range value, or a malformed file.
 */
export function parseNfoFacts(text: string): ArchiveFacts | null {
  const elements = scanTags(text)?.filter(isFactsElement);
  if (elements?.length !== 1 || elements[0].attributes.length > MAX_FACTS_ATTRIBUTES) return null;
  const found = new Map<string, string>();
  for (const [, name, double, single] of elements[0].attributes.matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (found.has(name)) return null;
    found.set(name, double ?? single);
  }
  const values: Partial<ArchiveFacts> = {};
  for (const [name, key] of FACT_ATTRIBUTES) {
    const value = found.get(name);
    if (value === undefined || !/^\d{1,16}$/.test(value)) return null;
    values[key] = Number(value);
  }
  return validFacts(values);
}

/**
 * The bytes of the `.nfo` `file` with `facts` in it: its own `<skeudenn/>` element is replaced, else one
 * is added just before the closing tag of the root element. Every other byte stays as it was: the file
 * is read one byte per character (Latin-1), so a position in the text is a position in the file whatever
 * its encoding, and nothing is re-encoded. Null when there is nothing to change or it isn't safe: UTF-16
 * or binary content, a malformed file, no single root element holding all the others (plain text, loose
 * or mismatched elements), or a result over `MAX_NFO_BYTES`. Plain text may follow the root (a link).
 */
export function spliceNfoFacts(file: Buffer, facts: ArchiveFacts): Buffer | null {
  if (file.length > MAX_NFO_BYTES || file.includes(0)) return null;
  if ((file[0] === 0xff && file[1] === 0xfe) || (file[0] === 0xfe && file[1] === 0xff)) return null;
  const text = file.toString('latin1');
  const tags = scanTags(text);
  if (!tags) return null;
  const element = factsElement(facts);
  const own = tags.filter(isFactsElement);
  let edits: { start: number; end: number; text: string }[];
  if (own.length > 0) {
    if (own.length === 1 && text.slice(own[0].start, own[0].end) === element) return null;
    edits = own.map((tag, index) => ({ start: tag.start, end: tag.end, text: index === 0 ? element : '' }));
  } else {
    const last = rootClosingTag(text, tags);
    // After the root's child elements: inside a value, the element would become part of it.
    if (!last) return null;
    if (!text.slice(0, last.start).trimEnd().endsWith('>')) return null;
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const ownLine = text[last.start - 1] === '\n';
    edits = [{ start: last.start, end: last.start, text: ownLine ? `  ${element}${eol}` : element }];
  }
  const parts: Buffer[] = [];
  let from = 0;
  for (const edit of edits) {
    parts.push(file.subarray(from, edit.start), Buffer.from(edit.text, 'latin1'));
    from = edit.end;
  }
  parts.push(file.subarray(from));
  const result = Buffer.concat(parts);
  return result.length <= MAX_NFO_BYTES ? result : null;
}

/** The `.nfo` that goes with a comic: same folder, same name. */
export function nfoPathFor(comicPath: string): string {
  return path.join(path.dirname(comicPath), `${path.basename(comicPath, path.extname(comicPath))}.nfo`);
}

/** What a `.nfo` holds: the book's information and the facts of its archive, each null when it has none. */
export interface NfoContent {
  metadata: MetadataUpdate | null;
  facts: ArchiveFacts | null;
}

/**
 * Reads the `.nfo` next to `comicPath`. `null` when there is none, when it is not a regular file
 * or is larger than `MAX_NFO_BYTES`, when it can't be read, or when it holds nothing usable: a
 * sidecar never makes an addition fail.
 */
export async function readNfoFor(comicPath: string): Promise<NfoContent | null> {
  const nfo = nfoPathFor(comicPath);
  try {
    const info = await stat(nfo);
    if (!info.isFile() || info.size > MAX_NFO_BYTES) return null;
    const text = await readFile(nfo, 'utf8');
    const content = { metadata: parseNfo(text), facts: parseNfoFacts(text) };
    return content.metadata || content.facts ? content : null;
  } catch {
    return null;
  }
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * The `.nfo` text describing a library entry, in the shape `parseNfo()` reads back: the title, the
 * series, volume, date and language when known, one `<author role="…">First Last</author>` per credit,
 * and the archive's facts when given (`parseNfoFacts()`).
 */
export function buildNfo(
  entry: Pick<LibraryEntry, 'title' | 'series' | 'volume' | 'releaseDate' | 'language' | 'credits'>,
  facts: ArchiveFacts | null = null,
): string {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<book>', `  <title>${escapeXml(entry.title)}</title>`];
  const fields: [string, string | null][] = [
    ['series', entry.series],
    ['volume', entry.volume],
    ['releasedate', entry.releaseDate],
    ['language', entry.language],
  ];
  for (const [name, value] of fields) {
    if (value) lines.push(`  <${name}>${escapeXml(value)}</${name}>`);
  }
  for (const credit of entry.credits) {
    const name = [credit.firstName, credit.lastName].filter(Boolean).join(' ');
    lines.push(`  <author role="${credit.role}">${escapeXml(name)}</author>`);
  }
  if (facts) lines.push(`  ${factsElement(facts)}`);
  lines.push('</book>', '');
  return lines.join('\n');
}

/** What the writers take of a library entry. */
export type NfoEntry = Parameters<typeof buildNfo>[0] &
  Pick<LibraryEntry, 'path' | 'pageCount' | 'fileCount' | 'fileSize' | 'avgPageWidth' | 'avgPageHeight'>;

/** The facts the library has of a book, null while they are incomplete (pages not measured yet). */
function recordedFacts(entry: NfoEntry): ArchiveFacts | null {
  return validFacts({
    pageCount: entry.pageCount,
    fileCount: entry.fileCount,
    avgPageWidth: entry.avgPageWidth ?? undefined,
    avgPageHeight: entry.avgPageHeight ?? undefined,
    fileSize: entry.fileSize,
  });
}

/** Whether another comic of the same folder and name (`Tome 1.cbr` beside `Tome 1.cbz`) uses the same `.nfo`. */
async function sharesNfo(comicPath: string): Promise<boolean> {
  const stem = nfoPathFor(comicPath).slice(0, -'.nfo'.length);
  for (const extension of SUPPORTED_COMIC_EXTENSIONS) {
    for (const candidate of [`${stem}.${extension}`, `${stem}.${extension.toUpperCase()}`]) {
      if (candidate.toLowerCase() === comicPath.toLowerCase()) continue;
      if (await stat(candidate).then((info) => info.isFile(), () => false)) return true;
    }
  }
  return false;
}

/**
 * Whether `facts` may be written beside the comic: the file on disk still has the size they were read
 * from (old facts are never stamped with a new size), and the `.nfo` is this comic's alone (two comics
 * sharing one would overwrite each other's facts at every run).
 */
async function writable(comicPath: string, facts: ArchiveFacts): Promise<boolean> {
  try {
    return (await stat(comicPath)).size === facts.fileSize && !(await sharesNfo(comicPath));
  } catch {
    return false;
  }
}

async function currentFacts(entry: NfoEntry): Promise<ArchiveFacts | null> {
  const facts = recordedFacts(entry);
  return facts && (await writable(entry.path, facts)) ? facts : null;
}

/**
 * The `.nfo` writes run one at a time: a measure completing a file while a lookup's save replaces it
 * would otherwise put the old text back. What only reads runs outside, several books at once.
 */
let lastWrite: Promise<unknown> = Promise.resolve();

function inTurn<T>(write: () => Promise<T>): Promise<T> {
  const result = lastWrite.then(write);
  lastWrite = result.catch(() => undefined);
  return result;
}

/** How many times each `.nfo` was written here: what was read before a write has to be read again. */
const writes = new Map<string, number>();
const writeCount = (target: string) => writes.get(foldPath(target)) ?? 0;
const countWrite = (target: string) => writes.set(foldPath(target), writeCount(target) + 1);

/** What tells that a file is still the one that was read; null when there is no regular file there. */
async function fileState(file: string) {
  const info = await lstat(file, { bigint: true }).catch(() => null);
  return info?.isFile() ? info : null;
}

type FileState = NonNullable<Awaited<ReturnType<typeof fileState>>>;

const sameFile = (before: FileState, now: FileState | null) =>
  now !== null && now.ino === before.ino && now.size === before.size && now.mtimeNs === before.mtimeNs;

/**
 * Writes `content` aside then renames it over `target`: `rename` replaces a symbolic link itself, where
 * `writeFile` would write through it into whatever it points at (a link planted in a folder of comics).
 * A file being replaced gives its mode to the new one, which is flushed to disk before the rename; its
 * owner, ACLs, extended attributes and hard links are not preserved (another name of the same file keeps
 * the old content). `stillWanted` is asked just before the rename: false leaves everything as it is.
 */
async function replaceFile(target: string, content: string | Buffer, stillWanted?: () => Promise<boolean>): Promise<boolean> {
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    const original = await fileState(target);
    const file = await open(temporary, 'wx');
    try {
      await file.writeFile(content);
      if (original) {
        // Some network shares refuse to change a mode: the content still has to be written.
        await file.chmod(Number(original.mode & 0o7777n)).catch(() => undefined);
        await file.sync();
      }
    } finally {
      await file.close();
    }
    if (stillWanted && !(await stillWanted())) {
      await rm(temporary, { force: true });
      return false;
    }
    await rename(temporary, target);
    return true;
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
    return false;
  }
}

/**
 * Writes the `.nfo` of a library entry next to its comic, replacing the one that is there: the
 * user just accepted new information for it. The new file keeps the mode of the one it replaces, not its
 * ACLs or hard links. Returns whether the file was written; any failure
 * (read-only folder, file gone) is reported as `false`, the information being saved in the library
 * anyway.
 */
export function writeNfo(entry: NfoEntry): Promise<boolean> {
  return inTurn(async () => {
    const target = nfoPathFor(entry.path);
    const written = await replaceFile(target, buildNfo(entry, await currentFacts(entry)));
    if (written) countWrite(target);
    return written;
  });
}

/**
 * Writes the `.nfo` of a library entry next to its comic unless one is already there (which this never
 * touches, see {@link completeNfo}). Returns whether a file was created; any failure (read-only
 * folder, file gone) is reported as `false`: a sidecar never makes a resynchronization fail.
 */
export async function writeNfoIfMissing(entry: NfoEntry): Promise<boolean> {
  const target = nfoPathFor(entry.path);
  // Looked at first, so that a file already there costs no other disk access.
  if (await lstat(target).then(() => true, () => false)) return false;
  const content = buildNfo(entry, await currentFacts(entry));
  return inTurn(async () => {
    try {
      // `wx`: a file that appeared since the look above is left as it is.
      await writeFile(target, content, { encoding: 'utf8', flag: 'wx' });
      countWrite(target);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Adds the archive's facts to the `.nfo` already beside a comic, or brings them up to date, keeping the
 * rest of the file byte for byte (`spliceNfoFacts()`). Does nothing while the facts are incomplete or
 * don't match the file on disk, when there is no `.nfo`, or when it is a link, not a regular file or not
 * safe to extend. Also does nothing when the `.nfo` changed, moved or went, or the comic went, while the
 * new text was being written (the page measure runs beside the library's moves). The rewritten file keeps
 * the mode of the old one; its owner, ACLs, extended attributes and hard links are not preserved.
 * Returns whether the file changed; it never fails.
 */
export async function completeNfo(entry: NfoEntry): Promise<boolean> {
  const facts = recordedFacts(entry);
  if (!facts) return false;
  const target = nfoPathFor(entry.path);

  /** Reads the file and gives its new bytes, null when it is to be left as it is. */
  const prepare = async () => {
    const count = writeCount(target);
    const read = await fileState(target);
    if (!read || read.size > MAX_NFO_BYTES) return null;
    const extended = spliceNfoFacts(await readFile(target), facts);
    if (!extended || !(await writable(entry.path, facts))) return null;
    return { count, read, extended };
  };

  try {
    const early = await prepare();
    if (!early) return false;
    return await inTurn(async () => {
      // Written here while waiting for the turn: the new text is read, or the old one would come back.
      const prepared = writeCount(target) === early.count ? early : await prepare();
      if (!prepared) return false;
      // Checked again at the last moment: a move or a removal meanwhile must not bring the file back, and a
      // change made to it meanwhile must not be lost.
      const written = await replaceFile(
        target,
        prepared.extended,
        async () => sameFile(prepared.read, await fileState(target)) && (await fileState(entry.path)) !== null,
      );
      if (written) countWrite(target);
      return written;
    });
  } catch {
    return false;
  }
}
