'use strict';
// Next-week forecasts for every product, kept in memory for a few minutes.
const store = require('./store');
const { forecastStockout } = require('./forecast');
const { MockStockProvider } = require('./stock');

const TTL_MS = 300 * 1000;
let cache = null; // { time, items }

async function compute() {
  const model = await store.getModel();
  const history = await store.getAllHistory(model.sparse.size > 4);
  const names = await store.getAllProductNames();
  const result = [];
  for (const [code, rows] of history) {
    const r = forecastStockout(new Map([[code, rows]]), model, code, 0);
    if (r.ok) {
      result.push({
        code,
        name: names.get(code) ?? null,
        predicted_demand: r.data.predicted_demand,
        method: r.data.method || 'model',
        next_week: r.data.next_week,
      });
    }
  }
  result.sort((a, b) => b.predicted_demand - a.predicted_demand);
  return result;
}

async function allForecasts(provider = null) {
  let items;
  if (cache && Date.now() - cache.time < TTL_MS) {
    items = cache.items;
  } else {
    items = await compute();
    cache = { time: Date.now(), items };
  }
  if (provider instanceof MockStockProvider) provider.setForecasts(items); // the demo stock generator needs them
  return items;
}

function reset() {
  cache = null;
}

module.exports = { allForecasts, reset };
