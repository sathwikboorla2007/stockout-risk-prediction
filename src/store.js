'use strict';
// All database reads and writes used by the API.
const db = require('./db');
const { buildIndex, searchProducts, WORD_SPLIT } = require('./products');

let modelCache = null;
let modelPromise = null;

// Escape LIKE wildcards so the user's text is matched literally.
function likeEscape(value) {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function codesToTry(text) {
  const typed = text.trim();
  return [...new Set([typed, typed.toUpperCase()])];
}

async function searchProductsDb(query, limit = 10) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const tokens = q.split(WORD_SPLIT).filter(Boolean);
  const params = [likeEscape(q) + '%', likeEscape(q) + '%'];
  let sql = "SELECT code, name FROM products WHERE name <> '' AND (lower_name LIKE ? OR lower_code LIKE ?";
  if (tokens.length) {
    // Candidates start with the first word typed; searchProducts then checks every word.
    sql += ' OR code IN (SELECT code FROM product_words WHERE word LIKE ?)';
    params.push(likeEscape(tokens[0]) + '%');
  }
  sql += ') LIMIT 200';
  return searchProducts(buildIndex(await db.run(sql, params)), query, limit);
}

async function resolveProductDb(text) {
  const typed = text.trim();
  if (!typed) return { status: 'not_found' };
  for (const candidate of codesToTry(typed)) {
    const rows = await db.run('SELECT code FROM products WHERE code = ? LIMIT 1', [candidate]);
    if (rows.length) return { status: 'found', code: rows[0].code };
  }
  const exact = await db.run("SELECT code, name FROM products WHERE lower_name = ? AND name <> ''", [typed.toLowerCase()]);
  if (exact.length === 1) return { status: 'found', code: exact[0].code };
  if (exact.length > 1) {
    return { status: 'ambiguous', matches: exact.map((r) => ({ code: r.code, name: r.name })) };
  }
  const matches = await searchProductsDb(typed, 10);
  if (matches.length === 1) return { status: 'found', code: matches[0].code };
  if (matches.length > 1) return { status: 'ambiguous', matches };
  return { status: 'not_found' };
}

async function findCode(text) {
  for (const candidate of codesToTry(text)) {
    const rows = await db.run('SELECT code FROM products WHERE code = ? LIMIT 1', [candidate]);
    if (rows.length) return rows[0].code;
  }
  return null;
}

async function getProductName(code) {
  const rows = await db.run('SELECT name FROM products WHERE code = ? LIMIT 1', [code]);
  return rows.length && rows[0].name ? rows[0].name : null;
}

async function getHistoryRows(code) {
  const rows = await db.run(
    'SELECT week, demand, unit_price FROM weekly_sales WHERE stock_code = ? ORDER BY week', [code]);
  return rows.map((r) => ({ week: r.week.getTime(), demand: Number(r.demand), unit_price: Number(r.unit_price) }));
}

// Map(code -> rows) for every product, oldest week first.
async function getAllHistory(full = false) {
  const rows = await db.run(
    'SELECT stock_code, week, demand, unit_price FROM weekly_sales '
    + (full ? '' : 'WHERE week >= (SELECT DATE_SUB(MAX(week), INTERVAL 11 WEEK) FROM weekly_sales) ')
    + 'ORDER BY stock_code, week');
  const byCode = new Map();
  for (const r of rows) {
    if (!byCode.has(r.stock_code)) byCode.set(r.stock_code, []);
    byCode.get(r.stock_code).push({ week: r.week.getTime(), demand: Number(r.demand), unit_price: Number(r.unit_price) });
  }
  return byCode;
}

async function getAllProductNames() {
  const rows = await db.run('SELECT code, name FROM products');
  return new Map(rows.map((r) => [r.code, r.name || null]));
}

function parseJsonColumn(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function getModel() {
  if (modelCache) return modelCache;
  if (!modelPromise) {
    modelPromise = (async () => {
      const rows = await db.run('SELECT features, baseline, trees FROM model WHERE id = 1');
      if (!rows.length) {
        throw new Error('Model not found in database. Run: npm run seed, or upload data on the Add data page.');
      }
      const coverage = await db.run(
        'SELECT week, SUM(demand > 0) AS active FROM weekly_sales GROUP BY week');
      modelCache = {
        sparse: require('./coverage').sparseWeeks(coverage.map(r => [r.week.getTime(), Number(r.active)])),
        features: parseJsonColumn(rows[0].features),
        baseline: Number(rows[0].baseline),
        trees: parseJsonColumn(rows[0].trees),
      };
      return modelCache;
    })();
    modelPromise.catch(() => { modelPromise = null; });
  }
  return modelPromise;
}

function clearModelCache() {
  modelCache = null;
  modelPromise = null;
}

async function getMetrics() {
  const rows = await db.run('SELECT data FROM metrics WHERE id = 1');
  if (!rows.length) return null;
  return parseJsonColumn(rows[0].data);
}

async function countProducts() {
  const rows = await db.run('SELECT COUNT(*) AS n FROM products');
  return Number(rows[0].n);
}

// Remove a product from every table. Returns how many sales lines were removed.
async function deleteProduct(code) {
  return db.transaction(async (conn) => {
    await conn.query('DELETE FROM product_words WHERE code = ?', [code]);
    await conn.query('DELETE FROM products WHERE code = ?', [code]);
    await conn.query('DELETE FROM weekly_sales WHERE stock_code = ?', [code]);
    const [result] = await conn.query('DELETE FROM sales_lines WHERE stock_code = ?', [code]);
    return result.affectedRows;
  });
}

module.exports = {
  likeEscape, searchProductsDb, resolveProductDb, findCode, getProductName, getHistoryRows,
  getAllHistory, getAllProductNames, getModel, clearModelCache, getMetrics, countProducts, deleteProduct,
};
