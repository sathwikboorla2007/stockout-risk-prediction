'use strict';
// Runs the upload and retrain tasks in the background, one at a time, and keeps their progress.
//
// The pipeline has six steps, and each one has a share of the overall percentage:
//   1 Upload file               (sent by the browser, 10%)
//   2 Validate & parse          (5%)
//   3 Ingest & deduplicate      (35%)
//   4 Aggregate weekly sales    (10%)
//   5 Retrain ML model          (35%)
//   6 Completed                 (5%)
const STEP_WEIGHTS = [10, 5, 35, 10, 35, 5];
const STEP_COUNT = STEP_WEIGHTS.length;

let state = { status: 'idle' };
const finishHooks = [];

function now() {
  return new Date().toISOString();
}

// Overall percentage when `step` is `fraction` (0 to 1) done.
function percentOf(step, fraction) {
  let p = 0;
  for (let i = 0; i < step - 1; i++) p += STEP_WEIGHTS[i];
  return p + STEP_WEIGHTS[step - 1] * Math.min(1, Math.max(0, fraction));
}

function status() {
  return { ...state };
}

function isRunning() {
  return state.status === 'running';
}

function addFinishHook(fn) {
  finishHooks.push(fn);
}

// progress can be a text message, or { message, step, fraction }.
function makeProgress() {
  return (update) => {
    if (!isRunning()) return;
    if (typeof update === 'string') {
      state.message = update;
    } else {
      if (update.message !== undefined) state.message = update.message;
      if (update.step !== undefined) state.step = update.step;
      if (update.fraction !== undefined) state.step_fraction = update.fraction;
    }
    state.percent = Math.round(percentOf(state.step, state.step_fraction) * 10) / 10;
  };
}

// Start task(...args, progress) in the background. Returns false if a job is already running.
// Uploads start at step 2, because the browser has already sent the file (step 1).
function start(kind, label, task, ...args) {
  if (isRunning()) return false;
  const firstStep = kind === 'upload' ? 2 : 4;
  state = {
    status: 'running', kind, file_name: label, started_at: now(), finished_at: null,
    message: 'Starting...', step: firstStep, step_fraction: 0, total_steps: STEP_COUNT,
    percent: percentOf(firstStep, 0), result: null, error: null,
  };
  const progress = makeProgress();
  (async () => {
    try {
      const result = await task(...args, progress);
      state = {
        ...state, status: 'done', message: 'Done', result, finished_at: now(),
        step: STEP_COUNT, step_fraction: 1, percent: 100,
      };
      for (const hook of finishHooks) hook();
    } catch (err) {
      console.error(err);
      state = { ...state, status: 'failed', error: err.message || err.name || 'Something went wrong.', finished_at: now() };
    }
  })();
  return true;
}

module.exports = { status, isRunning, addFinishHook, start, percentOf, STEP_WEIGHTS };
