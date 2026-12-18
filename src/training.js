'use strict';
// Adds sales data to MySQL and retrains the model, reading the file in chunks.
//
// Each sales line is identified by invoice number, product code and exact invoice date.
// - A line with a new key is added.
// - A line with a known key and a changed value (quantity, price, description, customer, country) is updated.
// - An identical line is skipped.
// Keep raw invoices for corrections. Limit the training table to five years.
const fs = require('fs');
const ExcelJS = require('exceljs');

const db = require('./db');
const store = require('./store');
const { ORIGINAL_XLSX } = require('./config');
const { isoWeek, msToDate, DAY_MS } = require('./forecast');
const path = require('path');
const { Worker } = require('worker_threads');
const { median } = require('./gbdt');
const { WINDOW_WEEKS, isProduct } = require('./retrain-config');
const { trainModel } = require('./model-training');

const COLUMNS = ['InvoiceNo', 'StockCode', 'Description', 'Quantity', 'InvoiceDate', 'UnitPrice', 'CustomerID', 'Country'];
const KEY = (inv, code, ms) => `${inv}\u0001${code}\u0001${ms}`;
const CHUNK_ROWS = 20000;
const BATCH = 1000;
const LOADED_MARKER = 'sales_lines_loaded';
const FULL_DATA_MIN_ROWS = 100000; // an upload this large is treated as the full Online Retail data
const NOT_LOADED_MESSAGE = 'The full Online Retail data is not in the database yet. Upload the full '
  + 'Online Retail.xlsx file first. Until then, changes are paused so no data is lost.';

const fmt = (n) => Number(n).toLocaleString('en-US');

// ---------- reading the file in chunks ----------

// Raw cell values: keep numbers and dates, turn rich text and formula results into plain values.
function plainCell(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  if (typeof value === 'object') {
    if (value.richText) return value.richText.map((t) => t.text).join('');
    if ('result' in value) return value.result ?? null;
    if (value.text !== undefined) return value.text;
    return null;
  }
  return value;
}

