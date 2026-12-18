'use strict';
// Rebuilds the project data files from the raw Online Retail sheet and retrains the model.
//
//   npm run retrain                       (uses scripts/Online Retail.xlsx)
//   node scripts/retrain.js path/to/file  (.xlsx or .csv)
//
// Writes:
//   data/weekly_history.csv   weekly demand and unit price for every product code
//   data/products.json        product code -> product name (for the search box)
//   data/model_trees.json     the trained model, used by the server
//   data/metrics.json         accuracy numbers shown on the dashboard
const fs = require('fs');
const path = require('path');
const { DATA_DIR, ORIGINAL_XLSX } = require('../src/config');
const { readChunks, clean, weeklyFromSales, buildWeeklyTable } = require('../src/training');
const { trainModel } = require('../src/model-training');
const { msToDate } = require('../src/forecast');

async function main() {
  const file = process.argv[2] || ORIGINAL_XLSX;
  if (!fs.existsSync(file)) {
    console.error(`File not found: ${file}`);
    console.error('Usage: node scripts/retrain.js path/to/Online_Retail.xlsx');
    process.exit(1);
  }

  console.log('Reading the sheet (this can take a minute)...');
  const rows = [];
  for await (const chunk of readChunks(file)) rows.push(...clean(chunk));

  // Most common product name per code
  const counts = new Map();
  for (const r of rows) {
    if (!r.description || r.description.trim() === '') continue;
    const d = r.description.trim();

    const key = `${r.code}\u0001${d}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const names = new Map();
  for (const [key, n] of counts) {
    const [code, description] = key.split('\u0001');
    const current = names.get(code);
    if (!current || n > current.n) names.set(code, { name: description, n });
  }
  const nameOf = new Map([...names].map(([c, v]) => [c, v.name]));

  const table = buildWeeklyTable(weeklyFromSales(rows));
  console.log('Training gradient-boosted trees...');
  const trained = trainModel(table);
  const codes = [...new Set(table.map((r) => r.StockCode))].sort();
  console.log(`Products: ${codes.length}  (with names: ${codes.filter((c) => nameOf.has(c)).length})`);
  console.log(`Rows: ${table.length}`);

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const csv = ['StockCode,Week,Demand,UnitPrice'];
  for (const r of table) {
    csv.push(`${r.StockCode},${msToDate(r.Week)},${r.Demand},${r.UnitPrice}`);
  }
  fs.writeFileSync(path.join(DATA_DIR, 'weekly_history.csv'), `${csv.join('\n')}\n`);

  const products = codes.filter((c) => nameOf.has(c)).map((c) => ({ code: c, name: nameOf.get(c) }));
  fs.writeFileSync(path.join(DATA_DIR, 'products.json'), JSON.stringify({ products }, null, 1));
  console.log(`Wrote data/weekly_history.csv and data/products.json (${products.length} named products)`);


  const metrics = {
    source: path.basename(file),
    evaluation: trained.evaluation,
    trained_at: new Date().toISOString(),
    sha256: require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    cleaned_rows: rows.length,
    trees: trained.model.trees.length,
    mae_model: Math.round(trained.mae * 100) / 100,
    mae_4week_average: Math.round(trained.baselineMae * 100) / 100,
    test_weeks: 8,
    data_from: msToDate(table.reduce((m, r) => Math.min(m, r.Week), Infinity)),
    data_to: msToDate(table.reduce((m, r) => Math.max(m, r.Week), -Infinity)),
    products: codes.length,
    products_named: products.length,
    trained_on: new Date().toISOString().slice(0, 10),
  };
  fs.writeFileSync(path.join(DATA_DIR, 'metrics.json'), JSON.stringify(metrics, null, 2));
  console.log(`Test MAE, model: ${trained.mae.toFixed(2)} units   simple 4-week average: ${trained.baselineMae.toFixed(2)} units`);
  fs.writeFileSync(path.join(DATA_DIR, 'model_trees.json'), JSON.stringify(trained.model));
  console.log('Wrote data/model_trees.json. Run "npm run seed" to load the new data into MySQL.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
