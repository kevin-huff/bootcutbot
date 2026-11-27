export const FORCE_EXIT_MS = 8000;

export function createShutdown({
  steps = [],
  forceExitMs = FORCE_EXIT_MS,
  exit = (code) => process.exit(code),
  logger = console
} = {}) {
  let promise = null;

  return function shutdown(signal) {
    if (promise) {
      logger.log(`Shutdown already in progress (${signal})`);
      return promise;
    }

    logger.log(`Shutting down (${signal})...`);

    promise = new Promise((resolve) => {
      let exited = false;
      let forced = false;
      let timer = null;

      const finish = (code) => {
        if (exited) return;
        exited = true;
        clearTimeout(timer);
        try {
          exit(code);
        } finally {
          resolve();
        }
      };

      const onForce = () => {
        forced = true;
        logger.error(`Shutdown did not finish in ${forceExitMs} ms, forcing exit`);
        finish(1);
      };

      timer = setTimeout(onForce, forceExitMs);
      timer.unref?.();

      (async () => {
        for (const step of steps) {
          if (forced) return;
          try {
            await step.run();
          } catch (err) {
            logger.error(`Shutdown step ${step.name} failed:`, err);
          }
        }
        if (!forced) finish(0);
      })();
    });

    return promise;
  };
}

export function closeSocketServer(io) {
  return new Promise((resolve, reject) => {
    try {
      const returned = io.close((err) => {
        if (!err || err.code === 'ERR_SERVER_NOT_RUNNING') resolve();
        else reject(err);
      });
      if (returned && typeof returned.then === 'function') {
        returned.then(undefined, reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}