function parseCsv(text, delimiter = ',') {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = text.charCodeAt(0) === 0xFEFF ? 1 : 0; // skip a byte-order mark
  while (i < text.length) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"') { inQuotes = true; i++; continue; }
    if (c === delimiter) { row.push(field); field = ''; i++; continue; }
    if (c === '\r') { i++; continue; }
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
    field += c; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// Column names are matched ignoring case, spaces, quotes and a hidden byte-order mark.
const normalizeHeader = (h) => String(h ?? '').replace(/^\uFEFF/, '').replace(/["']/g, '').trim().toLowerCase();
const WANTED_HEADERS = COLUMNS.map(normalizeHeader);
const HEADER_SEARCH_ROWS = 30; // the header may sit below a few blank or title rows

// Positions (0-based) of the required columns in a row of cells, or null if any is missing.
function columnPositions(cells) {
  const normalized = cells.map(normalizeHeader);
  const positions = WANTED_HEADERS.map((w) => normalized.indexOf(w));
  return positions.every((p) => p >= 0) ? positions : null;
}

function missingColumnsError(firstRow) {
  const normalized = firstRow.map(normalizeHeader);
  const missing = COLUMNS.filter((c, i) => normalized.indexOf(WANTED_HEADERS[i]) < 0);
  const found = firstRow.map((c) => String(c ?? '').replace(/^\uFEFF/, '').trim()).filter(Boolean);
  // Numbers or dates in the first row mean the column-name row is missing
  const dataLike = found.filter((c) => /^[\d.,\s:/-]+$/.test(c) || !Number.isNaN(Number(c))).length;
  const hint = found.length && dataLike * 2 >= found.length
    ? ' The first row looks like data, so the column names row is probably missing. Add it as the first row of the file.'
    : '';
  return new Error(
    `The file is missing these columns: ${missing.join(', ')}. `
    + `The first row of the file contains: ${found.join(', ') || '(nothing)'}.${hint} `
    + 'Put the column names in one row, spelled exactly as listed above.',
  );
}

// The separator is the most common of comma, semicolon and tab in the first line.
function detectDelimiter(text) {
  const firstLine = text.replace(/^\uFEFF/, '').split(/\r?\n/).find((l) => l.trim() !== '') || '';
  const counts = { ',': 0, ';': 0, '\t': 0 };
  for (const ch of firstLine) if (ch in counts) counts[ch]++;
  return Object.keys(counts).reduce((best, ch) => (counts[ch] > counts[best] ? ch : best), ',');
}

// Yields arrays of up to CHUNK_ROWS raw rows, each row an object with the Online Retail columns.
async function* readChunks(file) {
  if (file.toLowerCase().endsWith('.csv')) {
    const text = fs.readFileSync(file, 'utf8');
    const rows = parseCsv(text, detectDelimiter(text));
    const headerAt = rows.slice(0, HEADER_SEARCH_ROWS).findIndex((r) => columnPositions(r) !== null);
    if (headerAt < 0) {
      const firstRow = rows.find((r) => r.some((c) => String(c).trim() !== '')) || [];
      throw missingColumnsError(firstRow);
    }
    const pos = columnPositions(rows[headerAt]);
    let buffer = [];
    for (let r = headerAt + 1; r < rows.length; r++) {
      const cells = rows[r];
      if (cells.every((c) => String(c).trim() === '')) continue;
      buffer.push(Object.fromEntries(COLUMNS.map((c, k) => [c, cells[pos[k]] ?? null])));
      if (buffer.length >= CHUNK_ROWS) { yield buffer; buffer = []; }
    }
    if (buffer.length) yield buffer;
    return;
  }

  for await (const sheet of workbookRows(file)) {
    yield* readSheet(sheet);
    break;
  }
}

async function* workbookRows(file) {
  // Small exports may put worksheet XML ahead of styles and workbook metadata.
  if (fs.statSync(file).size <= 1024 * 1024) {
    const book = await new ExcelJS.Workbook().xlsx.readFile(file);
    const sheet = book.worksheets[0];
    if (!sheet) throw new Error('No worksheet found.');
    yield sheet.getRows(1, sheet.rowCount) || [];
    return;
  }
  // Keep large retail workbooks streaming.
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(file, {
    entries: 'emit', sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'cache', worksheets: 'emit',
  });
  reader.model = { sheets: [] };
  yield* reader;
}

async function* readSheet(sheet) {
    let positions = null;     // column numbers (1-based, as ExcelJS indexes them) once the header is found
    let rowsBeforeHeader = 0;
    let firstFilled = null;
    let buffer = [];
    for await (const row of sheet) {
      const cells = row.values.slice(1).map((v) => plainCell(v));
      if (!positions) {
        if (!firstFilled && cells.some((c) => String(c ?? '').trim() !== '')) firstFilled = cells;
        const found = columnPositions(cells.map((c) => String(c ?? '')));
        rowsBeforeHeader += 1;
        if (found) {
          positions = found.map((p) => p + 1);
        } else if (rowsBeforeHeader >= HEADER_SEARCH_ROWS) {
          throw missingColumnsError(firstFilled || []);
        }
        continue;
      }
      if (cells.every((c) => String(c ?? '').trim() === '')) continue;
      buffer.push(Object.fromEntries(COLUMNS.map((c, k) => [c, plainCell(row.values[positions[k]])])));
      if (buffer.length >= CHUNK_ROWS) { yield buffer; buffer = []; }
    }
    if (!positions) throw missingColumnsError(firstFilled || []);
    if (buffer.length) yield buffer;

}

// ---------- cleaning ----------

const text = (v) => (v === null || v === undefined ? '' : String(v)).trim();

function toNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && v.trim() !== '') {
    // European files write 2,55 for 2.55 (a comma with no full stop)
    const text = v.trim();
    return Number((text.includes('.') ? text : text.replace(',', '.')));
  }
  return NaN;
}

// Customer IDs: "17850", 17850 and "17850.0" all become "17850".
function customerText(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isNaN(v) ? null : String(v);
  const s = String(v).trim();
  if (s === '') return null;
  const n = Number(s);
  return !Number.isNaN(n) && Number.isInteger(n) ? String(n) : s;
}

// Excel date serial (days since 1899-12-30) or a text date -> UTC milliseconds, to the second.
function checkedDate(y, m, d, h, min, sec) {
  const ms = Date.UTC(y, m, d, h, min, sec);
  const dt = new Date(ms);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m && dt.getUTCDate() === d
    && h < 24 && min < 60 && sec < 60 ? ms : NaN;
}

function toDateMs(v) {
  if (v instanceof Date) return Math.round(v.getTime() / 1000) * 1000;
  if (typeof v === 'number') {
    return Number.isFinite(v) ? Math.round((v - 25569) * 86400) * 1000 : NaN;
  }
  const s = String(v ?? '').trim();
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) {
    return checkedDate(+m[3], +m[1] - 1, +m[2], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  }
  m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?Z?$/.exec(s);
  if (m) {
    return checkedDate(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  }
  return NaN;
}

// Monday 00:00 UTC of the week containing ms (weeks start on Monday).
function weekStart(ms) {
  const d = new Date(ms);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return midnight - ((d.getUTCDay() + 6) % 7) * DAY_MS;
}

// Same rules as scripts/retrain.py: valid rows, product codes only, weeks starting on Monday.
function clean(rows) {
  const out = [];
  for (const r of rows) {
    const invoice = text(r.InvoiceNo);
    const code = text(r.StockCode).toUpperCase();
    const date = toDateMs(r.InvoiceDate);
    const quantity = toNumber(r.Quantity);
    const unitPrice = toNumber(r.UnitPrice);
    if (!invoice || !code || !Number.isFinite(new Date(date).getTime()) || !Number.isFinite(quantity) || !Number.isFinite(unitPrice)) continue;
    if (!isProduct(code)) continue;
    out.push({
      invoice,
      code,
      description: r.Description === null || r.Description === undefined ? '' : String(r.Description),
      quantity,
      unitPrice,
      date,
      week: weekStart(date),
      customer: customerText(r.CustomerID),
      country: r.Country === null || r.Country === undefined ? '' : String(r.Country),
    });
  }
  return out;
}

// ---------- sales lines table ----------

async function existingLines(keys) {
  const found = new Map();
  for (let start = 0; start < keys.length; start += 500) {
    const chunk = keys.slice(start, start + 500);
    const placeholders = chunk.map(() => '(?, ?, ?)').join(', ');
    const params = chunk.flatMap((k) => [k.invoice, k.code, new Date(k.date)]);
    const rows = await db.run(
      'SELECT invoice_no, stock_code, invoice_date, description, quantity, unit_price, customer_id, country, week '
      + `FROM sales_lines WHERE (invoice_no, stock_code, invoice_date) IN (${placeholders})`, params);
    for (const r of rows) {
      found.set(KEY(r.invoice_no, r.stock_code, r.invoice_date.getTime()), {
        description: r.description, quantity: Number(r.quantity), unitPrice: Number(r.unit_price),
        customer: r.customer_id, country: r.country, week: r.week.getTime(),
      });
    }
  }
  return found;
}

// Adds new lines and updates changed ones. Returns { added, updated }.
async function storeLines(rows) {
  if (!rows.length) return { added: 0, updated: 0 };
  // Same invoice, product and date: last line wins
  const unique = new Map();
  for (const r of rows) unique.set(KEY(r.invoice, r.code, r.date), r);
  const list = [...unique.values()];
  let added = 0;
  let updated = 0;
  for (let start = 0; start < list.length; start += BATCH) {
    const part = list.slice(start, start + BATCH);
    const keys = part.map((r) => ({ invoice: r.invoice, code: r.code, date: r.date }));
    const existing = await existingLines(keys);
    const inserts = [];
    const updates = [];
    for (const r of part) {
      const values = {
        description: r.description, quantity: r.quantity, unitPrice: r.unitPrice,
        customer: r.customer, country: r.country || null, week: r.week,
      };
      const key = KEY(r.invoice, r.code, r.date);
      const old = existing.get(key);
      if (!old) {
        inserts.push([r.invoice, r.code, new Date(r.date), values.description, values.quantity, values.unitPrice,
          values.customer, values.country, new Date(values.week)]);
      } else if (old.description !== values.description || old.quantity !== values.quantity
        || old.unitPrice !== values.unitPrice || old.customer !== values.customer
        || old.country !== values.country || old.week !== values.week) {
        updates.push([values.description, values.quantity, values.unitPrice, values.customer, values.country,
          new Date(values.week), r.invoice, r.code, new Date(r.date)]);
      }
    }
    await db.transaction(async (conn) => {
      if (inserts.length) {
        await conn.query('INSERT INTO sales_lines (invoice_no, stock_code, invoice_date, description, quantity, '
          + 'unit_price, customer_id, country, week) VALUES ?', [inserts]);
      }
      for (const u of updates) {
        await conn.query('UPDATE sales_lines SET description = ?, quantity = ?, unit_price = ?, customer_id = ?, '
          + 'country = ?, week = ? WHERE invoice_no = ? AND stock_code = ? AND invoice_date = ?', u);
      }
    });
    added += inserts.length;
    updated += updates.length;
  }
  return { added, updated };
}

function originalLoaded() {
  return markerSet();
}

async function markerSet() {
  const rows = await db.run('SELECT v FROM app_state WHERE k = ?', [LOADED_MARKER]);
  return rows.length > 0;
}

async function setMarker() {
  await db.execute("REPLACE INTO app_state (k, v) VALUES (?, '1')", [LOADED_MARKER]);
}

// Load the original Online Retail file once. Safe to repeat: existing lines are only updated if they changed.
async function ensureOriginal(progress) {
  if ((await markerSet()) || !fs.existsSync(ORIGINAL_XLSX)) return;
  progress('First update: loading the original Online Retail data (this takes a while)...');
  let added = 0;
  let number = 0;
  for await (const chunk of readChunks(ORIGINAL_XLSX)) {
    const result = await storeLines(clean(chunk));
    added += result.added;
    number += 1;
    progress(`Loading the original data... part ${number}`);
  }
  progress(`Original data loaded: ${fmt(added)} new rows.`);
  await setMarker();
}

function weeklyFromSales(lines) {
  const groups = new Map();
  for (const l of lines) {
    if (!(l.unitPrice > 0) || !(l.quantity > 0 || (l.quantity < 0 && /^C/i.test(l.invoice)))) continue;
    const key = `${l.code}\u0001${l.week}`;
    if (!groups.has(key)) groups.set(key, { StockCode: l.code, Week: l.week, Quantity: 0, priceSum: 0, n: 0 });
    const g = groups.get(key);
    g.Quantity += l.quantity;
    if (l.quantity > 0) {
      g.priceSum += l.unitPrice;
      g.n += 1;
    }
  }
  return [...groups.values()].filter(g => g.Quantity > 0).map((g) => ({
    StockCode: g.StockCode, Week: g.Week, Quantity: g.Quantity, UnitPrice: g.priceSum / g.n,
  }));
}

// One row per product per week over the last 5 years, including weeks without sales (demand 0).
// Prices carry forward, then backward, within each product.
function buildWeeklyTable(weekly) {

  if (!weekly.length) return [];
  const lastWeek = maxOf(weekly, (w) => w.Week);
  const firstWeek = Math.max(minOf(weekly, (w) => w.Week), lastWeek - (WINDOW_WEEKS - 1) * 7 * DAY_MS);
  weekly = weekly.filter(w => w.Week >= firstWeek);
  const codes = [...new Set(weekly.map(w => w.StockCode))].sort();
  const weeks = [];
  for (let w = firstWeek; w <= lastWeek; w += 7 * DAY_MS) weeks.push(w);
  const byKey = new Map(weekly.map((w) => [`${w.StockCode}\u0001${w.Week}`, w]));

  const table = [];
  for (const code of codes) {
    const demand = weeks.map((w) => byKey.get(`${code}\u0001${w}`)?.Quantity ?? 0);
    const price = weeks.map((w) => byKey.get(`${code}\u0001${w}`)?.UnitPrice ?? NaN);
    for (let i = 1; i < price.length; i++) if (Number.isNaN(price[i])) price[i] = price[i - 1];
    for (let i = price.length - 2; i >= 0; i--) if (Number.isNaN(price[i])) price[i] = price[i + 1];
    weeks.forEach((w, i) => table.push({ StockCode: code, Week: w, Demand: demand[i], UnitPrice: price[i] }));
  }
  return table;
}

async function writeProducts(codes, names) {
  const existing = new Set((await db.run('SELECT code FROM products')).map((r) => r.code));
  const productRows = [];
  const wordRows = [];
  for (const code of codes) {
    const name = names.get(code) ?? code;
    const lower = name.toLowerCase();
    productRows.push([code, name, code.toLowerCase(), lower]);
    const words = [...new Set(lower.split(/[^a-z0-9]+/).filter(Boolean))].sort();
    for (const w of words) wordRows.push([code, w]);
  }
  const pool = db.getPool();
  await pool.query('DROP TABLE IF EXISTS products_new');
  await pool.query('DROP TABLE IF EXISTS product_words_new');
  await pool.query('CREATE TABLE products_new LIKE products');
  await pool.query('CREATE TABLE product_words_new LIKE product_words');
  for (let s = 0; s < productRows.length; s += BATCH) {
    await pool.query('INSERT INTO products_new (code, name, lower_code, lower_name) VALUES ?', [productRows.slice(s, s + BATCH)]);
  }
  for (let s = 0; s < wordRows.length; s += BATCH) {
    await pool.query('INSERT INTO product_words_new (code, word) VALUES ?', [wordRows.slice(s, s + BATCH)]);
  }
  await pool.query('RENAME TABLE products TO products_old, products_new TO products, '
    + 'product_words TO product_words_old, product_words_new TO product_words');
  await pool.query('DROP TABLE products_old');
  await pool.query('DROP TABLE product_words_old');
  return codes.filter((c) => !existing.has(c));
}

async function writeWeeklySales(table) {
  const pool = db.getPool();
  await pool.query('DROP TABLE IF EXISTS weekly_sales_new');
  await pool.query('CREATE TABLE weekly_sales_new LIKE weekly_sales');
  for (let s = 0; s < table.length; s += BATCH) {
    const part = table.slice(s, s + BATCH).map((r) => [r.StockCode, new Date(r.Week), r.Demand, r.UnitPrice]);
    await pool.query('INSERT INTO weekly_sales_new (stock_code, week, demand, unit_price) VALUES ?', [part]);
  }
  await pool.query('RENAME TABLE weekly_sales TO weekly_sales_old, weekly_sales_new TO weekly_sales');
  await pool.query('DROP TABLE weekly_sales_old');
}

async function namesFromDb() {
  const rows = await db.run(
    'SELECT stock_code, description, COUNT(*) AS n FROM sales_lines GROUP BY stock_code, description');
  const best = new Map();
  for (const r of rows) {
    const description = (r.description ?? '').trim();
    if (description === '') continue;
    const n = Number(r.n);
    const current = best.get(r.stock_code);
    if (!current || n > current.n) best.set(r.stock_code, { name: description, n });
  }
  return new Map([...best].map(([code, v]) => [code, v.name]));
}

async function persistModel(model, metrics) {
  await db.execute('REPLACE INTO model (id, features, baseline, trees) VALUES (1, ?, ?, ?)',
    [JSON.stringify(model.features), model.baseline, JSON.stringify(model.trees)]);
  await db.execute('REPLACE INTO metrics (id, data) VALUES (1, ?)', [JSON.stringify(metrics)]);
  store.clearModelCache();
}

// Rebuild products, weekly sales and the model from the sales lines in the database.
async function rebuildAndTrain(progress, source = 'Uploaded sales') {
  await ensureOriginal(progress);
  if (!(await markerSet())) throw new Error(NOT_LOADED_MESSAGE);
  progress({ step: 4, fraction: 0, message: 'Adding up weekly sales in the database...' });
  const raw = (await db.run(
    `SELECT stock_code, week, SUM(quantity) AS quantity,
            AVG(CASE WHEN quantity > 0 THEN unit_price END) AS unit_price
       FROM sales_lines WHERE unit_price > 0 AND (quantity > 0 OR invoice_no LIKE 'C%')
       GROUP BY stock_code, week HAVING SUM(quantity) > 0`))
    .map((r) => ({ code: r.stock_code, week: r.week.getTime(), quantity: Number(r.quantity), unitPrice: Number(r.unit_price) }));
  if (!raw.length) throw new Error('There is no sales data in the database. Upload a file first.');

  progress({ fraction: 0.25 });
  const weekly = raw.map((r) => ({ StockCode: r.code, Week: r.week, Quantity: r.quantity, UnitPrice: r.unitPrice }));
  const table = buildWeeklyTable(weekly);
  // Products whose sales are all older than the training window have no price in it.
  const priceSums = new Map();
  for (const r of raw) {
    const s = priceSums.get(r.code) || { sum: 0, n: 0 };
    s.sum += r.unitPrice; s.n += 1;
    priceSums.set(r.code, s);
  }
  for (const row of table) {
    if (Number.isNaN(row.UnitPrice)) {
      const s = priceSums.get(row.StockCode);
      row.UnitPrice = s ? s.sum / s.n : 0;
    }
  }
  const names = await namesFromDb();
  const codes = [...new Set(table.map((r) => r.StockCode))].sort();

  progress({ step: 5, fraction: 0, message: 'Training the model (this can take a few minutes)...' });
  const trained = await trainInWorker(table, (fraction) => progress({ fraction }));
  progress({ message: `Saving ${fmt(codes.length)} products...`, fraction: 1 });
  const newProducts = await writeProducts(codes, names);
  progress({ message: 'Saving weekly sales...', fraction: 1 });
  await writeWeeklySales(table);

  const now = new Date();
  const metrics = {
    source,
    evaluation: trained.evaluation,
    trained_at: now.toISOString(),
    cleaned_rows: Number((await db.run('SELECT COUNT(*) AS n FROM sales_lines'))[0]?.n ?? 0),
    trees: trained.model.trees.length,
    mae_model: round2(trained.mae),
    mae_4week_average: round2(trained.baselineMae),
    test_weeks: 8,
    data_from: msToDate(minOf(table, (r) => r.Week)),
    data_to: msToDate(maxOf(table, (r) => r.Week)),
    products: codes.length,
    products_named: codes.filter((c) => names.get(c)).length,
    trained_on: now.toISOString().slice(0, 10),
  };
  const previous = await store.getMetrics();
  metrics.history = previous ? [require('./model-training').summarizeRun(previous), ...(previous.history || [])] : [];
  await persistModel(trained.model, metrics);
  return { metrics, total_products: codes.length, new_products: newProducts.length };
}

// Smallest / largest value of a field. (Math.min(...array) fails on large arrays.)
function minOf(items, pick) {
  let best = Infinity;
  for (const item of items) best = Math.min(best, pick(item));
  return best;
}
function maxOf(items, pick) {
  let best = -Infinity;
  for (const item of items) best = Math.max(best, pick(item));
  return best;
}

// Runs the training in a worker thread, so the server keeps answering progress checks meanwhile.
function trainInWorker(table, onProgress = () => {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'train-worker.js'));
    worker.on('message', (msg) => {
      if (msg.type === 'progress') {
        onProgress(msg.fraction);
        return;
      }
      worker.terminate();
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error));
    });
    worker.once('error', (err) => {
      worker.terminate();
      reject(err);
    });
    worker.postMessage(table);
  });
}

