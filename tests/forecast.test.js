'use strict';
// Checks the forecast against the trained model using historical test inputs (tests/fixtures.json). No database needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const f = require('../src/forecast');

const ROOT = path.resolve(__dirname, '..');
const HISTORY = f.loadHistoryCsv(path.join(ROOT, 'data', 'weekly_history.csv'));
const MODEL = f.loadModelJson(path.join(ROOT, 'data', 'model_trees.json'));
const FIXTURES = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures.json'), 'utf8'));

test('history loads every product', () => {
  assert.equal(HISTORY.size, 3794);
  assert.equal(HISTORY.get('15036').length, 54);
});

test('ISO week numbers match pandas', () => {
  const cases = { '2010-01-03': 53, '2010-01-04': 1, '2011-12-12': 50, '2020-12-28': 53, '2021-01-04': 1 };
  for (const [date, week] of Object.entries(cases)) {
    assert.equal(f.isoWeek(f.parseDateMs(date)), week, date);
  }
});

test('rounded predictions match independent tree scoring and risk boundaries', () => {
  for (const fx of FIXTURES) {
    const { input, expected } = fx;
    const result = f.forecastStockout(HISTORY, MODEL, input.stock_code, input.current_stock);
    if (expected.error) {
      assert.equal(result.ok, false);
      assert.equal(result.error, expected.error);
      continue;
    }
    assert.equal(result.ok, true, JSON.stringify(input));
    assert.equal(result.data.next_week, expected.next_week, JSON.stringify(input));
    const features = f.buildFeatures(HISTORY.get(input.stock_code), Date.parse(expected.next_week));
    const score = require('../src/gbdt').predictRow(MODEL.baseline, MODEL.trees, MODEL.features.map(k => features[k]));
    const units = Math.max(0, Math.round(score));
    assert.equal(result.data.predicted_demand, units);
    assert.equal(result.data.risk, input.current_stock < units ? 'HIGH RISK'
      : input.current_stock < units * 1.5 ? 'MEDIUM RISK' : 'LOW RISK');
  }
});

test('workbook provenance and trained prediction', () => {
  const metrics = require('../data/metrics.json');
  const workbook = fs.readFileSync(path.join(ROOT, 'scripts', 'Online Retail.xlsx'));
  assert.equal(require('node:crypto').createHash('sha256').update(workbook).digest('hex'), metrics.sha256);
  assert.equal(MODEL.trees.length, 150);
  assert.equal(f.forecastStockout(HISTORY, MODEL, '85123A', 100).data.predicted_demand, 581);
});

test('cancellation invoices offset sales in the same week without creating negative demand', () => {
  const { weeklyFromSales } = require('../src/training');
  const line = {code:'A', week:0, unitPrice:2};
  const sales = [{...line, invoice:'1', quantity:100}, {...line, invoice:'C2', quantity:-98}];
  assert.equal(weeklyFromSales(sales)[0].Quantity, 2);
  assert.deepEqual(weeklyFromSales([...sales, {...line, invoice:'C3', quantity:-2}]), []);
});
