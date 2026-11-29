import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { applyLanguage } from '../../shared/i18n';
import { DecoderClient, type DecoderChannel } from './decoder-client';
import type { DecoderInbound, DecoderOutbound } from './protocol';

// The user-facing messages are checked in French; English is the interface's default.
beforeAll(() => applyLanguage('fr'));

/** A decoder process that answers through `reply` and can be made to die. */
class FakeChannel implements DecoderChannel {
  readonly received: DecoderInbound[] = [];
  killed = false;
  private respond: (response: DecoderOutbound) => void = () => undefined;
  private exit: () => void = () => undefined;

  constructor(private readonly reply: (message: DecoderInbound, send: (r: DecoderOutbound) => void) => void) {}

  post(message: DecoderInbound): void {
    this.received.push(message);
    this.reply(message, (response) => this.respond(response));
  }
  onResponse(listener: (response: DecoderOutbound) => void): void {
    this.respond = listener;
  }
  onExit(listener: () => void): void {
    this.exit = listener;
  }
  kill(): void {
    this.killed = true;
  }
  die(): void {
    this.exit();
  }
}

const echo = (message: DecoderInbound, send: (r: DecoderOutbound) => void): void => {
  if (message.type === 'request') {
    send({ type: 'response', id: message.id, ok: true, result: { path: message.args[0] } });
  }
};

