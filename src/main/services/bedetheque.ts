/**
 * Reads a book's information from a Bédéthèque album page, whose link the user pasted, or finds the
 * album of a series by name and volume. Bédéthèque (the BDGest' database) has no public API: the
 * pages' HTML is parsed, and the series is found through the JSON the BDGest search box uses.
 * @module
 */
import { t } from '../../shared/i18n';
import type { CreditInput, CreditRole } from '../../shared/library';
import { isBedethequeAlbumUrl, type MetadataCandidate, type MetadataQuery } from '../../shared/metadata';
import { splitPersonName } from '../../shared/title-parsing';
import { firstBetween, firstSequence, scanSequences, stripTags } from './html-scan';
import { getHtml, getJson, type HttpOptions } from './http-json';
import { lookupLog } from './lookup-log';
import { createPromiseCache } from './promise-cache';
import { createRequestPacer, type RequestPacer } from './request-pacer';

const SOURCE = 'Bédéthèque';

/** Bédéthèque's credit labels; the others ("Traduction", "Préface", "Autres"…) are dropped. */
const ROLES: Record<string, CreditRole> = {
  'scénario': 'writer',
  dessin: 'artist',
  couleurs: 'colorist',
  encrage: 'inker',
  lettrage: 'letterer',
  couverture: 'cover',
};

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Decodes the HTML entities found in Bédéthèque's text (named basics and numeric ones). */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
    if (code[0] === '#') {
      const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(point) ? String.fromCodePoint(point) : entity;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? entity;
  });
}

/** The text of an HTML fragment: tags dropped, entities decoded, whitespace collapsed. */
function textOf(html: string): string {
  return decodeEntities(stripTags(html)).replace(/\s+/g, ' ').trim();
}

// The page is read in linear time (see `html-scan.ts`): an element's content is found in steps, and a
// tag's attributes exclude `<` so that an attempt from an unclosed `<` stops at the next one.

/** A link whose quoted attribute values are skipped as a whole: a placeholder's `title` holds a raw "<N&B>". */
const LINK_OPEN = /<a\b(?:"[^"]*"|[^"<>])*>/i;
/** Any link, its attributes captured. */
const LINK_TAG = /<a\b([^<>]*)>/i;
/** An `<article>` opening tag, its attributes captured. */
const ARTICLE_OPEN = /<article\b([^<>]*)>/i;

/** Whether an `<article>` opening tag is the detail of an edition (class `bdt-edition--detail`). */
function isEditionDetail(opening: RegExpExecArray): boolean {
  return /\bbdt-edition--detail\b/i.test(opening[1]);
}

/** The opening of the superscript span that holds an album's other number (or, alone, a special's number). */
const NUMA_OPEN = /^<span class="bdt-numa">/i;
const SPAN_CLOSE = /<\/span>/i;

/**
 * A number as the site writes it, which an album can have in two numberings. The superscript span
 * next to the number is one of two things: a former number (numeric: `2`, `11`), or a suffix of the
 * number itself (letters only: the `a` of `12a`, the `TL` of `18TL`, `bis`).
 */
interface Numbering {
  /** The current number: the text before the `bdt-numa` span (with the span's text glued to it when that has no digit: `12a`), or the span's text when nothing precedes it (`HS1`). */
  current: string;
  /** The former number, the span's text next to a current one when it holds a digit (`2` in `17<span class="bdt-numa">2</span>`); empty when there is none. */
  former: string;
  /** What follows the number and its span (the `. Title` of an album page's subtitle); null when there is no span. */
  rest: string | null;
}

/**
 * Reads the number an element starts with: `17<span class="bdt-numa">2</span>` is the current number
 * 17 and the former number 2 (the `title` attribute of the list's span concatenates both, `172`, so it
 * isn't used), `12<span class="bdt-numa">a</span>` the number 12a (a span with no digit, `a`, `TL`,
 * `bis`, is a suffix of the number, not a former numbering), `<span class="bdt-numa">HS1</span>` the
 * number HS1 alone, `7<span class="bdt-numa"></span>` the number 7. Plain searches only: the markup
 * comes from the site.
 */
function splitNumbering(html: string): Numbering {
  const start = html.trimStart();
  const lt = start.indexOf('<');
  const lead = textOf(lt < 0 ? start : start.slice(0, lt));
  const opening = lt < 0 ? null : NUMA_OPEN.exec(start.slice(lt, lt + 40));
  if (!opening) {
    return { current: lead, former: '', rest: null };
  }
  const afterOpening = start.slice(lt + opening[0].length);
  const close = SPAN_CLOSE.exec(afterOpening);
  const inner = textOf(close ? afterOpening.slice(0, close.index) : afterOpening);
  const rest = close ? afterOpening.slice(close.index + close[0].length) : '';
  if (!lead) {
    return { current: inner, former: '', rest };
  }
  // A former numbering is numeric; letters alone (`12a`, `18TL`) complete the number.
  return inner && !/\d/.test(inner) ? { current: `${lead}${inner}`, former: '', rest } : { current: lead, former: inner, rest };
}

