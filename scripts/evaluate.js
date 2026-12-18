'use strict';
// Rebuild validation measurements for a pre-analytics installation.
const db = require('../src/db');
const store = require('../src/store');
const { trainModel, summarizeRun } = require('../src/model-training');
const assert = require('node:assert/strict');

async function evaluate() {
  const m = await store.getMetrics();
  if (m.evaluation) return;
  const saved = await store.getModel();
  const table = [];
  for (const [StockCode, rows] of await store.getAllHistory(true)) {
    for (const r of rows) table.push({ StockCode, Week: r.week, Demand: r.demand, UnitPrice: r.unit_price });
  }
  const trained = trainModel(table);
  assert.deepEqual(trained.model.features, saved.features);
  assert.equal(trained.model.baseline, saved.baseline);
  assert.equal(trained.model.trees.length, saved.trees.length);
  trained.model.trees.forEach((tree,i) => {
    assert.equal(tree.length, saved.trees[i].length);
    tree.forEach(({ t, v, ...node }, j) => {
      const { t: threshold, v: value, ...stored } = saved.trees[i][j];
      assert.deepEqual(node, stored);
      assert.ok(Math.abs(t-threshold) < 1e-9 && Math.abs(v-value) < 1e-9);
    });
  });
  assert.equal(Number(trained.baselineMae.toFixed(2)), m.mae_4week_average);
  assert.equal(Number(trained.mae.toFixed(2)), m.mae_model);
  const report = { ...m, evaluation: trained.evaluation };
  const original = require('../data/metrics.json');
  if (m.source === 'Uploaded sales') {
    report.cleaned_rows = Number((await db.run('SELECT COUNT(*) AS n FROM sales_lines'))[0].n);
    if (!m.history && original.sha256 && original.trained_on <= m.trained_on) {
      report.history = [summarizeRun(original)];
    }
  }
  const changed = await db.execute('UPDATE metrics SET data = ? WHERE id = 1 AND data = CAST(? AS JSON)',
    [JSON.stringify(report), JSON.stringify(m)]);
  assert.equal(changed, 1);
  console.log(report.evaluation.model, report.evaluation.samples);
}
evaluate().catch(err => { console.error(err.message.slice(0,500)); process.exitCode = 1; }).finally(() => db.close());
