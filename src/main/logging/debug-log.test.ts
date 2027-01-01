import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { describeError, logIpcFailure, logIpcResult, setDebugSink } from './debug-log';
import { createRateLimiter } from './rate-limit';

let lines: string[];
beforeEach(() => {
  lines = [];
  setDebugSink((level, source, message) => lines.push(`${level} ${source} ${message}`));
});
afterEach(() => setDebugSink(null));

describe('IPC log', () => {
  it('records the counts of a long run, not its texts', () => {
    logIpcResult('library:add-folders', { status: 'ok', added: 2, cancelled: false, directory: '/secret', token: 't' });
    expect(lines).toEqual(['info main library:add-folders: status=ok added=2 cancelled=false']);
  });

  it('records the counts of a removal of missing books', () => {
    logIpcResult('library:remove-missing-files', { status: 'ok', removed: 2, kept: 1 });
    expect(lines).toEqual(['info main library:remove-missing-files: status=ok removed=2 kept=1']);
  });

  it('records an error result of any channel, and nothing for an ordinary answer', () => {
    logIpcResult('library:list', []);
    logIpcResult('comic:open', { status: 'ok' });
    logIpcResult('comic:open', { status: 'error', message: 'broken' });
    expect(lines).toEqual(['warn main comic:open: status=error message=broken']);
  });

  it('never records the message about a nickname or a reading list', () => {
    logIpcResult('users:create', { status: 'error', message: 'Someone is already called “Bob”.' });
    logIpcFailure('reading-lists:create', new Error('Bob list'));
    expect(lines.join()).not.toContain('Bob');
    expect(lines).toHaveLength(2);
  });

  it('leaves out what a parse error quotes', () => {
    expect(describeError(new SyntaxError('Unexpected token in "my data"'))).not.toContain('my data');
  });
});

describe('rate limiter', () => {
  it('refuses past the limit and tells how many once allowed again', () => {
    let time = 0;
    const limit = createRateLimiter(2, 1000, () => time);
    expect([limit(), limit(), limit(), limit()].map((r) => r.allowed)).toEqual([true, true, false, false]);
    time = 1000;
    expect(limit()).toEqual({ allowed: true, dropped: 2 });
  });
});