/** The `content` of the first `<meta itemprop="…">` in `html`. */
function metaItemprop(html: string, prop: string): string | null {
  const match = new RegExp(`<meta\\s+itemprop="${prop}"\\s+content="([^"]*)"`, 'i').exec(html);
  return match ? decodeEntities(match[1]).trim() || null : null;
}

/**
 * The release date: the legal deposit ("Dépôt légal") is `MM/YYYY`, with the exact day in
 * parentheses when Bédéthèque knows it. Its `datePublished` meta pads an unknown day with `01`, so
 * it is only used when that day is spelled out.
 */
function releaseDate(album: string): string | null {
  const deposit = firstBetween(album, /<li title="Dépôt légal">/i, /<\/li>/i);
  if (!deposit) {
    return null;
  }
  const published = metaItemprop(deposit, 'datePublished');
  if (published && /^\d{4}-\d{2}-\d{2}$/.test(published) && /\(\s*\d{1,2}(er)? \S+ \d{4}\s*\)/.test(textOf(deposit))) {
    return published;
  }
  const shown = textOf(firstBetween(deposit, /<b>/i, /<\/b>/i) ?? '');
  const monthYear = /^(\d{2})\/(\d{4})$/.exec(shown);
  if (monthYear) {
    return `${monthYear[2]}-${monthYear[1]}`;
  }
  return /^\d{4}$/.test(shown) ? shown : null;
}

/**
 * The album's credits, in the page's order. Placeholders such as `<N&B>` or `<Collectif>` aren't
 * people and are dropped; a person credited twice for the same role is kept once.
 */
function credits(album: string): CreditInput[] {
  const list =
    firstSequence(album, [/<div class="([^"]*)">/i, /<\/div>/i], (opening) => /\bliste-auteurs\b/i.test(opening[1]))
      ?.gaps[0] ?? '';
  const result: CreditInput[] = [];
  const seen = new Set<string>();
  for (const { gaps } of scanSequences(list, [LINK_OPEN, /<\/a>\s*<small>/i, /<\/small>/i])) {
    const name = textOf(gaps[0]);
    const role = ROLES[textOf(gaps[1]).replace(/[()]/g, '').trim().toLowerCase()];
    if (!role || !name || name.startsWith('<')) {
      continue;
    }
    const credit = { ...splitPersonName(name), role };
    const key = `${credit.lastName}|${credit.firstName}|${role}`.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(credit);
    }
  }
  return result;
}

/**
 * Parses a Bédéthèque album page. Only its main album block (`<section class="bdt-ah">`) is read,
 * not the series' other albums or editions further down the page. Throws a translated message when
 * the page has no album block.
 */
export function parseBedethequeAlbum(html: string, url: string): MetadataCandidate {
  const album = firstBetween(html, /<section class="bdt-ah">/i, /<\/section>/i);
  if (!album) {
    const fromSeries = parseSeriesPageAlbum(html, url);
    if (fromSeries) {
      return fromSeries;
    }
    throw new Error(t('errors:metadata.notAlbumPage', { source: SOURCE }));
  }

  const series = textOf(firstBetween(album, /<h1>/i, /<\/h1>/i) ?? '') || null;
  // "6<span class="bdt-numa"></span>. Sibylline et les cravates noires": the number, then the title. An
  // album with two numberings has the former one in the span ("17<span class="bdt-numa">2</span>. …"):
  // the volume is the current number, never the two glued together. A one-shot has no number.
  const rawSubtitle = firstBetween(album, /<h2 class="bdt-ah-sub">/i, /<\/h2>/i) ?? '';
  const numbering = splitNumbering(rawSubtitle);
  const subtitle = numbering.rest === null ? textOf(rawSubtitle) : textOf(`${numbering.current}${numbering.rest}`);
  const numbered = /^([^\s.]+)\s*\.\s*(.*)$/.exec(subtitle);
  const volume = numbered ? numbered[1] : null;
  // A one-shot has no subtitle: its title is the series' name.
  const title = (numbered ? numbered[2] : subtitle) || metaItemprop(album, 'alternativeheadline') || series;

  return {
    source: 'bedetheque',
    sourceId: /-(\d+)\.html$/i.exec(new URL(url).pathname)?.[1] ?? url,
    sourceUrl: url,
    coverUrl: /<img\s+itemprop="image"\s+src="([^"]+)"/i.exec(album)?.[1] ?? null,
    title: title || null,
    series,
    volume,
    releaseDate: releaseDate(album),
    language: metaItemprop(album, 'inLanguage'),
    credits: credits(album),
  };
}

