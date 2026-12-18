'use strict';
// Model training: builds the training rows from the weekly table and fits the model.
// It is CPU-heavy, so the server runs it in a worker thread (see src/train-worker.js).
const { isoWeek, DAY_MS } = require('./forecast');
const { fitAbsoluteErrorGBDT, predictRow } = require('./gbdt');
const { FEATURES, MIN_HISTORY_WEEKS } = require('./retrain-config');

// Sliding window: features from the 8 weeks BEFORE each target week, target = that week's demand.
// Returns typed arrays: X (row-major, FEATURES order), y (target), weeks (ms), rolling mean of 4 weeks.
function makeTrainingRows(table) {
  const K = MIN_HISTORY_WEEKS;
  const F = FEATURES.length;
  const counts = new Map();
  for (const row of table) counts.set(row.Week, (counts.get(row.Week) || 0) + Number(row.Demand > 0));
  const sparse = require('./coverage').sparseWeeks(counts);
  const xs = [];
  const ys = [];
  const weeks = [];
  const rolling4 = [];
  let start = 0;
  while (start < table.length) {
    let end = start;
    while (end < table.length && table[end].StockCode === table[start].StockCode) end++;
    const n = end - start;
    if (n > K) {
      const demand = table.slice(start, end).map((r) => r.Demand);
      const price = table.slice(start, end).map((r) => r.UnitPrice);
      const wk = table.slice(start, end).map((r) => r.Week);
      for (let t = K; t < n; t++) {
        if (sparse.size && wk.slice(t - K, t + 1).some(w => sparse.has(w))) continue;
        const past = demand.slice(t - K, t);
        const last4 = past.slice(-4);
        const mean4 = last4.reduce((s, v) => s + v, 0) / 4;
        const variance = last4.reduce((s, v) => s + (v - mean4) ** 2, 0) / 3;
        const target = new Date(wk[t]);
        xs.push(past[K - 1], past[K - 2], past[K - 3], past[K - 4], mean4, Math.sqrt(variance),
          past.reduce((s, v) => s + v, 0) / K, target.getUTCMonth() + 1, isoWeek(wk[t]), price[t - 1]);
        ys.push(demand[t]);
        weeks.push(wk[t]);
        rolling4.push(mean4);
      }
    }
    start = end;
  }
  return {
    X: Float64Array.from(xs), y: Float64Array.from(ys), weeks: Float64Array.from(weeks),
    rolling4: Float64Array.from(rolling4), F,
  };
}

function subset(data, indices) {
  const F = data.F;
  const X = new Float64Array(indices.length * F);
  const y = new Float64Array(indices.length);
  const rolling4 = new Float64Array(indices.length);
  indices.forEach((src, k) => {
    for (let f = 0; f < F; f++) X[k * F + f] = data.X[src * F + f];
    y[k] = data.y[src];
    rolling4[k] = data.rolling4[src];
  });
  return { X, y, rolling4, F, n: indices.length };
}

// Trains the model: first on all but the last 8 weeks (to measure accuracy), then on everything.
function trainModel(table, onProgress = () => {}) {
  const rows = makeTrainingRows(table);
  const weeks = [...new Set(rows.weeks)].sort((a, b) => a - b);
  if (weeks.length < 9 || rows.y.length === 0) {
    throw new Error('Not enough weekly history to train the model (at least 9 weeks of training targets after 8 weeks of history are needed).');
  }
  const cutoff = weeks[weeks.length - 8];
  const trainIdx = [];
  const testIdx = [];
  for (let i = 0; i < rows.y.length; i++) (rows.weeks[i] < cutoff ? trainIdx : testIdx).push(i);
  const train = subset(rows, trainIdx);
  const test = subset(rows, testIdx);

  const TREES = 2 * 150; // two fits, 150 trees each
  const validation = fitAbsoluteErrorGBDT(train.X, train.y, rows.F, {
    onIteration: (i) => onProgress(i / TREES),
  });
  const series = new Map();
  let total = 0, squares = 0;
  const errors = [{ absolute: 0, squared: 0 }, { absolute: 0, squared: 0 }];
  for (let k = 0; k < test.n; k++) {
    const x = test.X.subarray(k * rows.F, (k + 1) * rows.F);
    const predicted = Math.round(Math.max(predictRow(validation.baseline, validation.trees, x), 0));
    const baseline = Math.round(test.rolling4[k]);
    const actual = test.y[k];
    const week = rows.weeks[testIdx[k]];
    if (!series.has(week)) series.set(week, { week: new Date(week).toISOString().slice(0,10), actual: 0, predicted: 0, baseline: 0 });
    const point = series.get(week);
    point.actual += actual;
    point.predicted += predicted;
    point.baseline += baseline;
    total += actual;
    squares += actual ** 2;
    [predicted, baseline].forEach((value, i) => {
      errors[i].absolute += Math.abs(value - actual);
      errors[i].squared += (value - actual) ** 2;
    });
  }
  const varianceSum = squares - total ** 2 / test.n;
  const [model, baseline] = errors.map(e => ({
    mae: e.absolute / test.n,
    rmse: Math.sqrt(e.squared / test.n),
    r2: varianceSum > 0 ? 1 - e.squared / varianceSum : null,
  }));

  const finalFit = fitAbsoluteErrorGBDT(rows.X, rows.y, rows.F, {
    onIteration: (i) => onProgress((150 + i) / TREES),
  });
  return {
    model: { features: FEATURES, baseline: finalFit.baseline, trees: finalFit.trees },
    mae: model.mae, baselineMae: baseline.mae,
    evaluation: {
      model, baseline, samples: test.n, fitSamples: rows.y.length,
      weekly: [...series.values()].sort((a,b) => a.week.localeCompare(b.week)),
      splits: splitCounts(finalFit.trees),
    },
  };
}

function splitCounts(trees) {
  const counts = Object.fromEntries(FEATURES.map(f => [f, 0]));
  for (const tree of trees) for (const node of tree) {
    if (!node.leaf) counts[FEATURES[node.f]]++;
  }
  return counts;
}

function summarizeRun(m) {
  const { trained_on, trained_at, source, products, data_to, mae_model, mae_4week_average } = m;
  return { trained_on, trained_at, source, products, data_to, mae_model, mae_4week_average,
    rmse: m.evaluation?.model.rmse, r2: m.evaluation?.model.r2 };
}

module.exports = { makeTrainingRows, trainModel, summarizeRun, splitCounts };
