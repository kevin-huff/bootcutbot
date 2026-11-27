import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { FORCE_EXIT_MS, closeSocketServer, createShutdown } from '../lib/shutdown.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const makeLogger = () => ({ log: jest.fn(), error: jest.fn() });

afterEach(() => {
  jest.restoreAllMocks();
});

describe('FORCE_EXIT_MS', () => {
  test('is 8000', () => {
    expect(FORCE_EXIT_MS).toBe(8000);
  });
});

describe('createShutdown', () => {
  test('runs steps in order, each after the previous settled, then exits 0 once', async () => {
    const events = [];
    const exit = jest.fn(() => events.push('exit'));
    const logger = makeLogger();
    const steps = [
      {
        name: 'a',
        run: async () => {
          events.push('a:start');
          await wait(20);
          events.push('a:end');
        }
      },
      { name: 'b', run: () => { events.push('b:start'); events.push('b:end'); } },
      { name: 'c', run: async () => { events.push('c:start'); events.push('c:end'); } }
    ];
    const shutdown = createShutdown({ steps, exit, logger });
    await shutdown('SIGTERM');
    expect(events).toEqual(['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end', 'exit']);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(logger.log.mock.calls[0]).toEqual(['Shutting down (SIGTERM)...']);
  });

  test('logs each failing step by name, still runs the rest and exits 0', async () => {
    const exit = jest.fn();
    const logger = makeLogger();
    const boomSync = new Error('sync boom');
    const boomAsync = new Error('async boom');
    const last = jest.fn();
    const steps = [
      { name: 'syncstep', run: () => { throw boomSync; } },
      { name: 'asyncstep', run: () => Promise.reject(boomAsync) },
      { name: 'last', run: last }
    ];
    const shutdown = createShutdown({ steps, exit, logger });
    await expect(shutdown('SIGTERM')).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error.mock.calls[0][0]).toContain('syncstep');
    expect(logger.error.mock.calls[0][1]).toBe(boomSync);
    expect(logger.error.mock.calls[1][0]).toContain('asyncstep');
    expect(logger.error.mock.calls[1][1]).toBe(boomAsync);
    expect(last).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  test('a repeat signal gets the same promise and reruns nothing', async () => {
    const exit = jest.fn();
    const logger = makeLogger();
    const s1 = jest.fn(() => wait(30));
    const s2 = jest.fn();
    const shutdown = createShutdown({
      steps: [{ name: 's1', run: s1 }, { name: 's2', run: s2 }],
      exit,
      logger
    });
    const first = shutdown('SIGINT');
    const second = shutdown('SIGTERM');
    expect(second).toBe(first);
    await first;
    expect(s1).toHaveBeenCalledTimes(1);
    expect(s2).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(logger.log).toHaveBeenCalledWith('Shutdown already in progress (SIGTERM)');
  });

  test('a hung step forces exit(1), and no later step starts after it settles', async () => {
    const exit = jest.fn();
    const logger = makeLogger();
    let release;
    const hung = new Promise((resolve) => { release = resolve; });
    const second = jest.fn();
    const shutdown = createShutdown({
      steps: [{ name: 'hung', run: () => hung }, { name: 'second', run: second }],
      forceExitMs: 50,
      exit,
      logger
    });
    const result = await Promise.race([
      shutdown('SIGTERM').then(() => 'resolved'),
      wait(500).then(() => 'timeout')
    ]);
    expect(result).toBe('resolved');
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logger.error.mock.calls[0][0]).toContain('forcing exit');
    release();
    await wait(50);
    expect(second).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledTimes(1);
  });

  test('fast steps never trigger the force timer', async () => {
    const exit = jest.fn();
    const shutdown = createShutdown({
      steps: [{ name: 'fast', run: () => {} }],
      forceExitMs: 50,
      exit,
      logger: makeLogger()
    });
    await shutdown('SIGTERM');
    await wait(150);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  test('the force timer is unref\'d', async () => {
    const spy = jest.spyOn(globalThis, 'setTimeout');
    const shutdown = createShutdown({
      steps: [{ name: 'fast', run: () => {} }],
      forceExitMs: 1234,
      exit: jest.fn(),
      logger: makeLogger()
    });
    const promise = shutdown('SIGTERM');
    const idx = spy.mock.calls.findIndex((call) => call[1] === 1234);
    expect(idx).toBeGreaterThanOrEqual(0);
    const timer = spy.mock.results[idx].value;
    expect(timer.hasRef()).toBe(false);
    await promise;
    spy.mockRestore();
  });
});

describe('closeSocketServer', () => {
  test('resolves when the callback gets no error', async () => {
    const io = { close: jest.fn((cb) => { cb(); }) };
    await expect(closeSocketServer(io)).resolves.toBeUndefined();
    expect(io.close).toHaveBeenCalledTimes(1);
  });

  test('resolves when the server was not running', async () => {
    const err = Object.assign(new Error('not running'), { code: 'ERR_SERVER_NOT_RUNNING' });
    const io = { close: jest.fn((cb) => { cb(err); }) };
    await expect(closeSocketServer(io)).resolves.toBeUndefined();
  });

  test('rejects with any other callback error', async () => {
    const err = new Error('nope');
    const io = { close: jest.fn((cb) => { cb(err); }) };
    await expect(closeSocketServer(io)).rejects.toBe(err);
  });

  test('rejects when close throws', async () => {
    const err = new Error('thrown');
    const io = { close: jest.fn(() => { throw err; }) };
    await expect(closeSocketServer(io)).rejects.toBe(err);
  });

  test('rejects when close returns a rejected promise', async () => {
    const err = new Error('rejected');
    const io = { close: jest.fn(() => Promise.reject(err)) };
    await expect(closeSocketServer(io)).rejects.toBe(err);
  });

  test('stays pending when close returns a fulfilled promise until the callback runs', async () => {
    let callback;
    const io = { close: jest.fn((cb) => { callback = cb; return Promise.resolve(); }) };
    let settled = false;
    const promise = closeSocketServer(io).then(() => { settled = true; });
    await wait(50);
    expect(settled).toBe(false);
    callback();
    await promise;
    expect(settled).toBe(true);
    expect(io.close).toHaveBeenCalledTimes(1);
  });
});
