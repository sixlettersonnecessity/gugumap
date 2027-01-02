// -*- coding: utf-8 -*-
'use strict';
const { workerData, parentPort } = require('worker_threads');
const { performRebake } = require('./rebake.js');

try {
  const result = performRebake({
    ...workerData,
    onProgress: (stage, pct) => parentPort.postMessage({ type: 'progress', stage, pct })
  });
  parentPort.postMessage({ type: 'done', result });
} catch (err) {
  parentPort.postMessage({ type: 'error', error: String(err && err.message || err), stack: String(err && err.stack || '') });
}
