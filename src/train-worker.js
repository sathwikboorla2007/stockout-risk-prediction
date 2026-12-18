'use strict';
// Worker thread: trains the model without blocking the web server.
const { parentPort } = require('worker_threads');
const { trainModel } = require('./model-training');

parentPort.on('message', (table) => {
  try {
    const result = trainModel(table, (fraction) => parentPort.postMessage({ type: 'progress', fraction }));
    parentPort.postMessage({ type: 'done', ok: true, result });
  } catch (err) {
    parentPort.postMessage({ type: 'done', ok: false, error: err.message });
  }
});
