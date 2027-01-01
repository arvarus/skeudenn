import { describe, expect, it, vi } from 'vitest';

import { createBackgroundTasks } from './background-tasks';
import { DatabaseUnavailableError } from './db/connection';

vi.spyOn(console, 'error').mockImplementation(() => undefined);

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('createBackgroundTasks', () => {
  it('never rejects, and runs again once a task the database stopped', async () => {
    const task = vi.fn(() => {
      throw new DatabaseUnavailableError();
    });
    const tasks = createBackgroundTasks();

    await tasks.run('backup', task);
    // The timer fires again while still unreachable: kept once.
    await tasks.run('backup', task);
    task.mockImplementation(() => undefined as never);
    tasks.retry();
    await tick();
    tasks.retry();

    expect(task).toHaveBeenCalledTimes(3);
  });

  it('does not run again a task that failed for another reason, even asynchronously', async () => {
    const task = vi.fn(async () => {
      throw new Error('full disk');
    });
    const tasks = createBackgroundTasks();

    await expect(tasks.run('emptying', task)).resolves.toBeUndefined();
    tasks.retry();

    expect(task).toHaveBeenCalledTimes(1);
  });
});
