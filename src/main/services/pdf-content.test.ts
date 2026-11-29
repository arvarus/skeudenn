import { describe, expect, it } from 'vitest';

import {
  type ContentEnv,
  type FormInfo,
  IDENTITY,
  interpretContent,
  isAxisAligned,
  MAX_PAGE_OPERATORS,
  MAX_STATE_DEPTH,
  multiply,
  unitSquareBounds,
} from './pdf-content';

const bytes = (text: string) => new TextEncoder().encode(text);

type FormSpec = Partial<FormInfo> & { text?: string };

/** Resources with the images `Im0` and `Im1`, the forms given by name, and the graphics state `Plain` (the only harmless one). */
function env(forms: Record<string, FormSpec> = {}): ContentEnv {
  const self: ContentEnv = {
    xobject(name) {
      if (name === 'Im0' || name === 'Im1') return { kind: 'image', id: name };
      if (name === 'Other') return { kind: 'other' };
      const form = forms[name];
      if (!form) return null;
      return {
        kind: 'form',
        form: {
          id: name,
          matrix: IDENTITY,
          bbox: null,
          hidden: false,
          content: (max) => (form.text !== undefined && form.text.length <= max ? bytes(form.text) : null),
          env: self,
          ...form,
        },
      };
    },
    isPlainGraphicsState: (name) => name === 'Plain',
  };
  return self;
}

