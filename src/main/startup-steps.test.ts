import { describe, expect, it } from 'vitest';

import { createStepRunner, StartupCancelled } from './startup-steps';

function runner(isCancelled: () => boolean = () => false) {
  const lines: string[] = [];
  const events: string[] = [];
  let time = 0;
  const step = createStepRunner({
    now: () => (time += 5),
    log: (line) => lines.push(line),
    pause: async () => {
      events.push('pause');
    },
    isCancelled,
  });
  return { step, lines, events };
}

describe('createStepRunner', () => {
  it('pauses before each step, returns its value and logs its duration', async () => {
    const { step, lines, events } = runner();

    const value = await step('open', () => {
      events.push('run');
      return 42;
    });

    expect(value).toBe(42);
    expect(events).toEqual(['pause', 'run']);
    expect(lines).toEqual(['[startup] open: 5 ms']);
  });

  it('logs a step that throws, without its message', async () => {
    const { step, lines } = runner();

    await expect(
      step('open', () => {
        throw new Error('/home/someone/books');
      }),
    ).rejects.toThrow('/home/someone/books');
    expect(lines).toEqual(['[startup] open: 5 ms']);
  });

  it('runs nothing once the app is quitting', async () => {
    const { step, events, lines } = runner(() => true);

    await expect(step('open', () => events.push('run'))).rejects.toThrow(StartupCancelled);
    expect(events).toEqual(['pause']);
    expect(lines).toEqual([]);
  });
});
