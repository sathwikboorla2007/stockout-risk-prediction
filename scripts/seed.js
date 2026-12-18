'use strict';
// Loads the files in data/ into MySQL. Use it for a quick start instead of uploading the Excel file.
//
//   npm run seed
//
// It replaces the products, weekly sales, model and metrics. Run it on an empty database or to reset it.
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('../src/config');
const db = require('../src/db');
const { parseHistoryCsv } = require('../src/forecast');

const BATCH = 1000;

async function main() {
  const history = parseHistoryCsv(fs.readFileSync(path.join(DATA_DIR, 'weekly_history.csv'), 'utf8'));
  const products = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'products.json'), 'utf8')).products;
  const names = new Map(products.map((p) => [p.code, p.name]));
  const model = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'model_trees.json'), 'utf8'));
  const metrics = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'metrics.json'), 'utf8'));

  const productRows = [];
  const wordRows = [];
  const salesRows = [];
  for (const [code, rows] of history) {
    const name = names.get(code) || '';
    const lower = name.toLowerCase();
    productRows.push([code, name, code.toLowerCase(), lower]);
    for (const word of [...new Set(lower.split(/[^a-z0-9]+/).filter(Boolean))].sort()) wordRows.push([code, word]);
    for (const r of rows) salesRows.push([code, new Date(r.week), r.demand, r.unit_price]);
  }

  console.log(`Writing ${productRows.length} products and ${salesRows.length} weekly sales rows...`);
  await db.applySchema();
  await db.transaction(async (conn) => {
    await conn.query('DELETE FROM product_words');
    await conn.query('DELETE FROM products');
    await conn.query('DELETE FROM weekly_sales');
    for (let s = 0; s < productRows.length; s += BATCH) {
      await conn.query('INSERT INTO products (code, name, lower_code, lower_name) VALUES ?', [productRows.slice(s, s + BATCH)]);
    }
    for (let s = 0; s < wordRows.length; s += BATCH) {
      await conn.query('INSERT INTO product_words (code, word) VALUES ?', [wordRows.slice(s, s + BATCH)]);
    }
    for (let s = 0; s < salesRows.length; s += BATCH) {
      await conn.query('INSERT INTO weekly_sales (stock_code, week, demand, unit_price) VALUES ?', [salesRows.slice(s, s + BATCH)]);
    }
    await conn.query('REPLACE INTO model (id, features, baseline, trees) VALUES (1, ?, ?, ?)',
      [JSON.stringify(model.features), model.baseline, JSON.stringify(model.trees)]);
    await conn.query('REPLACE INTO metrics (id, data) VALUES (1, ?)', [JSON.stringify(metrics)]);
  });
  console.log('Done. Database is ready.');
}

main()
  .catch((err) => {
    console.error(`Seeding failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => db.close());
