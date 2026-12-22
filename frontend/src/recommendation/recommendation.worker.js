/**
 * Web Worker entry point for Super Culture's on-device recommendation engine.
 * Delegates all RPC messages to the pure stateful `workerCore` dispatcher.
 */

import { createRecommendationWorkerCore } from './workerCore.js';

const core = createRecommendationWorkerCore();

self.onmessage = (event) => {
  const request = event?.data;
  const reqId = request?.id ?? null;

  try {
    const response = core.handleMessage(request);
    self.postMessage(response);
  } catch (err) {
    self.postMessage({
      id: reqId,
      ok: false,
      error: {
        code: 'WORKER_ERROR',
        message: err?.message ? String(err.message) : 'Unexpected worker error',
      },
    });
  }
};