/**
 * The album of a one-shot read from its series page. The site shows a one-shot's album page as the
 * series page (its canonical address), where the album is the `bdt-edition--detail` article: name,
 * cover and a `<dt>`/`<dd>` sheet (credits by role label, legal deposit). Null when the page has no
 * such article. The language isn't spelled as a code there, so it is left out.
 */
function parseSeriesPageAlbum(html: string, url: string): MetadataCandidate | null {
  const article = firstSequence(html, [ARTICLE_OPEN, /<\/article>/i], isEditionDetail)?.gaps[0];
  if (!article) {
    return null;
  }
  const sheet = new Map<string, string[]>();
  for (const { gaps } of scanSequences(article, [/<dt>/i, /<\/dt>\s*<dd\b[^<>]*>/i, /<\/dd>/i])) {
    const label = textOf(gaps[0]).toLowerCase();
    sheet.set(label, [...(sheet.get(label) ?? []), gaps[1]]);
  }
  const result: CreditInput[] = [];
  const seen = new Set<string>();
  for (const [label, role] of Object.entries(ROLES)) {
    for (const value of sheet.get(label) ?? []) {
      for (const { gaps } of scanSequences(value, [LINK_OPEN, /<\/a>/i])) {
        const name = textOf(gaps[0]);
        const key = `${name}|${role}`.toLowerCase();
        if (name && !name.startsWith('<') && !seen.has(key)) {
          seen.add(key);
          result.push({ ...splitPersonName(name), role });
        }
      }
    }
  }
  const deposit = textOf(sheet.get('dépôt légal')?.[0] ?? '');
  const monthYear = /^(\d{2})\/(\d{4})/.exec(deposit);
  const title = textOf(firstBetween(article, /<span itemprop="name">/i, /<\/span>\s*<\/a>/i) ?? '');
  return {
    source: 'bedetheque',
    sourceId: /-(\d+)\.html$/i.exec(new URL(url).pathname)?.[1] ?? url,
    sourceUrl: url,
    coverUrl: /<img\s+itemprop="image"\s+src="([^"]+)"/i.exec(article)?.[1] ?? null,
    title: title || null,
    series:
      textOf(firstSequence(html, [/<section class="bdt-ah bdt-ah--serie">/i, /<h1>/i, LINK_TAG, /<\/a>/i])?.gaps[2] ?? '') ||
      null,
    volume: null,
    releaseDate: monthYear ? `${monthYear[2]}-${monthYear[1]}` : /^\d{4}$/.test(deposit) ? deposit : null,
    language: null,
    credits: result,
  };
}

/**
 * Downloads and parses a Bédéthèque album page (remembered for a while, and spaced from the other
 * requests to the site). Throws a translated message on failure.
 */
export async function fetchBedethequeAlbum(url: string, http: HttpOptions): Promise<MetadataCandidate> {
  if (!isBedethequeAlbumUrl(url)) {
    throw new Error(t('errors:metadata.notAlbumUrl', { source: SOURCE }));
  }
  const normalized = new URL(url.trim());
  normalized.protocol = 'https:';
  normalized.hash = '';
  const page = normalized.toString();
  return albumPages.get(page, async () => parseBedethequeAlbum(await getHtml(page, paced(http), SOURCE), page));
}

/** The site's search box: the series (ids `S123`) and authors (`A123`) whose name contains the term. */
const SERIES_SEARCH_URL = 'https://www.bdgest.com/ajax/tout';
/** Shorter terms are refused by the search box itself. */
const MIN_SEARCH_LENGTH = 3;
/** The page that redirects to a series' page from its id, as the site's own search box does. */
const SERIES_PAGE_URL = 'https://www.bedetheque.com/serie/index/s/';
/** At most this many albums of a series are offered when none could be told to be the right one. */
const MAX_SERIES_CANDIDATES = 30;
/** How long what the site answered is remembered, so asking again (another volume, the same search) costs no request. */
const CACHE_TTL_MS = 10 * 60 * 1000;
/** The pages and answers kept per kind. */
const CACHE_SIZE = 30;
/** Least time between two requests to the site, whoever asks: a burst of searches is spread out over time. */
const MIN_REQUEST_INTERVAL_MS = 1000;

/** A series found by the search box. */
export interface BedethequeSeries {
  /** The numeric part of the site's `S<id>`. */
  id: string;
  /** The name shown, with the language in parentheses for a translation: `Blacksad (en allemand)`. */
  label: string;
}

/** What a line of a series' album list is: a numbered album, a special issue or an omnibus. */
export type SeriesAlbumKind = 'album' | 'hs' | 'int';

