'use strict';
/**
 * Bounded Node.js worker_threads task runner so ZIP compression, file hashing,
 * and batch index/ledger CPU work never stall the Hub's HTTP/P2P event loop.
 */
const path = require('path');
const { Worker } = require('worker_threads');
const { executeTask } = require('./worker-tasks');

const WORKER_FILE = path.join(__dirname, 'worker-tasks.js');
let _seq = 0;

function runWorkerTask(task, payload = {}, opts = {}) {
  const forceInline = opts.worker === false || process.env.HUB_WORKER_OFFLOAD === '0';
  if (forceInline) {
    return Promise.resolve().then(() => executeTask(task, payload));
  }

  return new Promise((resolve, reject) => {
    const id = ++_seq;
    let settled = false;
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 120000;
    const worker = new Worker(WORKER_FILE);
    worker.unref?.();

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Worker task '${task}' timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    worker.once('message', (msg) => {
      if (!msg || msg.id !== id) return;
      if (msg.ok) finish(null, msg.result);
      else finish(new Error(msg.error || `Worker task '${task}' failed`));
    });
    worker.once('error', (err) => finish(err));
    worker.once('exit', (code) => {
      if (!settled) finish(new Error(`Worker exited unexpectedly with code ${code}`));
    });
    worker.postMessage({ id, task, payload });
  });
}

module.exports = { runWorkerTask, executeTask };
