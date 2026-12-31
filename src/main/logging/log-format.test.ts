import { describe, expect, it } from 'vitest';

import { MAX_LINE_LENGTH, createHomeMasker, redactSecrets, sanitizeMessage, toSingleLine } from './log-format';

describe('createHomeMasker', () => {
  const windows = createHomeMasker(['C:\\Users\\Jean Dupont'], 'win32');

  it.each([
    ['C:\\Users\\Jean Dupont\\BD\\a.cbz', '~\\BD\\a.cbz'],
    ['C:/Users/Jean Dupont/BD/a.cbz', '~/BD/a.cbz'],
    ['c:\\users\\JEAN DUPONT\\a.cbz', '~\\a.cbz'],
    [JSON.stringify({ path: 'C:\\Users\\Jean Dupont\\a.cbz' }), '{"path":"~\\\\a.cbz"}'],
    ['file:///C:/Users/Jean%20Dupont/a.cbz', 'file:///~/a.cbz'],
    ['C%3A%5CUsers%5CJean%20Dupont%5Ca.cbz', '~%5Ca.cbz'],
    ['open C:\\Users\\Jean Dupont', 'open ~'],
  ])('masks %s', (text, expected) => {
    expect(windows(text)).toBe(expected);
  });

  it('leaves other folders and a longer name alone', () => {
    expect(windows('D:\\BD\\a.cbz C:\\Users\\Jean Dupontel\\a.cbz')).toBe('D:\\BD\\a.cbz C:\\Users\\Jean Dupontel\\a.cbz');
  });

  it('is case-sensitive on Linux and masks a home with a leading separator', () => {
    const linux = createHomeMasker(['/home/al'], 'linux');
    expect(linux('/home/al/x /home/AL/x /home/alice/x')).toBe('~/x /home/AL/x /home/alice/x');
  });

  it('ignores a root, an empty or a missing home', () => {
    expect(createHomeMasker(['/', 'C:\\', '', undefined], 'win32')('C:\\a /b')).toBe('C:\\a /b');
  });
});

describe('sanitizeMessage', () => {
  it('hides keys, credentials and data URLs', () => {
    const text = redactSecrets('https://x.test/?api_key=abc123&q=tintin&key=XYZ http://bob:pw@proxy data:image/png;base64,AAAA');
    expect(text).toBe('https://x.test/?api_key=[redacted]&q=tintin&key=[redacted] http://[redacted]@proxy data:[redacted]');
  });

  it('keeps everything on one line, without control characters', () => {
    expect(toSingleLine('a\r\nb\n2026 ERROR [main] forged\u2028c\u001b[31m\u202e')).toBe(
      'a | b | 2026 ERROR [main] forged | c\\u001b[31m\\u202e',
    );
  });

  it('cuts a long message', () => {
    expect(sanitizeMessage('x'.repeat(100_000), (text) => text)).toHaveLength(MAX_LINE_LENGTH + 1);
  });
});
