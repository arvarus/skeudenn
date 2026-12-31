/**
 * Turns a message into one safe log line: secrets and the user's home folder hidden, no way to forge another line.
 * Pure, so it runs under Vitest.
 * @module
 */

/** Longest message kept on a line, in characters; the rest is cut. */
export const MAX_LINE_LENGTH = 4_000;

/** A message longer than this is cut before anything is matched against it, so the work stays bounded. */
const MAX_INPUT_LENGTH = 16_000;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A character of a path segment, written as it is or percent-encoded (as in a `file:` URL). */
function characterPattern(character: string): string {
  let encoded: string;
  try {
    encoded = encodeURIComponent(character);
  } catch {
    return escapeRegExp(character); // A lone surrogate.
  }
  if (!encoded.startsWith('%')) encoded = `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`;
  const anyCase = encoded.replace(/[A-F]/gi, (hex) => `[${hex.toLowerCase()}${hex.toUpperCase()}]`);
  return `(?:${escapeRegExp(character)}|${anyCase})`;
}

/** Any separator: `/`, `\`, a JSON-escaped `\\`, or their percent-encoded forms. */
const SEPARATOR = String.raw`(?:\\|/|%5[cC]|%2[fF])+`;

/**
 * Builds the function that replaces each of the `homes` folders by `~` wherever it appears: with either separator,
 * JSON-escaped, percent-encoded, and whatever the letter case on Windows and macOS. A longer name that only
 * begins like the home folder (`/home/alice` for `/home/al`) is left alone.
 */
export function createHomeMasker(homes: readonly (string | undefined)[], platform: string): (text: string) => string {
  const patterns: string[] = [];
  const forms = homes.flatMap((home) => (home ? [home.normalize('NFC'), home.normalize('NFD')] : []));
  for (const home of [...new Set(forms)].sort((a, b) => b.length - a.length)) {
    const segments = home.split(/[\\/]+/).filter((segment) => segment !== '');
    // A root (`/`, `C:\`) is nobody's home: masking it would blank every path.
    if (segments.length === 0 || (segments.length === 1 && /^[a-z]:$/i.test(segments[0]))) continue;
    const body = segments.map((segment) => [...segment].map(characterPattern).join('')).join(SEPARATOR);
    patterns.push(/^[\\/]/.test(home) ? `${SEPARATOR}${body}` : body);
  }
  if (patterns.length === 0) return (text) => text;
  const flags = platform === 'win32' || platform === 'darwin' ? 'giu' : 'gu';
  const regExp = new RegExp(`(?:${patterns.join('|')})(?![\\p{L}\\p{N}_-])`, flags);
  return (text) => text.replace(regExp, '~');
}

/** Query parameters and fields that carry a secret (the Comic Vine and Google Books keys travel in URLs). */
const SECRET_PARAMETER = /((?:api[_-]?key|key|access[_-]?token|token|client[_-]?secret|secret|password)(?:=|%3[dD]|"\s*:\s*"))[^&\s"'<>]+/gi;

/** Credentials in front of a host. */
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^/\s"'@]{1,256}@/gi;

/** Image (or any binary) content that ended up in a message. */
const DATA_URL = /data:[\w.+-]{0,100}\/[\w.+-]{0,100}(?:;[\w.+=-]{0,100}){0,4},[^\s"']*/gi;

/** Hides API keys, tokens, URL credentials and `data:` URLs. */
export function redactSecrets(text: string): string {
  return text
    .replace(DATA_URL, 'data:[redacted]')
    .replace(URL_CREDENTIALS, '$1[redacted]@')
    .replace(SECRET_PARAMETER, '$1[redacted]');
}

/** Line breaks become ` | `; other control characters and the bidirectional overrides are written as `\uXXXX`. */
export function toSingleLine(text: string): string {
  return text
    .replace(/\r\n|[\n\r\u2028\u2029\u0085]/g, ' | ')
    // eslint-disable-next-line no-control-regex -- control characters are what is being escaped
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
}

/** The message as it is written: secrets hidden, home folder masked, on one line, cut to {@link MAX_LINE_LENGTH}. */
export function sanitizeMessage(text: string, maskHome: (text: string) => string): string {
  const safe = toSingleLine(maskHome(redactSecrets(text.slice(0, MAX_INPUT_LENGTH))));
  return safe.length > MAX_LINE_LENGTH ? `${safe.slice(0, MAX_LINE_LENGTH)}…` : safe;
}