/** One line of a series' album list. */
export interface SeriesAlbum {
  url: string;
  /** The current number as the site writes it: `1`, `HS`, `HS2`, `INT01`; empty for a one-shot. */
  number: string;
  /**
   * The number the album had in a former numbering (`2` for the album now numbered 17), a
   * number shown in a superscript next to the current one; empty when it has none, as every special or
   * omnibus. A superscript with letters only is a suffix of the number (`18TL`, `12a`), not a former one.
   */
  formerNumber: string;
  title: string;
  /** `YYYY-MM`, or `YYYY`; null when the list shows none. */
  releaseDate: string | null;
  kind: SeriesAlbumKind;
}

/** Lower case, no accents, letters and digits only: how series names are compared. */
function normalizeName(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** The series in the search box's answer (an array of `{ id, label, category }`, labels HTML-escaped); anything else is ignored. */
export function parseSeriesSearch(body: unknown): BedethequeSeries[] {
  if (!Array.isArray(body)) {
    return [];
  }
  const series: BedethequeSeries[] = [];
  for (const item of body) {
    const { id, label } = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
    const match = typeof id === 'string' ? /^S(\d+)$/.exec(id) : null;
    // The search box HTML-escapes its labels (`X-Men (L&#039;intégrale)`).
    const name = typeof label === 'string' ? decodeEntities(label).trim() : '';
    if (match && name) {
      series.push({ id: match[1], label: name });
    }
  }
  return series;
}

/**
 * The parenthesis a name ends with (spaces may follow it): the index of its first `(` (the first one
 * after the previous `)`), of its last `(` and of its `)`; null when the name doesn't end with `)`
 * or no `(` opens it. Found with plain searches: the names come from the site, and a pattern such as
 * `\([^)]*\)\s*$` is quadratic on a name full of `(` or of spaces.
 */
function finalParenthesis(label: string): { first: number; last: number; close: number } | null {
  const close = label.trimEnd().length - 1;
  if (close < 1 || label[close] !== ')') {
    return null;
  }
  const previous = label.lastIndexOf(')', close - 1);
  const last = label.lastIndexOf('(', close);
  if (last <= previous) {
    return null;
  }
  return { first: label.indexOf('(', previous + 1), last, close };
}

/** The leading articles the site moves to the end of a name in parentheses: `Cahiers d'Esther (Les)`. */
const TRAILING_ARTICLE = /^\s*(le|la|les|l'|l’|un|une|des|the|el|los|las|il|lo|gli|der|die|das)\s*$/i;

/**
 * A series name with such a trailing article put back in front: `Les Cahiers d'Esther`. Only for a
 * name on a single line (`.` matches no line break).
 */
function withLeadingArticle(label: string): string {
  const parenthesis = finalParenthesis(label);
  const article = parenthesis && TRAILING_ARTICLE.exec(label.slice(parenthesis.last + 1, parenthesis.close))?.[1];
  const name = parenthesis ? label.slice(0, parenthesis.last).trimEnd() : '';
  if (!article || !/^.*$/.test(name)) {
    return label;
  }
  return /['’]$/.test(article) ? `${article}${name}` : `${article} ${name}`;
}

/** Whether a name ends with a parenthesis naming a translation: `Blacksad (en allemand)`. */
function isTranslationName(label: string): boolean {
  const parenthesis = finalParenthesis(label);
  return parenthesis !== null && /\(\s*en\s/i.test(label.slice(parenthesis.first, parenthesis.close));
}

/** A name without the parenthesis it ends with: `Tutti Frutti (Stakhano)` → `Tutti Frutti `. */
function withoutFinalParenthesis(label: string): string {
  const parenthesis = finalParenthesis(label);
  return parenthesis ? label.slice(0, parenthesis.first) : label;
}

/** A normalized name without its spaces, to compare names whose initials are spaced differently. */
function compact(name: string): string {
  return name.replace(/ /g, '');
}

/** The series whose name contains the text, best match first, with the rank (0 is the best) of each match. */
function rankSeries(candidates: BedethequeSeries[], text: string): { series: BedethequeSeries; rank: number }[] {
  // The text may be written like the site does, with the article last (`Âge d'ombre (L')`, as a library title often is).
  const wanted = normalizeName(withLeadingArticle(text.trim()));
  if (!wanted) {
    return [];
  }
  const compactWanted = compact(wanted);
  const isTranslation = (series: BedethequeSeries) => isTranslationName(series.label);
  const rank = (series: BedethequeSeries): number => {
    const label = withLeadingArticle(series.label);
    const name = normalizeName(label);
    const bare = normalizeName(withoutFinalParenthesis(label));
    // Initials may or may not be spaced out: `A.D Grand-Rivière` and `AD Grand-Rivière` are one name.
    if (name === wanted || compact(name) === compactWanted) return 0;
    if (!isTranslation(series) && (bare === wanted || compact(bare) === compactWanted)) return 1;
    if (!isTranslation(series) && name.startsWith(wanted)) return 2;
    if (!isTranslation(series) && name.includes(wanted)) return 3;
    if (bare === wanted) return 4;
    return name.includes(wanted) ? 5 : Infinity;
  };
  return candidates
    .map((series, index) => ({ series, index, rank: rank(series) }))
    .filter((entry) => entry.rank !== Infinity)
    .sort((a, b) => a.rank - b.rank || a.series.label.length - b.series.label.length || a.index - b.index)
    .map(({ series, rank: value }) => ({ series, rank: value }));
}

/**
 * The series that is the one asked for: the name equal to the text (accents and case ignored), else
 * the shortest name starting with it, else the shortest containing it. A translation of a series
 * (`Blacksad (en allemand)`) only wins when nothing else matches; null when no name contains the text.
 */
export function pickSeries(candidates: BedethequeSeries[], text: string): BedethequeSeries | null {
  return rankSeries(candidates, text)[0]?.series ?? null;
}

/** At most this many homonymous series are searched. */
const MAX_HOMONYMS = 3;

/**
 * The series to look in: {@link pickSeries}'s choice, plus the other series that are just as good a match.
 * Homonyms differ only by the qualifier the site adds in parentheses (`Tutti Frutti (Stakhano)`,
 * `Tutti Frutti (Trantkat)`), so when the best match is the exact name (with or without such a qualifier)
 * every series of that rank is returned, up to `MAX_HOMONYMS` (3); a looser match (a name that merely
 * starts with or contains the text) gives its single best series, not a crowd.
 */
export function pickSeriesAll(candidates: BedethequeSeries[], text: string): BedethequeSeries[] {
  const ranked = rankSeries(candidates, text);
  if (ranked.length === 0) {
    return [];
  }
  const best = ranked[0].rank;
  if (best > 1) {
    return [ranked[0].series];
  }
  return ranked.filter((entry) => entry.rank === best).slice(0, MAX_HOMONYMS).map((entry) => entry.series);
}

/** `MM/YYYY` (or `YYYY`) as the list shows the legal deposit, to `YYYY-MM` (or `YYYY`). */
function listDate(text: string): string | null {
  const monthYear = /^(\d{2})\/(\d{4})$/.exec(text);
  if (monthYear) {
    return `${monthYear[2]}-${monthYear[1]}`;
  }
  return /^\d{4}$/.test(text) ? text : null;
}

/**
 * The albums of a series page, from the box that lists all of them (14 for Blacksad, specials and
 * omnibuses included, with no paging). The preview of the first covers and the paged detail further
 * down the page are not read. The `<li>` class says what a line is: none for an album, `is-hs` for a
 * special issue, `is-int` for an omnibus; the group headings are skipped.
 */
export function parseSeriesAlbums(html: string): SeriesAlbum[] {
  const list = firstBetween(html, /<ul class="bdt-box-albums-liste">/i, /<\/ul>/i);
  if (!list) {
    return parseCoverAlbums(html);
  }
  const albums: SeriesAlbum[] = [];
  for (const { matches, gaps } of scanSequences(list, [/<li\b([^<>]*)>/i, /<\/li>/i])) {
    const [attributes, content] = [matches[0][1], gaps[0]];
    const classes = /class="([^"]*)"/i.exec(attributes)?.[1].split(/\s+/) ?? [];
    const url = /<a\s+href="([^"]+)"/i.exec(content)?.[1];
    if (classes.includes('bdt-box-albums-grp') || !url || !isBedethequeAlbumUrl(url)) {
      continue;
    }
    const { number, formerNumber } = listNumbers(content);
    albums.push({
      url,
      number,
      formerNumber,
      title: textOf(firstBetween(content, /<span class="bdt-box-albums-titre">/i, /<\/span>/i) ?? ''),
      releaseDate: listDate(textOf(firstBetween(content, /<span class="bdt-box-albums-dl">/i, /<\/span>/i) ?? '')),
      kind: classes.includes('is-hs') ? 'hs' : classes.includes('is-int') ? 'int' : 'album',
    });
  }
  return albums;
}

