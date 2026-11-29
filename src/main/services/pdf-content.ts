/**
 * A small interpreter of PDF content streams, only as far as needed to tell whether a page is a pure scan:
 * one image and nothing else visible. It tracks the current transformation matrix and the rectangular clip
 * through `q`/`Q`/`cm` and Form XObjects, tells the image painted and where, and stops at the first operator
 * that paints anything else. It reads untrusted input: everything is bounded (bytes, operators, nesting,
 * forms) and a content stream is scanned once, front to back, so the time is linear.
 * @module
 */

/** A transformation matrix `[a b c d e f]`, as the `cm` operator writes it. */
export type Matrix = readonly [number, number, number, number, number, number];

/** An axis-aligned rectangle `[x0, y0, x1, y1]` with `x0 <= x1` and `y0 <= y1`. */
export type Rect = readonly [number, number, number, number];

/** The identity matrix. */
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** Most decoded bytes of content (the page's streams and every form invoked) read for one page: 16 MiB. */
export const MAX_PAGE_CONTENT_BYTES = 16 * 1024 * 1024;
/** Most operators run for one page. */
export const MAX_PAGE_OPERATORS = 1_000_000;
/** Deepest nesting of Form XObjects. */
export const MAX_FORM_DEPTH = 4;
/** Most Form XObject invocations for one page. */
export const MAX_PAGE_FORMS = 100;
/** Deepest nesting of `q`. */
export const MAX_STATE_DEPTH = 64;

/** Why a page isn't a pure scan, as far as its content goes. */
export type ContentIssue =
  /** Text shown in a visible render mode. */
  | 'text'
  /** A path painted (filled or stroked). */
  | 'vector'
  /** A shading painted. */
  | 'shading'
  /** An inline image. */
  | 'inlineImage'
  /** A form or image the page can't be read through (not an image or form, no content, hidden by an optional content group, cyclic). */
  | 'unreadableXObject'
  /** A graphics state parameter that changes how the page shows (transparency, soft mask, blend mode). */
  | 'graphicsState'
  /** A clip that is not a plain rectangle, which could hide part of the image. */
  | 'clip'
  /** Marked content of an optional content group (`/OC … BDC`), which a viewer may hide: not followed. */
  | 'optionalContent'
  /** More content, operators, forms or nesting than the limits allow. */
  | 'limits';

/** A form XObject, as the interpreter needs it. */
export interface FormInfo {
  /** Identifies the form (its object number), to spot a form that invokes itself. */
  id: string;
  /** The form's `/Matrix`. */
  matrix: Matrix;
  /** The form's `/BBox`, which clips what it paints. */
  bbox: Rect | null;
  /** True when an optional content group may hide it: not read. */
  hidden: boolean;
  /** The form's decoded content, within `maxBytes`; null when it can't be read (unsupported filter, too large, corrupt). */
  content(maxBytes: number): Uint8Array | null;
  /** The resources the form's content names its XObjects and graphics states in. */
  env: ContentEnv;
}

/** What a name in `Do` stands for. */
export type XObjectInfo = { kind: 'image'; id: string } | { kind: 'form'; form: FormInfo } | { kind: 'other' };

/** The resources a content stream refers to by name. */
export interface ContentEnv {
  /** The XObject named `name`, or null when there is none. */
  xobject(name: string): XObjectInfo | null;
  /** Whether the graphics state `name` (`gs`) leaves the page's look as it is (no transparency, soft mask or blend mode). */
  isPlainGraphicsState(name: string): boolean;
}

/** An image the page paints. */
export interface PlacedImage {
  /** The image's identifier from `ContentEnv.xobject()`. */
  id: string;
  /** The matrix mapping the unit square to the page: where and how the image is drawn. */
  matrix: Matrix;
  /** The rectangular clip in force at that moment, in page coordinates; null when there is none. */
  clip: Rect | null;
}

/** What a page's content paints. */
export interface ContentResult {
  /** The images painted, in order. */
  images: PlacedImage[];
  /** The first thing found that rules the page out; null when nothing else than images (and invisible text) is painted. */
  issue: ContentIssue | null;
  /** Decoded bytes of content read: the page's own and those of the forms run. */
  bytes: number;
}

/** `m` followed by `n`: the matrix that applies `m` first, then `n` (so the new CTM of a `cm` is `multiply(cm, ctm)`). */
export function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

/** The four corners of the unit square under `m`. */
function unitSquare(m: Matrix): Array<[number, number]> {
  const [a, b, c, d, e, f] = m;
  return [
    [e, f],
    [e + a, f + b],
    [e + c, f + d],
    [e + a + c, f + b + d],
  ];
}

/** The bounding box of the unit square under `m`. */
export function unitSquareBounds(m: Matrix): Rect {
  const corners = unitSquare(m);
  const xs = corners.map((p) => p[0]);
  const ys = corners.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** Whether `m` maps axes to axes (no rotation, no skew): the off-diagonal terms are negligible against the scale. */
export function isAxisAligned(m: Matrix): boolean {
  const scale = Math.max(Math.abs(m[0]), Math.abs(m[3]));
  return scale > 0 && Math.abs(m[1]) <= 1e-3 * scale && Math.abs(m[2]) <= 1e-3 * scale;
}

/** `r` under `m`, as the bounding box of its corners. */
function transformRect(r: Rect, m: Matrix): Rect {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of [
    [r[0], r[1]],
    [r[2], r[1]],
    [r[0], r[3]],
    [r[2], r[3]],
  ] as const) {
    xs.push(m[0] * x + m[2] * y + m[4]);
    ys.push(m[1] * x + m[3] * y + m[5]);
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** The overlap of two rectangles (empty, with zero area, when they don't meet). */
export function intersectRects(a: Rect, b: Rect): Rect {
  const x0 = Math.max(a[0], b[0]);
  const y0 = Math.max(a[1], b[1]);
  return [x0, y0, Math.max(x0, Math.min(a[2], b[2])), Math.max(y0, Math.min(a[3], b[3]))];
}

/** Area of a rectangle. */
export function rectArea(r: Rect): number {
  return (r[2] - r[0]) * (r[3] - r[1]);
}

type Token =
  | { type: 'number'; value: number }
  | { type: 'name'; value: string }
  | { type: 'operator'; value: string }
  | { type: 'other' };

const WHITESPACE = new Set([0, 9, 10, 12, 13, 32]);
const DELIMITERS = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]); // ( ) < > [ ] { } / %
/** Longest name or operator kept as text; anything longer is read past without being kept. */
const MAX_TOKEN_LENGTH = 128;
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

/** Reads the tokens of a content stream one at a time. Strings, hex strings, arrays and dictionary marks come out as `other`. */
class Lexer {
  private position = 0;

  constructor(private readonly bytes: Uint8Array) {}

  next(): Token | null {
    const bytes = this.bytes;
    for (;;) {
      while (this.position < bytes.length && WHITESPACE.has(bytes[this.position]!)) this.position++;
      if (this.position >= bytes.length) return null;
      const byte = bytes[this.position]!;
      if (byte === 0x25) {
        // A comment, to the end of the line.
        while (this.position < bytes.length && bytes[this.position] !== 10 && bytes[this.position] !== 13) this.position++;
        continue;
      }
      if (byte === 0x28) return this.skipString();
      if (byte === 0x3c) {
        if (bytes[this.position + 1] === 0x3c) {
          this.position += 2;
          return { type: 'other' };
        }
        while (this.position < bytes.length && bytes[this.position] !== 0x3e) this.position++;
        this.position++;
        return { type: 'other' };
      }
      if (byte === 0x3e) {
        this.position += bytes[this.position + 1] === 0x3e ? 2 : 1;
        return { type: 'other' };
      }
      if (byte === 0x5b || byte === 0x5d || byte === 0x7b || byte === 0x7d || byte === 0x29) {
        this.position++;
        return { type: 'other' };
      }
      if (byte === 0x2f) {
        this.position++;
        return { type: 'name', value: decodeName(this.run()) };
      }
      const word = this.run();
      if (NUMBER.test(word)) return { type: 'number', value: Number(word) };
      return word === '' ? { type: 'other' } : { type: 'operator', value: word };
    }
  }

  /** Skips a literal string, with its nested parentheses and escapes; an unterminated one ends with the stream. */
  private skipString(): Token {
    const bytes = this.bytes;
    let depth = 0;
    while (this.position < bytes.length) {
      const byte = bytes[this.position++]!;
      if (byte === 0x5c) this.position++;
      else if (byte === 0x28) depth++;
      else if (byte === 0x29 && --depth === 0) break;
    }
    return { type: 'other' };
  }

  /** The run of regular characters from here, as text (empty when it is longer than `MAX_TOKEN_LENGTH`). */
  private run(): string {
    const bytes = this.bytes;
    const start = this.position;
    while (this.position < bytes.length && !WHITESPACE.has(bytes[this.position]!) && !DELIMITERS.has(bytes[this.position]!)) {
      this.position++;
    }
    const length = this.position - start;
    return length > MAX_TOKEN_LENGTH ? '' : String.fromCharCode(...bytes.subarray(start, this.position));
  }
}

/** Resolves the `#xx` escapes of a name. */
function decodeName(raw: string): string {
  return raw.includes('#') ? raw.replace(/#([0-9a-fA-F]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16))) : raw;
}

/** The painting state `q` and `Q` save. */
interface GraphicsState {
  ctm: Matrix;
  /** Rectangular clip in page coordinates, or null. */
  clip: Rect | null;
  /** True once a clip that isn't a plain rectangle is in force. */
  complexClip: boolean;
  /** The text rendering mode (`Tr`). */
  textMode: number;
}

/** The path being built: nothing, a single rectangle, or anything else. */
interface PathState {
  rect: Rect | null;
  /** Number of construction operators since the last painting or `n`. */
  count: number;
  complex: boolean;
}

/** What one page's interpretation spends, shared by its streams and forms. */
interface Budget {
  bytes: number;
  operators: number;
  forms: number;
}

/**
 * Interprets the content of a page (its streams already decoded and joined) against its resources and
 * reports the images it paints, or the first thing that rules the page out as a scan. Invisible text (render
 * mode 3) and everything that only sets graphics state are let through; any painted path, shading, inline
 * image, visible text, transparency parameter or non-rectangular clip is an `issue`. Several `Do` of
 * images are all listed: the caller decides what it does with more than one.
 */
export function interpretContent(content: Uint8Array, env: ContentEnv): ContentResult {
  const images: PlacedImage[] = [];
  const budget: Budget = { bytes: content.length, operators: 0, forms: 0 };
  const initial: GraphicsState = { ctm: IDENTITY, clip: null, complexClip: false, textMode: 0 };
  const issue = run(content, env, initial, [], budget, images);
  return { images, issue, bytes: budget.bytes };
}

/**
 * Runs one stream (a page's, or a form's with `formStack` the forms being run) from `start`, returning the
 * first issue found, or null. Its own `q` stack keeps a stray `Q` of a form from popping the caller's state.
 */
function run(
  content: Uint8Array,
  env: ContentEnv,
  start: GraphicsState,
  formStack: string[],
  budget: Budget,
  images: PlacedImage[],
): ContentIssue | null {
  const lexer = new Lexer(content);
  const operands: Token[] = [];
  const saved: GraphicsState[] = [];
  let state = start;
  let path: PathState = { rect: null, count: 0, complex: false };
  let pendingClip: PathState | null = null;

  const numbers = (count: number): number[] | null => {
    const tail = operands.slice(-count);
    return tail.length === count && tail.every((token) => token.type === 'number')
      ? tail.map((token) => (token as { value: number }).value)
      : null;
  };
  const resetPath = () => {
    path = { rect: null, count: 0, complex: false };
  };

  for (let token = lexer.next(); token !== null; token = lexer.next()) {
    if (token.type !== 'operator') {
      operands.push(token);
      if (operands.length > 64) operands.shift();
      continue;
    }
    if (++budget.operators > MAX_PAGE_OPERATORS) return 'limits';
    const operator = token.value;
    switch (operator) {
      case 'q':
        if (saved.length >= MAX_STATE_DEPTH) return 'limits';
        saved.push(state);
        break;
      case 'Q': {
        const previous = saved.pop();
        if (previous) state = previous;
        break;
      }
      case 'cm': {
        const m = numbers(6);
        if (m) state = { ...state, ctm: multiply(m as unknown as Matrix, state.ctm) };
        break;
      }
      case 'Tr': {
        const mode = numbers(1);
        if (mode) state = { ...state, textMode: mode[0]! };
        break;
      }
      case 'gs': {
        const name = operands[operands.length - 1];
        if (name?.type !== 'name' || !env.isPlainGraphicsState(name.value)) return 'graphicsState';
        break;
      }
      // Text: only the invisible render mode (OCR layers) is let through.
      case 'Tj':
      case 'TJ':
      case "'":
      case '"':
        if (state.textMode !== 3) return 'text';
        break;
      // Painting a path.
      case 'S':
      case 's':
      case 'f':
      case 'F':
      case 'f*':
      case 'B':
      case 'B*':
      case 'b':
      case 'b*':
        return 'vector';
      case 'sh':
        return 'shading';
      case 'BI':
        return 'inlineImage';
      case 'BDC':
        // Whether the layer shows depends on the viewer's settings: what it holds can't be taken as painted.
        if (operands.some((operand) => operand.type === 'name' && operand.value === 'OC')) return 'optionalContent';
        break;
      // Building a path.
      case 're': {
        const r = numbers(4);
        if (path.count === 0 && r) {
          const [x, y, w, h] = r as [number, number, number, number];
          path = { rect: [Math.min(x, x + w), Math.min(y, y + h), Math.max(x, x + w), Math.max(y, y + h)], count: 1, complex: false };
        } else {
          path.complex = true;
          path.count++;
        }
        break;
      }
      case 'm':
      case 'l':
      case 'c':
      case 'v':
      case 'y':
      case 'h':
        path.complex = true;
        path.count++;
        break;
      case 'W':
      case 'W*':
        pendingClip = path;
        break;
      case 'n':
        if (pendingClip) {
          if (pendingClip.complex || pendingClip.rect === null || !isAxisAligned(state.ctm)) {
            state = { ...state, complexClip: true };
          } else {
            const rect = transformRect(pendingClip.rect, state.ctm);
            state = { ...state, clip: state.clip ? intersectRects(state.clip, rect) : rect };
          }
          pendingClip = null;
        }
        resetPath();
        break;
      case 'Do': {
        const name = operands[operands.length - 1];
        const target = name?.type === 'name' ? env.xobject(name.value) : null;
        if (!target) break;
        if (target.kind === 'other') return 'unreadableXObject';
        if (target.kind === 'image') {
          if (state.complexClip) return 'clip';
          images.push({ id: target.id, matrix: state.ctm, clip: state.clip });
          break;
        }
        const issue = runForm(target.form, state, formStack, budget, images);
        if (issue) return issue;
        break;
      }
      default:
        // Colours, line and text state, marked content, compatibility sections: nothing painted.
        break;
    }
    operands.length = 0;
  }
  return null;
}

/** Runs a form invoked by `Do`: its matrix and bounding box applied to `outer`, its content in its own resources. */
function runForm(form: FormInfo, outer: GraphicsState, formStack: string[], budget: Budget, images: PlacedImage[]): ContentIssue | null {
  if (form.hidden || formStack.includes(form.id)) return 'unreadableXObject';
  if (formStack.length >= MAX_FORM_DEPTH || ++budget.forms > MAX_PAGE_FORMS) return 'limits';
  const room = MAX_PAGE_CONTENT_BYTES - budget.bytes;
  const content = room > 0 ? form.content(room) : null;
  if (content === null) return room > 0 ? 'unreadableXObject' : 'limits';
  budget.bytes += content.length;

  const ctm = multiply(form.matrix, outer.ctm);
  let state: GraphicsState = { ...outer, ctm };
  if (form.bbox) {
    if (isAxisAligned(ctm)) {
      const box = transformRect(form.bbox, ctm);
      state = { ...state, clip: outer.clip ? intersectRects(outer.clip, box) : box };
    } else {
      state = { ...state, complexClip: true };
    }
  }
  return run(content, form.env, state, [...formStack, form.id], budget, images);
}
