import { afterEach, describe, expect, jest, test } from '@jest/globals';
import http from 'http';
import { performance } from 'perf_hooks';
import express from 'express';
import basicAuth from 'express-basic-auth';
import { HEALTH_TIMEOUT_MS, createHealthRouter } from '../routes/health.js';

const servers = [];

const startApp = (app) =>
  new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve(server.address().port);
    });
  });

const get = (port, path) =>
  new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => {
        let body = raw;
        try {
          body = JSON.parse(raw);
        } catch (e) {
          // leave non-JSON bodies as text
        }
        resolve({ status: res.statusCode, cacheControl: res.headers['cache-control'], body });
      });
    });
    req.on('error', reject);
  });

const requestHealth = async ({ query, timeoutMs, path = '/health' }) => {
  const logger = { warn: jest.fn() };
  const app = express();
  app.use(createHealthRouter({ query, timeoutMs, logger }));
  const port = await startApp(app);
  const started = performance.now();
  const result = await get(port, path);
  return { ...result, logger, elapsed: performance.now() - started };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(() => resolve())))
  );
});

describe('GET /health', () => {
  test('answers 200 ok when the query succeeds', async () => {
    const query = jest.fn(() => Promise.resolve({ rows: [{ '?column?': 1 }] }));
    const { status, cacheControl, body, logger } = await requestHealth({ query });
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true });
    expect(cacheControl).toBe('no-store');
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith('SELECT 1');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test('answers 503 db_error when the query rejects', async () => {
    const query = jest.fn(() => Promise.reject(new Error('connection refused')));
    const { status, cacheControl, body, logger } = await requestHealth({ query });
    expect(status).toBe(503);
    expect(body).toEqual({ ok: false, error: 'db_error' });
    expect(cacheControl).toBe('no-store');
    expect(JSON.stringify(body)).not.toContain('refused');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/^\[health\] db_error/);
  });

  test('answers 503 db_error when the query throws synchronously', async () => {
    const query = jest.fn(() => {
      throw new Error('boom');
    });
    const { status, body, logger } = await requestHealth({ query });
    expect(status).toBe(503);
    expect(body).toEqual({ ok: false, error: 'db_error' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/^\[health\] db_error/);
  });

  test('answers 503 timeout when the query never settles', async () => {
    const query = jest.fn(() => new Promise(() => {}));
    const { status, cacheControl, body, logger, elapsed } = await requestHealth({ query, timeoutMs: 100 });
    expect(elapsed).toBeLessThan(1000);
    expect(status).toBe(503);
    expect(body).toEqual({ ok: false, error: 'timeout' });
    expect(cacheControl).toBe('no-store');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/^\[health\] timeout/);
  });

  test('uses the 3 second default timeout', async () => {
    const query = jest.fn(() => new Promise(() => {}));
    const { status, body, elapsed } = await requestHealth({ query });
    expect(status).toBe(503);
    expect(body).toEqual({ ok: false, error: 'timeout' });
    expect(elapsed).toBeGreaterThanOrEqual(2900);
    expect(elapsed).toBeLessThan(4500);
  }, 10000);

  test('ignores a query that fails after the timeout', async () => {
    const query = jest.fn(
      () => new Promise((resolve, reject) => setTimeout(() => reject(new Error('late')), 150))
    );
    const { status, body, logger } = await requestHealth({ query, timeoutMs: 50 });
    expect(status).toBe(503);
    expect(body).toEqual({ ok: false, error: 'timeout' });
    await sleep(300);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  test('stays reachable ahead of basic auth while other routes are protected', async () => {
    const query = jest.fn(() => Promise.resolve({}));
    const app = express();
    app.use(createHealthRouter({ query, logger: { warn: jest.fn() } }));
    app.use(basicAuth({ users: { u: 'p' }, challenge: true }));
    app.get('/secret', (req, res) => res.send('secret'));
    const port = await startApp(app);
    const health = await get(port, '/health');
    const secret = await get(port, '/secret');
    expect(health.status).toBe(200);
    expect(secret.status).toBe(401);
  });
});

describe('createHealthRouter', () => {
  test('throws a TypeError without a query function', () => {
    expect(() => createHealthRouter()).toThrow(TypeError);
    expect(() => createHealthRouter({ query: 'x' })).toThrow(TypeError);
  });

  test('exports a 3000 ms default timeout', () => {
    expect(HEALTH_TIMEOUT_MS).toBe(3000);
  });
});