/** The span that holds a list line's number. */
const LIST_NUMBER_OPEN = /<span class="bdt-box-albums-num"([^<>]*)>/i;

/**
 * The current and former numbers of a line of the album list: the content of its `bdt-box-albums-num`
 * span, read by {@link splitNumbering}; the span's `title` attribute (both numbers glued together) only
 * stands in when the span has no text of its own.
 */
function listNumbers(content: string): { number: string; formerNumber: string } {
  const opening = LIST_NUMBER_OPEN.exec(content);
  if (!opening) {
    return { number: '', formerNumber: '' };
  }
  const { current, former } = splitNumbering(content.slice(opening.index + opening[0].length));
  if (current) {
    return { number: current, formerNumber: former };
  }
  const title = /title="([^"]*)"/i.exec(opening[1])?.[1] ?? '';
  return { number: decodeEntities(title).trim(), formerNumber: '' };
}

/**
 * The albums of a series page that has no album list: a one-shot's page is a presentation, where
 * the album only shows as its cover in the `bdt-sh-tomes` block (a link to the album page, titled
 * with its name). Such an album has no number and no date (the album page gives it).
 */
function parseCoverAlbums(html: string): SeriesAlbum[] {
  const block = firstBetween(html, /<div class="bdt-sh-tomes\b[^"]*">/i, /<\/div>/i) ?? '';
  const albums: SeriesAlbum[] = [];
  // Some one-shots' pages have no such block, only the "Détail des albums" article, whose heading links the album.
  for (const { gaps } of scanSequences(html, [ARTICLE_OPEN, /<h3>/i, /<\/h3>/i], isEditionDetail)) {
    const heading = gaps[1];
    const link = firstSequence(heading, [LINK_TAG], (opening) => /\bitemprop="url"/i.test(opening[1]))?.matches[0][0];
    const url = link ? /href="([^"]+)"/i.exec(link)?.[1] : undefined;
    if (url && isBedethequeAlbumUrl(url) && !albums.some((album) => album.url === url)) {
      albums.push({
        url,
        number: '',
        formerNumber: '',
        title: textOf(firstBetween(heading, /<span itemprop="name">/i, /<\/span>\s*<\/a>/i) ?? ''),
        releaseDate: null,
        kind: 'album',
      });
    }
  }
  for (const link of block.matchAll(/<a\b([^<>]*)>/gi)) {
    const url = /href="([^"]+)"/i.exec(link[1])?.[1];
    if (url && isBedethequeAlbumUrl(url) && !albums.some((album) => album.url === url)) {
      albums.push({
        url,
        number: '',
        formerNumber: '',
        title: textOf(/title="([^"]*)"/i.exec(link[1])?.[1] ?? ''),
        releaseDate: null,
        kind: 'album',
      });
    }
  }
  return albums;
}