function round2(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

// ---------- jobs ----------

// Rough number of data rows in an .xlsx file, from its size (about 44 bytes per row in Online Retail).
const XLSX_BYTES_PER_ROW = 44;

async function countCsvRows(file) {
  const text = fs.readFileSync(file, 'utf8');
  return Math.max(1, text.split(/\r?\n/).filter((l) => l.trim() !== '').length - 1);
}

function validateTimeline(latest, incoming) {
  const weeks = [...incoming].sort((a,b) => a-b);
  if (!weeks.length) throw new Error('Include at least one positive sale with a valid date and price.');
  const end = weeks.at(-1);
  if (latest != null && end < latest - (WINDOW_WEEKS - 1) * 7 * DAY_MS)
    throw new Error('All sales are older than the five-year training window.');
  if (latest != null && end > latest + 7 * DAY_MS) {
    const after = weeks.filter(w => w > latest);
    const gap = after.some((w,i) => w - (i ? after[i-1] : latest) > 7 * DAY_MS);
    if (gap && !Array.from({length: 17}, (_,i) => incoming.has(end - i * 7 * DAY_MS)).every(Boolean))
      throw new Error('Gap in weekly history. Continue from ' + msToDate(latest + 7 * DAY_MS)
        + ' or upload at least 17 consecutive weeks ending with the latest week.');
  }
}

async function runUpload(file, fileName, progress) {
  await db.applySchema();
  progress({ step: 2, fraction: 0, message: 'Checking the required columns...' });
  await ensureOriginal(progress);

  // Validate the whole file before changing any invoice. A single distant date
  // must not push the catalogue outside the rolling window.
  const [latest] = await db.run('SELECT MAX(week) AS newest FROM sales_lines WHERE quantity > 0 AND unit_price > 0');
  const incoming = new Set();
  for await (const chunk of readChunks(file)) {
    for (const r of clean(chunk)) if (r.quantity > 0 && r.unitPrice > 0) incoming.add(r.week);
  }
  validateTimeline(latest?.newest?.getTime(), incoming);
  const expectedRows = file.toLowerCase().endsWith('.csv')
    ? await countCsvRows(file)
    : Math.max(1, Math.round(fs.statSync(file).size / XLSX_BYTES_PER_ROW));

  let rowsInFile = 0;
  let rowsSeen = 0;
  let addedTotal = 0;
  let updatedTotal = 0;
  let number = 0;
  for await (const chunk of readChunks(file)) {
    if (number === 0) progress({ step: 2, fraction: 1, message: 'Columns checked. Reading the rows...' });
    const cleaned = clean(chunk);
    rowsInFile += cleaned.length;
    rowsSeen += chunk.length;
    const { added, updated } = await storeLines(cleaned);
    addedTotal += added;
    updatedTotal += updated;
    number += 1;
    progress({
      step: 3,
      fraction: Math.min(0.98, rowsSeen / expectedRows),
      message: `Adding and updating rows... part ${number}, ${fmt(rowsInFile)} valid rows read`,
    });
  }
  if (rowsInFile === 0) {
    throw new Error('No valid product rows were found. Check the StockCode, InvoiceDate, Quantity and UnitPrice columns.');
  }
  if (rowsInFile >= FULL_DATA_MIN_ROWS) await setMarker();
  progress({
    step: 3,
    fraction: 1,
    message: `${fmt(addedTotal)} new rows added, ${fmt(updatedTotal)} rows updated, `
      + `${fmt(rowsInFile - addedTotal - updatedTotal)} unchanged rows skipped.`,
  });


  const trained = await rebuildAndTrain(progress, fileName);
  return {
    kind: 'upload',
    file_name: fileName,
    rows_in_file: rowsInFile,
    rows_added: addedTotal,
    rows_updated: updatedTotal,
    duplicates_skipped: rowsInFile - addedTotal - updatedTotal,
    new_products: trained.new_products,
    total_products: trained.total_products,
    mae_model: trained.metrics.mae_model,
  };
}

async function runRebuild(progress) {
  progress('Rebuilding the products, sales and model...');
  const trained = await rebuildAndTrain(progress);
  return { kind: 'cleanup', total_products: trained.total_products, mae_model: trained.metrics.mae_model };
}

async function runRetrainAfterDelete(code, name, progress) {
  progress('Retraining the model without this product...');
  const trained = await rebuildAndTrain(progress, 'Product removal');
  return {
    kind: 'delete', deleted_code: code, deleted_name: name,
    total_products: trained.total_products, mae_model: trained.metrics.mae_model,
  };
}

module.exports = {
  NOT_LOADED_MESSAGE, readChunks, clean, storeLines, weeklyFromSales, buildWeeklyTable,
  trainModel, trainInWorker, originalLoaded, runUpload, runRebuild, runRetrainAfterDelete, rebuildAndTrain, ensureOriginal,
  validateTimeline, parseCsv, toDateMs, weekStart, median,
};
