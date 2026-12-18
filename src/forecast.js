'use strict';
// Next-week forecast and stockout risk. Pure JavaScript, no database.
// Same arithmetic as the Python version, so the numbers are identical.
const fs = require('fs');

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_HISTORY_WEEKS = 8;

function parseDateMs(text) {
  const [y, m, d] = String(text).trim().split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function msToDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

// ISO week number (same as pandas' isocalendar().week).
function isoWeek(ms) {
  const date = new Date(ms);
  const day = date.getUTCDay() || 7; // Monday = 1 ... Sunday = 7
  const thursday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 4 - day));
  const yearStart = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  return Math.ceil(((thursday.getTime() - yearStart) / DAY_MS + 1) / 7);
}

// weekly_history.csv -> Map(StockCode -> [{week (ms), demand, unit_price}, ...] oldest first)
function parseHistoryCsv(text) {
  const byCode = new Map();
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  const header = lines[0].split(',');
  const idx = {
    code: header.indexOf('StockCode'), week: header.indexOf('Week'),
    demand: header.indexOf('Demand'), price: header.indexOf('UnitPrice'),
  };
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(',');
    const code = cells[idx.code].trim();
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code).push({
      week: parseDateMs(cells[idx.week]),
      demand: Number(cells[idx.demand]),
      unit_price: Number(cells[idx.price]),
    });
  }
  for (const rows of byCode.values()) rows.sort((a, b) => a.week - b.week);
  return byCode;
}

function loadHistoryCsv(file) {
  return parseHistoryCsv(fs.readFileSync(file, 'utf8'));
}

function loadModelJson(file) {
  const model = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { features: model.features, baseline: model.baseline, trees: model.trees };
}

function sampleStdev(values) {
  const n = values.length;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1);
  return Math.sqrt(variance);
}

function buildFeatures(rows, nextWeekMs) {
  const demand = rows.map((r) => r.demand);
  const n = demand.length;
  const last4 = demand.slice(-4);
  const last8 = demand.slice(-8);
  const next = new Date(nextWeekMs);
  return {
    lag_1: demand[n - 1],
    lag_2: demand[n - 2],
    lag_3: demand[n - 3],
    lag_4: demand[n - 4],
    rolling_mean_4: last4.reduce((s, v) => s + v, 0) / last4.length,
    rolling_std_4: sampleStdev(last4),
    rolling_mean_8: last8.reduce((s, v) => s + v, 0) / last8.length,
    month: next.getUTCMonth() + 1,
    week_of_year: isoWeek(nextWeekMs),
    UnitPrice: rows[n - 1].unit_price,
  };
}

function treeOutput(nodes, x) {
  let node = nodes[0];
  while (!node.leaf) {
    const value = x[node.f];
    const goLeft = Number.isNaN(value) ? node.miss_left : value <= node.t;
    node = nodes[goLeft ? node.l : node.r];
  }
  return node.v;
}

function predictDemand(model, features) {
  const x = model.features.map((name) => features[name]);
  let total = model.baseline;
  for (const tree of model.trees) total += treeOutput(tree, x);
  return total;
}

function riskLabel(currentStock, predicted) {
  if (currentStock < predicted) return 'HIGH RISK';
  if (currentStock < 1.5 * predicted) return 'MEDIUM RISK';
  return 'LOW RISK';
}

// history: Map(code -> rows). Returns { ok: true, data } or { ok: false, error }.
function forecastStockout(history, model, stockCode, currentStock) {
  const historyRows = history.get(stockCode);
  const rows = model.sparse?.size ? historyRows?.filter(r => !model.sparse.has(r.week)) : historyRows;
  if (!rows || rows.length < MIN_HISTORY_WEEKS) {
    return { ok: false, error: 'Not enough history for this product code.' };
  }
  const nextWeek = historyRows.at(-1).week + 7 * DAY_MS;
  const features = buildFeatures(rows, nextWeek);
  const rounded = Math.max(0, Math.round(predictDemand(model, features)));
  return {
    ok: true,
    data: {
      method: 'model',
      features,
      stock_code: stockCode,
      next_week: msToDate(nextWeek),
      predicted_demand: rounded,
      current_stock: currentStock,
      risk: riskLabel(currentStock, rounded),
    },
  };
}

module.exports = {
  DAY_MS, MIN_HISTORY_WEEKS, parseDateMs, msToDate, isoWeek, parseHistoryCsv, loadHistoryCsv,
  loadModelJson, buildFeatures, predictDemand, riskLabel, forecastStockout, sampleStdev,
};
