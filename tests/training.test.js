'use strict';
// Checks the data cleaning, weekly table and model training on small examples. No database needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { clean, weeklyFromSales, buildWeeklyTable, parseCsv, toDateMs, weekStart } = require('../src/training');
const { trainModel } = require('../src/model-training');
const { fitAbsoluteErrorGBDT, predictRow, binThresholds } = require('../src/gbdt');
const { DAY_MS } = require('../src/forecast');

test('clean keeps valid product rows and drops fees, bad dates and bad numbers', () => {
  const rows = clean([
    { InvoiceNo: 536365, StockCode: '85123a', Description: 'X', Quantity: 6, InvoiceDate: '12/1/2010 8:26', UnitPrice: 2.55, CustomerID: 17850, Country: 'UK' },
    { InvoiceNo: 'C1', StockCode: 'POST', Description: 'postage', Quantity: 1, InvoiceDate: '12/1/2010 8:26', UnitPrice: 1, CustomerID: null, Country: 'UK' },
    { InvoiceNo: 'C2', StockCode: '22086', Description: 'Y', Quantity: 'abc', InvoiceDate: '12/1/2010 8:26', UnitPrice: 1, CustomerID: 1, Country: 'UK' },
    { InvoiceNo: 'C3', StockCode: '22086', Description: 'Y', Quantity: 1, InvoiceDate: 'not a date', UnitPrice: 1, CustomerID: 1, Country: 'UK' },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].code, '85123A');
  assert.equal(rows[0].customer, '17850');
  assert.equal(rows[0].week, weekStart(toDateMs('2010-12-01 08:26:00')));
});

test('weeks start on Monday', () => {
  const wed = toDateMs('2011-06-15 12:00:00'); // a Wednesday
  assert.equal(new Date(weekStart(wed)).getUTCDay(), 1);
  assert.equal(weekStart(wed), toDateMs('2011-06-13 00:00:00'));
});

test('weekly table fills missing weeks with zero demand and carries prices', () => {
  const w0 = toDateMs('2011-01-03');
  const weekly = weeklyFromSales([
    { code: 'A', week: w0, quantity: 5, unitPrice: 2 },
    { code: 'A', week: w0, quantity: 3, unitPrice: 4 },
    { code: 'A', week: w0 + 2 * 7 * DAY_MS, quantity: 1, unitPrice: 10 },
    { code: 'A', week: w0 + 3 * 7 * DAY_MS, quantity: -1, unitPrice: 10 }, // returns are not sales
  ]);
  const table = buildWeeklyTable(weekly);
  assert.equal(table.length, 3);
  assert.deepEqual(table.map((r) => r.Demand), [8, 0, 1]);
  assert.equal(table[0].UnitPrice, 3); // mean of 2 and 4
  assert.equal(table[1].UnitPrice, 3); // carried forward
});

test('csv parser handles quoted commas and CRLF', () => {
  const rows = parseCsv('a,b\r\n"x, y","say ""hi"""\r\n');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'say "hi"']]);
});

test('gradient boosting learns a simple rule', () => {
  const n = 2000;
  const X = new Float64Array(n * 2);
  const y = new Float64Array(n);
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let i = 0; i < n; i++) {
    const a = rnd() * 10;
    X[i * 2] = a;
    X[i * 2 + 1] = rnd();
    y[i] = 3 * a;
  }
  const model = fitAbsoluteErrorGBDT(X, y, 2, { maxIter: 60 });
  let err = 0;
  for (let i = 0; i < n; i += 10) err += Math.abs(predictRow(model.baseline, model.trees, [X[i * 2], X[i * 2 + 1]]) - y[i]);
  assert.ok(err / (n / 10) < 0.5, 'mean error should be small');
});

test('bins split values at the cut points', () => {
  const cuts = binThresholds(Float64Array.from([1, 2, 3, 4]));
  assert.deepEqual(cuts, [1.5, 2.5, 3.5]);
});

test('trainModel needs at least 9 weeks', () => {
  const table = buildWeeklyTable(weeklyFromSales([{ code: 'A', week: toDateMs('2011-01-03'), quantity: 1, unitPrice: 1 }]));
  assert.throws(() => trainModel(table), /at least 9 weeks/);
});