describe('interpretContent', () => {
  it('finds the image and the matrix it is drawn with', () => {
    const result = interpretContent(bytes('q 600 0 0 900 0 0 cm /Im0 Do Q'), env());
    expect(result.issue).toBeNull();
    expect(result.images).toEqual([{ id: 'Im0', matrix: [600, 0, 0, 900, 0, 0], clip: null }]);
  });

  it('composes matrices through nested q and cm, and undoes them on Q', () => {
    const result = interpretContent(bytes('q 2 0 0 2 10 20 cm q 3 0 0 3 0 0 cm Q /Im0 Do Q /Im1 Do'), env());
    expect(result.images.map((image) => image.matrix)).toEqual([[2, 0, 0, 2, 10, 20], IDENTITY]);
  });

  it('ignores a stray Q, colours, line state, marked content and comments', () => {
    const result = interpretContent(bytes('Q 1 0 0 rg 0.5 G 2 w [3 2] 0 d /Span /MC0 BDC EMC % q Tj\n/Im0 Do'), env());
    expect(result.issue).toBeNull();
    expect(result.images).toHaveLength(1);
  });

  it('lets invisible text through and refuses visible text', () => {
    const invisible = "BT 3 Tr /F1 12 Tf 10 10 Td (hello) Tj [(a) -20 (b)] TJ (c) ' ET /Im0 Do";
    expect(interpretContent(bytes(invisible), env()).issue).toBeNull();
    expect(interpretContent(bytes('BT /F1 12 Tf (hello) Tj ET'), env()).issue).toBe('text');
    expect(interpretContent(bytes('BT 1 Tr (x) Tj ET'), env()).issue).toBe('text');
    expect(interpretContent(bytes('BT 7 Tr (x) Tj ET'), env()).issue).toBe('text');
  });

  it('keeps the render mode with the q/Q that saved it', () => {
    expect(interpretContent(bytes('BT 3 Tr q 0 Tr Q (x) Tj ET'), env()).issue).toBeNull();
    expect(interpretContent(bytes('BT q 3 Tr Q (x) Tj ET'), env()).issue).toBe('text');
  });

  it.each([
    ['0 0 10 10 re f', 'vector'],
    ['0 0 m 10 10 l S', 'vector'],
    ['0 0 10 10 re B*', 'vector'],
    ['/Sh0 sh', 'shading'],
    ['BI /W 1 /H 1 ID x EI', 'inlineImage'],
    ['/Other Do', 'unreadableXObject'],
    ['/Alpha gs', 'graphicsState'],
    ['/OC /MC0 BDC /Im0 Do EMC', 'optionalContent'],
    ['/OC << /Type /OCG >> BDC EMC', 'optionalContent'],
  ])('refuses %s', (content, issue) => {
    expect(interpretContent(bytes(content), env()).issue).toBe(issue);
  });

  it('lets a harmless graphics state through', () => {
    expect(interpretContent(bytes('/Plain gs /Im0 Do'), env()).issue).toBeNull();
  });

  it('reads past strings with parentheses and escapes, hex strings, arrays and dictionaries', () => {
    const tokens = '(a \\) f ( nested ) b) pop <48 65 6c> pop [ (x) <00> 1 ] pop /Span << /A [1 2] /B (z) >> BDC /Im0 Do';
    const result = interpretContent(bytes(`3 Tr ${tokens.replaceAll('pop', 'Tj')}`), env());
    expect(result.issue).toBeNull();
    expect(result.images).toHaveLength(1);
  });

  describe('clipping', () => {
    it('follows a rectangular clip, whatever sits in the matrix', () => {
      const result = interpretContent(bytes('q 2 0 0 2 0 0 cm 5 5 10 10 re W n 100 0 0 100 0 0 cm /Im0 Do Q'), env());
      expect(result.issue).toBeNull();
      expect(result.images[0]!.clip).toEqual([10, 10, 30, 30]);
    });

    it('intersects clips and forgets them with Q', () => {
      const result = interpretContent(bytes('q 0 0 100 100 re W n 50 50 100 100 re W n /Im0 Do Q /Im1 Do'), env());
      expect(result.images.map((image) => image.clip)).toEqual([[50, 50, 100, 100], null]);
    });

    it('refuses a clip that is not a rectangle', () => {
      expect(interpretContent(bytes('0 0 m 10 0 l 5 10 l h W n /Im0 Do'), env()).issue).toBe('clip');
      expect(interpretContent(bytes('0 0 10 10 re 20 20 5 5 re W n /Im0 Do'), env()).issue).toBe('clip');
      expect(interpretContent(bytes('0.7 0.7 -0.7 0.7 0 0 cm 0 0 10 10 re W n /Im0 Do'), env()).issue).toBe('clip');
    });

    it("doesn't mistake a path painted as it clips for a clip", () => {
      expect(interpretContent(bytes('0 0 10 10 re W f /Im0 Do'), env()).issue).toBe('vector');
    });
  });

  describe('forms', () => {
    it('runs a form with its matrix and clips to its bounding box', () => {
      const forms = { Fm0: { text: '/Im0 Do', matrix: [2, 0, 0, 2, 0, 0] as const, bbox: [0, 0, 10, 20] as const } };
      const result = interpretContent(bytes('q 1 0 0 1 5 5 cm /Fm0 Do Q'), env(forms));
      expect(result.issue).toBeNull();
      expect(result.images[0]).toEqual({ id: 'Im0', matrix: [2, 0, 0, 2, 5, 5], clip: [5, 5, 25, 45] });
    });

    it('refuses a form whose bounding box is rotated, hidden, unreadable or cyclic', () => {
      expect(interpretContent(bytes('0 1 -1 0 0 0 cm /Fm0 Do'), env({ Fm0: { text: '/Im0 Do', bbox: [0, 0, 1, 1] } })).issue).toBe('clip');
      expect(interpretContent(bytes('/Fm0 Do'), env({ Fm0: { text: '/Im0 Do', hidden: true } })).issue).toBe('unreadableXObject');
      expect(interpretContent(bytes('/Fm0 Do'), env({ Fm0: {} })).issue).toBe('unreadableXObject');
      expect(interpretContent(bytes('/Fm0 Do'), env({ Fm0: { text: '/Fm1 Do' }, Fm1: { text: '/Fm0 Do' } })).issue).toBe('unreadableXObject');
      expect(interpretContent(bytes('/Fm0 Do'), env({ Fm0: { text: '/Fm0 Do' } })).issue).toBe('unreadableXObject');
    });

    it('limits the nesting and the number of forms', () => {
      const chain = Object.fromEntries([0, 1, 2, 3, 4, 5].map((n) => [`Fm${n}`, { text: `/Fm${n + 1} Do` }]));
      expect(interpretContent(bytes('/Fm0 Do'), env(chain)).issue).toBe('limits');
      expect(interpretContent(bytes('/Fm0 Do '.repeat(101)), env({ Fm0: { text: '' } })).issue).toBe('limits');
    });

    it('does not let a Q in a form pop the state of its caller', () => {
      const result = interpretContent(bytes('q 2 0 0 2 0 0 cm /Fm0 Do /Im0 Do Q'), env({ Fm0: { text: 'Q Q Q' } }));
      expect(result.images[0]!.matrix).toEqual([2, 0, 0, 2, 0, 0]);
    });

    it('counts the bytes of the forms in what it read', () => {
      const result = interpretContent(bytes('/Fm0 Do'), env({ Fm0: { text: 'q Q q Q' } }));
      expect(result.bytes).toBe('/Fm0 Do'.length + 'q Q q Q'.length);
    });
  });

  describe('limits', () => {
    it('stops past the maximum number of operators', () => {
      expect(interpretContent(bytes('q Q '.repeat(MAX_PAGE_OPERATORS / 2 + 1)), env()).issue).toBe('limits');
    });

    it('stops past the maximum nesting of q', () => {
      expect(interpretContent(bytes('q '.repeat(MAX_STATE_DEPTH + 1)), env()).issue).toBe('limits');
      expect(interpretContent(bytes('q '.repeat(MAX_STATE_DEPTH)), env()).issue).toBeNull();
    });

    it('reads garbage, huge tokens and unterminated strings in linear time', () => {
      const started = Date.now();
      const cases = [
        '('.repeat(2_000_000),
        'x'.repeat(5_000_000),
        '/'.repeat(1_000_000),
        '<'.repeat(1_000_000),
        '1 '.repeat(1_000_000) + 'cm',
        '%'.repeat(1_000_000),
        '[ '.repeat(500_000),
      ];
      for (const content of cases) expect(interpretContent(bytes(content), env()).images).toEqual([]);
      expect(Date.now() - started).toBeLessThan(10_000);
    });

    it('survives binary garbage', () => {
      const garbage = new Uint8Array(200_000).map((_, i) => (i * 2654435761) % 251);
      expect(() => interpretContent(garbage, env())).not.toThrow();
    });
  });
});

describe('matrices', () => {
  it('multiplies the way cm does (the new matrix is applied first)', () => {
    expect(multiply([2, 0, 0, 2, 0, 0], [1, 0, 0, 1, 10, 20])).toEqual([2, 0, 0, 2, 10, 20]);
    expect(multiply([1, 0, 0, 1, 10, 20], [2, 0, 0, 2, 0, 0])).toEqual([2, 0, 0, 2, 20, 40]);
  });

  it('bounds the unit square and recognizes axis-aligned matrices', () => {
    expect(unitSquareBounds([4, 0, 0, 3, 1, 2])).toEqual([1, 2, 5, 5]);
    expect(unitSquareBounds([-4, 0, 0, -3, 0, 0])).toEqual([-4, -3, 0, 0]);
    expect(isAxisAligned([4, 0, 0, 3, 1, 2])).toBe(true);
    expect(isAxisAligned([0, 4, -3, 0, 0, 0])).toBe(false);
    expect(isAxisAligned([4, 0.5, 0, 3, 0, 0])).toBe(false);
    expect(isAxisAligned([0, 0, 0, 0, 0, 0])).toBe(false);
  });
});
