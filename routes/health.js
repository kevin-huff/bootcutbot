import express from 'express';

export const HEALTH_TIMEOUT_MS = 3000;

const TIMED_OUT = Symbol('health-timeout');

export function createHealthRouter({ query, timeoutMs = HEALTH_TIMEOUT_MS, logger = console } = {}) {
  if (typeof query !== 'function') {
    throw new TypeError('createHealthRouter requires a query function');
  }

  const router = express.Router();

  router.get('/health', async (req, res) => {
    res.set('Cache-Control', 'no-store');

    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
    });

    try {
      const outcome = await Promise.race([
        Promise.resolve().then(() => query('SELECT 1')),
        timeout
      ]);

      if (outcome === TIMED_OUT) {
        logger.warn(`[health] timeout after ${timeoutMs} ms`);
        res.status(503).json({ ok: false, error: 'timeout' });
        return;
      }

      res.status(200).json({ ok: true });
    } catch (error) {
      logger.warn(`[health] db_error: ${error?.message || String(error)}`);
      res.status(503).json({ ok: false, error: 'db_error' });
    } finally {
      clearTimeout(timer);
    }
  });

  return router;
}