/** A volume number as compared: upper case, leading zeros of a plain number dropped (`01` is `1`). */
function normalizeNumber(text: string): string {
  return text.trim().toUpperCase().replace(/^0+(?=\d)/, '');
}

/**
 * The album of `volume` in a series: the line whose current number is that volume (`3`, `HS1`, `INT01`;
 * the former number of an album with two numberings is not looked at, see {@link formerNumberMatches}),
 * numbered albums first. Without a volume, the series' only numbered album (a one-shot), or its
 * only album when it has no other kind. Null when none can be told to be the right one.
 */
export function pickAlbum(albums: SeriesAlbum[], volume: string | null): SeriesAlbum | null {
  const wanted = normalizeNumber(volume ?? '');
  if (wanted) {
    const matches = albums.filter((album) => normalizeNumber(album.number) === wanted);
    const match = matches.find((album) => album.kind === 'album') ?? matches[0];
    if (match) {
      return match;
    }
    // A one-shot has no number: its file may still call it volume 1.
    const numbered = albums.filter((album) => album.kind === 'album');
    return wanted === '1' && numbered.length === 1 && !numbered[0].number ? numbered[0] : null;
  }
  const numbered = albums.filter((album) => album.kind === 'album');
  if (numbered.length === 1) {
    return numbered[0];
  }
  return numbered.length === 0 && albums.length === 1 ? albums[0] : null;
}

/**
 * The albums whose former number is `volume` (an album now numbered 17 that was 2 in an earlier
 * numbering), in the list's order, leaving out `except` (the album already picked by its current
 * number). Empty without a volume. Same comparison as {@link pickAlbum}: case and leading zeros ignored.
 */
export function formerNumberMatches(albums: SeriesAlbum[], volume: string | null, except: SeriesAlbum | null = null): SeriesAlbum[] {
  const wanted = normalizeNumber(volume ?? '');
  if (!wanted) {
    return [];
  }
  return albums.filter((album) => album !== except && normalizeNumber(album.formerNumber) === wanted);
}

/**
 * An album of the list as a candidate: what the list shows (its current number as the volume), the
 * credits left for the album page. The
 * list shows no cover, but the site names each album's cover file after the album's id, so it is
 * deduced from the link (no extra request).
 */
function listCandidate(album: SeriesAlbum, series: string): MetadataCandidate {
  const id = /-(\d+)\.html$/i.exec(new URL(album.url).pathname)?.[1];
  return {
    source: 'bedetheque',
    sourceId: id ?? album.url,
    sourceUrl: album.url,
    coverUrl: id ? `https://www.bedetheque.com/media/Couvertures/Couv_${id}.jpg` : null,
    title: album.title || null,
    series,
    volume: album.number || null,
    releaseDate: album.releaseDate,
    language: null,
    credits: [],
  };
}

/** The markers of a series page that the parsers look for, to say what a page without albums looks like. */
const PAGE_MARKERS = ['bdt-box-albums-liste', 'bdt-sh-tomes', 'bdt-edition--detail', 'bdt-ah', 'bdt-ah--serie', 'class="bdt-', 'captcha', 'cloudflare'];