describe('DecoderClient', () => {
  it('starts the process on the first call, initialised with the thumbnails directory and language', async () => {
    const channels: FakeChannel[] = [];
    const client = new DecoderClient(() => {
      channels.push(new FakeChannel(echo));
      return channels[0];
    }, '/cache');
    expect(channels).toHaveLength(0);

    await client.open('/a.cbz');
    await client.open('/b.cbz');

    expect(channels).toHaveLength(1);
    expect(channels[0].received[0]).toEqual({ type: 'init', thumbnailsDirectory: '/cache', language: 'fr', sidecarCovers: true });
    expect(channels[0].received).toHaveLength(3);
  });

  it('pairs each answer with its call, in whatever order they come back', async () => {
    const held: Array<() => void> = [];
    const channel = new FakeChannel((message, send) => {
      if (message.type === 'request') {
        held.push(() => send({ type: 'response', id: message.id, ok: true, result: { path: message.args[0] } }));
      }
    });
    const client = new DecoderClient(() => channel, '/cache');

    const first = client.open('/a.cbz');
    const second = client.open('/b.cbz');
    held[1]();
    held[0]();

    await expect(first).resolves.toEqual({ path: '/a.cbz' });
    await expect(second).resolves.toEqual({ path: '/b.cbz' });
  });

  it("rejects with the process's own message when a call fails", async () => {
    const channel = new FakeChannel((message, send) => {
      if (message.type === 'request') {
        send({ type: 'response', id: message.id, ok: false, message: 'Aucune image' });
      }
    });
    await expect(new DecoderClient(() => channel, '/cache').open('/a.cbz')).rejects.toThrow('Aucune image');
  });

  it('turns a crash into an "unreadable file" error for every pending call, then starts a new process', async () => {
    const channels: FakeChannel[] = [];
    const client = new DecoderClient(() => {
      const channel = new FakeChannel(channels.length === 0 ? () => undefined : echo);
      channels.push(channel);
      return channel;
    }, '/cache');

    const first = client.open('/booby-trapped.pdf');
    const second = client.readPage('id', 0);
    channels[0].die();

    await expect(first).rejects.toThrow('Fichier illisible');
    await expect(second).rejects.toThrow('Fichier illisible');

    await expect(client.open('/fine.cbz')).resolves.toEqual({ path: '/fine.cbz' });
    expect(channels).toHaveLength(2);
    expect(channels[1].received[0]).toMatchObject({ type: 'init' });
  });

  it('ignores the exit of a process it already replaced', async () => {
    const channels: FakeChannel[] = [];
    const client = new DecoderClient(() => {
      channels.push(new FakeChannel(echo));
      return channels[channels.length - 1];
    }, '/cache');
    await client.open('/a.cbz');
    channels[0].die();
    await client.open('/b.cbz');
    channels[0].die();

    await expect(client.open('/c.cbz')).resolves.toEqual({ path: '/c.cbz' });
    expect(channels).toHaveLength(2);
  });

  it('forwards a language change to the running process, and remembers it for the next one', async () => {
    const channels: FakeChannel[] = [];
    const client = new DecoderClient(() => {
      channels.push(new FakeChannel(echo));
      return channels[channels.length - 1];
    }, '/cache');
    await client.open('/a.cbz');

    client.setLanguage('en');
    expect(channels[0].received.at(-1)).toEqual({ type: 'language', language: 'en' });

    channels[0].die();
    await client.open('/b.cbz');
    expect(channels[1].received[0]).toEqual({ type: 'init', thumbnailsDirectory: '/cache', language: 'en', sidecarCovers: true });
  });

  it('kills the process on dispose', async () => {
    const channel = new FakeChannel(echo);
    const client = new DecoderClient(() => channel, '/cache');
    await client.open('/a.cbz');
    client.dispose();
    expect(channel.killed).toBe(true);
  });

  describe('timeout', () => {
    afterEach(() => vi.useRealTimers());

    /** A first process that never answers, then well-behaved ones. */
    function hangingClient() {
      const channels: FakeChannel[] = [];
      const client = new DecoderClient(
        () => {
          channels.push(new FakeChannel(channels.length === 0 ? () => undefined : echo));
          return channels[channels.length - 1];
        },
        '/cache',
        1000,
      );
      return { channels, client };
    }

    it('abandons a call that opens a file when it hangs: kills the process, fails the others, starts afresh', async () => {
      vi.useFakeTimers();
      const { channels, client } = hangingClient();

      const hung = client.open('/trap.pdf');
      const other = client.readPage('id', 0);
      const hungResult = expect(hung).rejects.toThrow('trop de temps');
      const otherResult = expect(other).rejects.toThrow('Fichier illisible');
      await vi.advanceTimersByTimeAsync(1000);
      await hungResult;
      await otherResult;

      expect(channels[0].killed).toBe(true);
      await expect(client.open('/fine.cbz')).resolves.toEqual({ path: '/fine.cbz' });
      expect(channels).toHaveLength(2);
    });

    it('does not time out the calls that are not about opening a file', async () => {
      vi.useFakeTimers();
      const { channels, client } = hangingClient();

      let settled = false;
      void client.readPage('id', 0).then(
        () => (settled = true),
        () => (settled = true),
      );
      await vi.advanceTimersByTimeAsync(10_000);

      expect(settled).toBe(false);
      expect(channels[0].killed).toBe(false);
    });

    it('leaves a call that is answered in time alone', async () => {
      vi.useFakeTimers();
      const channel = new FakeChannel(echo);
      const client = new DecoderClient(() => channel, '/cache', 1000);

      await expect(client.open('/a.cbz')).resolves.toEqual({ path: '/a.cbz' });
      await vi.advanceTimersByTimeAsync(5000);

      expect(channel.killed).toBe(false);
    });
  });

  describe('streamed calls', () => {
    afterEach(() => vi.useRealTimers());

    /** A process that holds the call `analyzePdf` until the test lets it go. */
    function streamingChannel() {
      let request: DecoderInbound | undefined;
      let reply: (r: DecoderOutbound) => void = () => undefined;
      const channel = new FakeChannel((message, send) => {
        reply = send;
        if (message.type === 'request') request = message;
      });
      return {
        channel,
        progress: (processed: number, total: number) =>
          reply({ type: 'progress', id: (request as { id: number }).id, processed, total }),
        answer: (result: unknown) => reply({ type: 'response', id: (request as { id: number }).id, ok: true, result }),
      };
    }

    it('hands the progress of the call to its listener, then resolves with the answer', async () => {
      const { channel, progress, answer } = streamingChannel();
      const client = new DecoderClient(() => channel, '/cache');
      const onProgress = vi.fn();

      const analysis = client.analyzePdf('/a.pdf', { onProgress });
      progress(1, 3);
      progress(2, 3);
      answer({ status: 'convertible', pageCount: 3 });

      await expect(analysis).resolves.toEqual({ status: 'convertible', pageCount: 3 });
      expect(onProgress.mock.calls).toEqual([[1, 3], [2, 3]]);
      expect(channel.received[1]).toMatchObject({ type: 'request', method: 'analyzePdf', args: ['/a.pdf'] });
    });

    it('does not time them out like the calls that open a file', async () => {
      vi.useFakeTimers();
      const { channel, answer } = streamingChannel();
      const client = new DecoderClient(() => channel, '/cache', 1000);

      const analysis = client.convertPdf('/a.pdf', '/a.cbz');
      await vi.advanceTimersByTimeAsync(600_000);
      expect(channel.killed).toBe(false);
      answer({ status: 'ok', pageCount: 1, fileCount: 1 });
      await expect(analysis).resolves.toMatchObject({ status: 'ok' });
    });

    it('asks the process to stop the call when its signal is aborted, and waits for its answer', async () => {
      const { channel, answer } = streamingChannel();
      const client = new DecoderClient(() => channel, '/cache');
      const controller = new AbortController();

      const analysis = client.analyzePdf('/a.pdf', { signal: controller.signal });
      controller.abort();
      const request = channel.received[1] as { id: number };
      expect(channel.received[2]).toEqual({ type: 'cancel', id: request.id });

      answer({ status: 'cancelled' });
      await expect(analysis).resolves.toEqual({ status: 'cancelled' });
      expect(channel.killed).toBe(false);
    });

    it('stops at once when the signal is already aborted', async () => {
      const { channel, answer } = streamingChannel();
      const client = new DecoderClient(() => channel, '/cache');
      const analysis = client.analyzePdf('/a.pdf', { signal: AbortSignal.abort() });
      expect(channel.received[2]).toMatchObject({ type: 'cancel' });
      answer({ status: 'cancelled' });
      await expect(analysis).resolves.toEqual({ status: 'cancelled' });
    });

    it('stops listening for the abort once the call is over', async () => {
      const { channel, answer } = streamingChannel();
      const client = new DecoderClient(() => channel, '/cache');
      const controller = new AbortController();
      const analysis = client.analyzePdf('/a.pdf', { signal: controller.signal });
      answer({ status: 'convertible', pageCount: 1 });
      await analysis;

      controller.abort();
      expect(channel.received.some((message) => message.type === 'cancel')).toBe(false);
    });

    it('abandons the process when a stopped call does not answer', async () => {
      vi.useFakeTimers();
      const { channel } = streamingChannel();
      const client = new DecoderClient(() => channel, '/cache');
      const controller = new AbortController();

      const analysis = client.analyzePdf('/a.pdf', { signal: controller.signal });
      const result = expect(analysis).rejects.toThrow('trop de temps');
      controller.abort();
      await vi.advanceTimersByTimeAsync(20_000);
      await result;
      expect(channel.killed).toBe(true);
    });
  });
});
