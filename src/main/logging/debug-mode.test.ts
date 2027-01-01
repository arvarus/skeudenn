import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { logDebug, setDebugSink } from './debug-log';
import { createDebugMode, hasDebugFlag, readDebugChoice, type DebugModeOptions } from './debug-mode';
import { createFileLog, LOG_FILE_NAME } from './file-log';

let userData: string;
beforeEach(() => {
  userData = mkdtempSync(path.join(os.tmpdir(), 'skeudenn-debug-'));
});
afterEach(() => {
  setDebugSink(null);
  rmSync(userData, { recursive: true, force: true });
});

const create = (options: Partial<DebugModeOptions> = {}) =>
  createDebugMode({
    userData,
    forced: false,
    homes: [path.join(userData, 'home')],
    platform: process.platform,
    header: () => ['Skeudenn 1.0'],
    now: () => new Date('2026-01-02T03:04:05.000Z'),
    ...options,
  });
const logFile = () => readFileSync(path.join(userData, 'logs', LOG_FILE_NAME), 'utf8');

describe('debug mode', () => {
  it('is off by default and writes nothing', () => {
    const mode = create();
    logDebug('error', 'main', 'boom');
    expect(mode.state()).toEqual({ enabled: false, forced: false });
    expect(existsSync(path.join(userData, 'logs'))).toBe(false);
    expect(readdirSync(userData)).toEqual([]);
  });

  it('writes stamped lines once enabled, without restart, and stops once disabled', () => {
    const mode = create();
    mode.setEnabled(true);
    logDebug('warn', 'decoder', `open ${path.join(userData, 'home', 'a.cbz')}`);
    mode.setEnabled(false);
    logDebug('error', 'main', 'after');
    expect(logFile()).toContain('2026-01-02T03:04:05.000Z INFO [main] Skeudenn 1.0\n');
    expect(logFile()).toContain(`2026-01-02T03:04:05.000Z WARN [decoder] open ~${path.sep}a.cbz\n`);
    expect(logFile()).not.toContain('after');
  });

  it('remembers the choice for the next start', () => {
    create().setEnabled(true);
    setDebugSink(null);
    expect(create().state()).toEqual({ enabled: true, forced: false });
    expect(logFile().match(/debug logging started/g)).toHaveLength(2);
  });

  it('logs for the session with --debug, without changing the saved choice', () => {
    const mode = create({ forced: true });
    logDebug('info', 'main', 'step');
    mode.setEnabled(false);
    logDebug('info', 'main', 'still');
    expect(mode.state()).toEqual({ enabled: false, forced: true });
    expect(logFile()).toContain('step');
    expect(logFile()).toContain('still');
    expect(readDebugChoice(userData)).toBe(false);
  });

  it('can be forced later, as by a second launch', () => {
    const mode = create();
    mode.force();
    logDebug('info', 'main', 'forced');
    expect(logFile()).toContain('forced');
  });

  it('reads an untrusted or malformed file as off', () => {
    const file = path.join(userData, 'debug-mode.json');
    for (const content of ['nonsense', 'null', '{"enabled":"true"}', '[true]', `{"enabled":true,"x":"${'a'.repeat(2000)}"}`]) {
      writeFileSync(file, content);
      expect(readDebugChoice(userData)).toBe(false);
    }
    rmSync(file);
    mkdirSync(file);
    expect(readDebugChoice(userData)).toBe(false);
  });

  it('recognizes only the exact option', () => {
    expect(hasDebugFlag(['skeudenn', '--debug', 'a.cbz'])).toBe(true);
    expect(hasDebugFlag(['skeudenn', '--debugger'])).toBe(false);
  });
});

describe('file log', () => {
  const directory = () => path.join(userData, 'logs');

  it('rotates by size and keeps a bounded number of files, each with its header', () => {
    const log = createFileLog({ directory: directory(), maxBytes: 100, maxFiles: 3, header: () => ['head'] });
    for (let index = 0; index < 50; index++) log.write(`line ${index} ${'x'.repeat(30)}`);
    expect(readdirSync(directory()).sort()).toEqual(['skeudenn.1.log', 'skeudenn.2.log', 'skeudenn.log']);
    for (const name of readdirSync(directory())) {
      expect(statSync(path.join(directory(), name)).size).toBeLessThanOrEqual(100);
      expect(readFileSync(path.join(directory(), name), 'utf8')).toMatch(/^head\n/);
    }
    expect(readFileSync(path.join(directory(), LOG_FILE_NAME), 'utf8')).toContain('line 49');
  });

  it('ignores a failure to write, and tries again later', () => {
    let time = 0;
    writeFileSync(directory(), 'a file where the folder should be');
    const log = createFileLog({ directory: directory(), now: () => time });
    expect(() => log.write('lost')).not.toThrow();
    rmSync(directory());
    log.write('still waiting');
    expect(existsSync(directory())).toBe(false);
    time = 60_000;
    log.write('written');
    expect(readFileSync(path.join(directory(), LOG_FILE_NAME), 'utf8')).toBe('written\n');
  });

  // Creating a file link needs a privilege on Windows.
  it.skipIf(process.platform === 'win32')('does not write through a link planted as the log file', () => {
    const target = path.join(userData, 'target');
    writeFileSync(target, 'untouched');
    mkdirSync(directory());
    symlinkSync(target, path.join(directory(), LOG_FILE_NAME));
    createFileLog({ directory: directory() }).write('line');
    expect(readFileSync(target, 'utf8')).toBe('untouched');
    expect(readFileSync(path.join(directory(), LOG_FILE_NAME), 'utf8')).toBe('line\n');
  });
});