/**
 * Whether a link's address looks like an album page's: `BD-`, then anything, then `-<digits>.html` at
 * the end (what `/BD-[^"]*-\d+\.html$/i` says, without its quadratic backtracking over many `BD-`).
 */
function isAlbumLike(href: string): boolean {
  const end = /-\d+\.html$/i.exec(href);
  const start = /BD-/i.exec(href);
  return end !== null && start !== null && start.index + 3 <= end.index;
}

/** A one-line description of a page for the log: its size, title, and which known markers it holds. */
function describePage(html: string): string {
  const title = textOf(firstBetween(html, /<title>/i, /<\/title>/i) ?? '').slice(0, 120);
  const found = PAGE_MARKERS.filter((marker) => html.toLowerCase().includes(marker));
  const albumLinks = [...html.matchAll(/href="([^"]*)"/gi)].filter((link) => isAlbumLike(link[1])).length;
  return `${html.length} characters, title "${title}", markers [${found.join(', ')}], ${albumLinks} album-like links`;
}

/** Spaces every request this module sends to the site. */
let pacer: RequestPacer = createRequestPacer(MIN_REQUEST_INTERVAL_MS);

/** The same `http`, each request waiting for its slot first (and giving up its wait when the lookup is stopped). */
function paced(http: HttpOptions): HttpOptions {
  return {
    ...http,
    fetch: async (input, init) => {
      await pacer.wait(init?.signal ?? http.signal);
      const started = Date.now();
      try {
        const response = await http.fetch(input, init);
        const landed = response.url && response.url !== String(input) ? ` -> ${response.url}` : '';
        lookupLog('bedetheque', `GET ${String(input)}${landed}: ${response.status} (${Date.now() - started} ms)`);
        return response;
      } catch (error) {
        lookupLog('bedetheque', `GET ${String(input)} failed after ${Date.now() - started} ms: ${String(error)}`);
        throw error;
      }
    },
  };
}

/** What the site answered, by what was asked: the search box's series, the series pages' albums, the album pages. */
const seriesSearches = createPromiseCache<BedethequeSeries[]>(CACHE_TTL_MS, CACHE_SIZE);
const seriesAlbums = createPromiseCache<SeriesAlbum[]>(CACHE_TTL_MS, CACHE_SIZE);
const albumPages = createPromiseCache<MetadataCandidate>(CACHE_TTL_MS, CACHE_SIZE);

/** Forgets what was remembered, and lets the next request through at once (the tests start from nothing). */
export function resetBedethequeState(minIntervalMs = MIN_REQUEST_INTERVAL_MS): void {
  seriesSearches.clear();
  seriesAlbums.clear();
  albumPages.clear();
  pacer = createRequestPacer(minIntervalMs);
}

