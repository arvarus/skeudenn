/**
 * Sizes libuv's thread pool, on which every asynchronous filesystem call runs: with its 4 threads by
 * default, no more than 4 disk accesses are ever under way, whatever the code asks for. libuv reads the
 * variable when the pool is first used, so this module has to be the first `main.ts` imports. A value set
 * in the environment is kept.
 * @module
 */
import { DISK_CONCURRENCY } from './concurrency';

process.env.UV_THREADPOOL_SIZE ||= String(DISK_CONCURRENCY);