/** The text without accents and with straight apostrophes (`À Bord De L’Étoile` → `A Bord De L'Etoile`), as the site stores names. */
function foldText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’‘`´]/g, "'");
}

/**
 * The terms to ask the search box, best first: the typed text, its folded form, that without dots
 * (`A.D Grand-Rivière` is `AD Grand-Rivière` on the site), its longest whitespace-separated token
 * (`Grand-Riviere`, hyphens kept: the box matches them literally) and finally its longest plain word.
 */
function searchTerms(text: string): string[] {
  const folded = foldText(text);
  const undotted = folded.replace(/\./g, '').replace(/\s+/g, ' ').trim();
  // The box answers an unreadable page to a term holding a parenthesis (`Ajax (5e Série)`, the site's own qualifier):
  // such a term is never sent, its name without the qualifier and without the parentheses are tried instead.
  const bare = text.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  const spaced = text.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
  const longestOf = (words: string[]) => words.reduce((best, word) => (word.length > best.length ? word : best), '');
  const token = longestOf(undotted.replace(/[()]/g, ' ').split(/\s+/));
  const word = longestOf(normalizeName(text).split(' '));
  const terms = [text, folded, undotted, bare, spaced, token, word].filter(
    (term) => term.length >= MIN_SEARCH_LENGTH && !/[()]/.test(term),
  );
  // Another spelling of the same text isn't worth a request, nor is a case-only difference.
  return terms.filter((term, index) => terms.findIndex((other) => other.toLowerCase() === term.toLowerCase()) === index);
}

/**
 * Asks the search box for the series named like `text`. The box answers nothing at all (an empty
 * body) when the term matches no name, and it matches the names as the site stores them, with plain
 * letters and straight apostrophes: `À Bord De L’Étoile Matutine` finds nothing there while
 * `A Bord De L'Etoile Matutine` finds `A bord de l'Etoile Matutine`. So the typed text goes first,
 * then, while no series matches it, its folded form, then its longest word (the series are matched
 * against the whole text afterwards). An empty or unreadable answer counts as no series; only a
 * failure to reach the site is thrown, when no term got an answer.
 */
async function searchBox(text: string, http: HttpOptions): Promise<BedethequeSeries[]> {
  let found: BedethequeSeries[] = [];
  let failure: unknown = null;
  let answered = false;
  for (const term of searchTerms(text)) {
    try {
      found = parseSeriesSearch(await getJson(`${SERIES_SEARCH_URL}?term=${encodeURIComponent(term)}`, paced(http), SOURCE));
      answered = true;
    } catch (error) {
      if (http.signal?.aborted) {
        throw error;
      }
      lookupLog('bedetheque', `search box failed for "${term}": ${String(error)}`);
      // An empty body is how the box says "nothing found"; anything else is a failure to reach it.
      if (error instanceof Error && error.cause instanceof SyntaxError) {
        answered = true;
      } else {
        failure = error;
      }
      found = [];
      continue;
    }
    if (pickSeriesAll(found, text).length > 0) {
      return found;
    }
    lookupLog('bedetheque', `search box: no matching series for "${term}" (${found.length} series returned)`);
  }
  if (failure && !answered) {
    throw failure;
  }
  return found;
}

/**
 * Finds a book by series name and volume, in three sequential requests at most: the search box's
 * JSON for the series, the series page for its album list, then the album's page for its credits.
 * The requests are spaced out and what the site answered is remembered for a while (see
 * {@link resetBedethequeState}), so repeated searches stay light on it.
 * The volume is compared with each album's current number, then with its former number (an album
 * can have two numberings: `17` now and `2` before). Returns the album of that current number when it
 * is found (or the series has a single album), read in full, followed by the albums that had the
 * volume as their former number as candidates with no credits (the album page is read when one is
 * picked); when only former numbers match, only those; otherwise the series' albums as candidates.
 * Nothing is returned when no series matches, or the text is too short for the site's search box.
 */
export async function searchBedetheque(query: MetadataQuery, http: HttpOptions): Promise<MetadataCandidate[]> {
  const text = query.text.trim();
  lookupLog('bedetheque', `search "${text}" (volume: ${query.volume ?? 'none'})`);
  if (text.length < MIN_SEARCH_LENGTH) {
    lookupLog('bedetheque', `text shorter than ${MIN_SEARCH_LENGTH} characters, nothing searched`);
    return [];
  }
  const found = await seriesSearches.get(normalizeName(text), () => searchBox(text, http));
  const matched = pickSeriesAll(found, text);
  lookupLog(
    'bedetheque',
    `search box: ${found.length} series [${found.slice(0, 10).map((entry) => `S${entry.id} "${entry.label}"`).join(', ')}]; ` +
      (matched.length > 0 ? `picked ${matched.map((entry) => `S${entry.id} "${entry.label}"`).join(', ')}` : 'none picked'),
  );
  const lists: { series: BedethequeSeries; albums: SeriesAlbum[]; album: SeriesAlbum | null; former: SeriesAlbum[] }[] = [];
  for (const series of matched) {
    const albums = await seriesAlbums.get(series.id, async () => {
      const html = await getHtml(`${SERIES_PAGE_URL}${series.id}`, paced(http), SOURCE);
      const albums = parseSeriesAlbums(html);
      if (albums.length === 0) {
        lookupLog('bedetheque', `series page read but no album found: ${describePage(html)}`);
      }
      return albums;
    });
    // The album numbered so now, read in full; then the ones that were numbered so before, from the list alone.
    const album = pickAlbum(albums, query.volume);
    const former = formerNumberMatches(albums, query.volume, album);
    lookupLog(
      'bedetheque',
      `series S${series.id}: ${albums.length} albums; ` +
        (album ? `picked "${album.number}" ${album.url}` : 'none picked') +
        (former.length > 0 ? `; ${former.length} with former number "${query.volume}" (${former.map((entry) => entry.url).join(', ')})` : ''),
    );
    lists.push({ series, albums, album, former });
  }
  // The albums of the right volume, one per homonymous series (read in full), then the albums that had
  // that number before, else every series' albums to choose from.
  const matches = lists.filter((entry) => entry.album || entry.former.length > 0);
  if (matches.length > 0) {
    const candidates: MetadataCandidate[] = [];
    for (const entry of matches) {
      if (entry.album) {
        candidates.push(await fetchBedethequeAlbum(entry.album.url, http));
      }
    }
    for (const entry of matches) {
      candidates.push(...entry.former.map((album) => listCandidate(album, entry.series.label)));
    }
    return candidates.slice(0, MAX_SERIES_CANDIDATES);
  }
  return lists
    .flatMap((entry) => entry.albums.map((album) => listCandidate(album, entry.series.label)))
    .slice(0, MAX_SERIES_CANDIDATES);
}
