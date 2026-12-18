'use strict';
// Express server for the Stockout Risk Predictor. Every web address the dashboard uses is here.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const db = require('./db');
const store = require('./store');
const forecasts = require('./forecasts');
const jobs = require('./jobs');
const { PUBLIC_DIR } = require('./config');
const { forecastStockout, msToDate } = require('./forecast');
const { getGemini } = require('./gemini');
const { MockStockProvider, createProvider } = require('./stock');
const training = require('./training');

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const provider = createProvider();
jobs.addFinishHook(forecasts.reset); // new data means new forecasts
const pendingUploads = new Map(); // uploads being received in pieces

const app = express();
app.use(express.json({ limit: '40mb' }));

// A real calendar date in YYYY-MM-DD form. An impossible date such as 2011-13-99 must be
// rejected: MySQL treats it as earlier than every row, so a delete "after" it removes everything.
function isRealDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

const log = (...args) => console.log(new Date().toISOString(), ...args);
const sendError = (res, status, body) => res.status(status).json(body);
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Number from a request value; NaN when missing or not a number (like the Python version).
function toNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return NaN;
  return typeof value === 'string' ? Number(value.trim()) : Number(value);
}

async function prepareStock() {
  if (provider instanceof MockStockProvider) await forecasts.allForecasts(provider);
}

// ---------- products and forecasts ----------

app.get('/products', asyncRoute(async (req, res) => {
  res.json({ products: await store.searchProductsDb(String(req.query.q ?? ''), 10) });
}));

app.get('/forecasts', asyncRoute(async (req, res) => {
  const items = await forecasts.allForecasts(provider);
  let live = {};
  try {
    await prepareStock();
    live = await provider.getStockLevels(items.map((f) => f.code));
  } catch (err) {
    log('Failed to fetch live stock:', err.message);
  }
  const enriched = items.map((f) => ({
    ...f,
    live_stock: live[f.code] ?? null,
    stock_source: Object.prototype.hasOwnProperty.call(live, f.code) ? 'live' : 'none',
  }));
  res.json({ forecasts: enriched, simulated: provider instanceof MockStockProvider });
}));

app.get('/history/:product', asyncRoute(async (req, res) => {
  const code = await store.findCode(req.params.product);
  if (!code) return sendError(res, 404, { error: `No history for product "${req.params.product}".` });
  const rows = await store.getHistoryRows(code);
  const model = await store.getModel();
  const result = forecastStockout(new Map([[code, rows]]), model, code, 0);
  res.json({
    code,
    name: await store.getProductName(code),
    weeks: rows.map((r) => ({ week: msToDate(r.week), partial: model.sparse.has(r.week), demand: r.demand, unit_price: r.unit_price })),
    forecast: result.ok ? { next_week: result.data.next_week, predicted_demand: result.data.predicted_demand } : null,
  });
}));

app.get('/metrics', asyncRoute(async (req, res) => {
  const data = await store.getMetrics();
  if (!data) return sendError(res, 404, { error: 'Metrics not found in database. Run: npm run seed' });
  const trend = await db.run('SELECT week, SUM(demand) AS units FROM weekly_sales GROUP BY week ORDER BY week');
  const model = await store.getModel();
  res.json({ ...data, splits: require('./model-training').splitCounts(model.trees),
    trend: trend.map(r => ({ week: msToDate(r.week), actual: Number(r.units), partial: model.sparse.has(r.week.getTime()) })) });
}));

app.post('/reports/high-risk.xlsx', asyncRoute(async (req, res) => {
  const forecastsByCode = new Map((await forecasts.allForecasts(provider)).map(f => [f.code, f]));
  const rows = req.body?.rows;
  if (!Array.isArray(rows) || !rows.length || rows.length > forecastsByCode.size)
    return sendError(res, 400, { error: 'Choose at least one high-risk product.' });
  const Excel = require('exceljs');
  const book = new Excel.Workbook();
  const sheet = book.addWorksheet('High risk', { views: [{ state: 'frozen', ySplit: 1 }] });
  const metrics = await store.getMetrics();
  sheet.columns = ['Product code','Product','Week starting','Forecast','Stock','Shortage','Suggested order','Stock source']
    .map((header, i) => ({ header, width: [20,48,20,16,14,16,22,20][i] }));
  for (const row of rows) {
    const f = forecastsByCode.get(row?.code);
    if (!f || !Number.isSafeInteger(row.stock) || row.stock < 0 || row.stock >= f.predicted_demand)
      return sendError(res, 409, { error: 'Refresh the dashboard before exporting.' });
    const shortage = f.predicted_demand - row.stock;
    sheet.addRow([f.code, f.name, new Date(f.next_week), f.predicted_demand, row.stock,
      shortage, Math.round(shortage + metrics.mae_model), row.manual ? 'Manual' : provider instanceof MockStockProvider ? 'Simulated' : 'Warehouse']);
  }
  sheet.getColumn(3).numFmt = 'yyyy-mm-dd';
  sheet.autoFilter = 'A1:H' + sheet.rowCount;
  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2853CE' } };
  res.attachment('high-risk.xlsx').send(Buffer.from(await book.xlsx.writeBuffer()));
}));

app.get('/health', asyncRoute(async (req, res) => {
  res.json({ status: 'ok', database: 'connected', products: await store.countProducts() });
}));

// ---------- stock ----------

app.get('/stock/health', asyncRoute(async (req, res) => {
  res.json(await provider.healthCheck());
}));

app.get('/stock/bulk', asyncRoute(async (req, res) => {
  try {
    const codesParam = String(req.query.codes ?? '');
    const wanted = codesParam
      ? codesParam.split(',').map((c) => c.trim().toUpperCase()).filter(Boolean)
      : (await forecasts.allForecasts(provider)).map((f) => f.code);
    await prepareStock();
    const levels = await provider.getStockLevels(wanted);
    res.json({ stock: levels, source: 'live', count: Object.keys(levels).length });
  } catch (err) {
    log('Bulk stock fetch error:', err.message);
    sendError(res, 502, { error: 'Failed to fetch stock from provider', detail: err.message });
  }
}));

app.get('/stock/:product', asyncRoute(async (req, res) => {
  const code = await store.findCode(req.params.product);
  if (!code) return sendError(res, 404, { error: `No such product: ${req.params.product}` });
  try {
    await prepareStock();
    res.json({ code, stock: await provider.getStockLevel(code), source: 'live' });
  } catch (err) {
    log('Stock fetch error:', err.message);
    sendError(res, 502, { error: 'Failed to fetch stock from provider', detail: err.message });
  }
}));

// ---------- AI explanation ----------

app.get('/gemini/health', asyncRoute(async (req, res) => {
  res.json(await getGemini().healthCheck());
}));

app.post('/explain', asyncRoute(async (req, res) => {
  const body = req.body || {};
  let product = body.product;
  const { forecast, features, history } = body;
  const historyRows = history;
  if (!product || !forecast || !features || !historyRows || (Array.isArray(historyRows) && historyRows.length === 0)) {
    return sendError(res, 400, { error: 'Missing required fields: product, forecast, features, history' });
  }
  if (typeof product === 'object') product = product.code || product.stock_code || product;
  const typed = String(product);
  const resolved = await store.resolveProductDb(typed);
  if (resolved.status !== 'found') return sendError(res, 404, { error: `Product not found: ${typed}` });
  const code = resolved.code;
  const explanation = await getGemini().generateExplanation({
    productName: (await store.getProductName(code)) || code,
    code,
    predictedDemand: Number(forecast.predicted_demand || 0),
    currentStock: forecast.current_stock ?? 0,
    risk: forecast.risk || 'UNKNOWN',
    features,
    history: historyRows,
    nextWeek: forecast.next_week || 'unknown',
  });
  res.json({ explanation });
}));

// ---------- prediction for one product ----------

app.post('/predict', asyncRoute(async (req, res) => {
  const body = req.body || {};
  const rawProduct = body.product !== undefined && body.product !== null ? body.product : body.stock_code;
  const productText = (typeof rawProduct === 'string' || (typeof rawProduct === 'number' && !Number.isNaN(rawProduct)))
    ? String(rawProduct).trim() : '';
  let rawStock = body.current_stock;
  if (typeof rawStock === 'string') rawStock = rawStock.trim();
  const hasExplicit = rawStock !== undefined && rawStock !== null && rawStock !== '';
  let current = hasExplicit ? toNumber(rawStock) : NaN;
  let stockSource = 'manual';

  if (!productText) return sendError(res, 400, { error: 'Please enter a product name or code.' });
  const resolved = await store.resolveProductDb(productText);
  if (resolved.status === 'not_found') {
    return sendError(res, 404, { error: `No product matches "${productText}".` });
  }
  if (resolved.status === 'ambiguous') {
    return sendError(res, 409, { error: 'More than one product matches. Please pick one.', matches: resolved.matches });
  }
  const code = resolved.code;

  if (hasExplicit && (!Number.isInteger(current) || current < 0))
    return sendError(res, 400, { error: 'Enter stock as a whole number of units.' });
  if (!hasExplicit) {
    try {
      await prepareStock();
      current = Number(await provider.getStockLevel(code));
      if (!Number.isFinite(current)) throw new Error('the stock provider returned no value');
      stockSource = provider instanceof MockStockProvider ? 'demo' : 'live';
    } catch (err) {
      return sendError(res, 502, { error: 'Stock unavailable. Enter current stock to predict.' });
    }
  }

  const rows = await store.getHistoryRows(code);
  const model = await store.getModel();
  const result = forecastStockout(new Map(rows.length ? [[code, rows]] : []), model, code, current);
  if (!result.ok) return sendError(res, 404, { error: result.error });

  const name = await store.getProductName(code);
  res.json({ ...result.data, product_name: name, stock_source: stockSource });
}));

// ---------- add data and retrain ----------

app.post('/upload', (req, res) => {
  const body = req.body || {};
  const fileName = path.basename(String(body.file_name || ''));
  const ext = path.extname(fileName).toLowerCase();
  if (!['.xlsx', '.csv'].includes(ext)) return sendError(res, 400, { error: 'Please choose an .xlsx or .csv file.' });
  const data = Buffer.from(String(body.data_base64 || ''), 'base64');
  if (!data.length) return sendError(res, 400, { error: 'The file is empty.' });
  if (data.length > MAX_UPLOAD_BYTES) return sendError(res, 413, { error: 'The file is larger than 25 MB.' });
  if (jobs.isRunning()) return sendError(res, 409, { error: 'An update is already running. Please wait for it to finish.' });
  const tmp = path.join(os.tmpdir(), `upload-${crypto.randomUUID()}${ext}`);
  fs.writeFileSync(tmp, data);
  jobs.start('upload', fileName, uploadTask, tmp, fileName);
  res.status(202).json({ status: 'running' });
});

async function uploadTask(file, fileName, progress) {
  try {
    return await training.runUpload(file, fileName, progress);
  } finally {
    fs.rm(file, { force: true }, () => {});
  }
}

app.post('/upload/start', (req, res) => {
  const body = req.body || {};
  const fileName = path.basename(String(body.file_name || ''));
  const ext = path.extname(fileName).toLowerCase();
  if (!['.xlsx', '.csv'].includes(ext)) return sendError(res, 400, { error: 'Please choose an .xlsx or .csv file.' });
  if (jobs.isRunning()) return sendError(res, 409, { error: 'An update is already running. Please wait for it to finish.' });
  const tmp = path.join(os.tmpdir(), `upload-${crypto.randomUUID()}${ext}`);
  fs.writeFileSync(tmp, Buffer.alloc(0));
  const uploadId = crypto.randomUUID().replace(/-/g, '');
  pendingUploads.set(uploadId, { path: tmp, name: fileName, next: 0, size: 0 });
  res.json({ upload_id: uploadId });
});

app.post('/upload/chunk', (req, res) => {
  const body = req.body || {};
  const id = String(body.upload_id || '');
  const pending = pendingUploads.get(id);
  if (!pending) return sendError(res, 404, { error: 'The upload was not found. Please start again.' });
  if (Number(body.index ?? -1) !== pending.next) {
    return sendError(res, 409, { error: 'The upload arrived out of order. Please start again.' });
  }
  const data = Buffer.from(String(body.data_base64 || ''), 'base64');
  pending.size += data.length;
  if (pending.size > MAX_UPLOAD_BYTES) {
    pendingUploads.delete(id);
    fs.rm(pending.path, { force: true }, () => {});
    return sendError(res, 413, { error: 'The file is larger than 25 MB.' });
  }
  fs.appendFileSync(pending.path, data);
  pending.next += 1;
  res.json({ received: pending.size });
});

app.post('/upload/finish', (req, res) => {
  const id = String((req.body || {}).upload_id || '');
  const pending = pendingUploads.get(id);
  pendingUploads.delete(id);
  if (!pending) return sendError(res, 404, { error: 'The upload was not found. Please start again.' });
  if (pending.size === 0) {
    fs.rm(pending.path, { force: true }, () => {});
    return sendError(res, 400, { error: 'The file is empty.' });
  }
  if (jobs.isRunning()) {
    fs.rm(pending.path, { force: true }, () => {});
    return sendError(res, 409, { error: 'An update is already running. Please wait for it to finish.' });
  }
  jobs.start('upload', pending.name, uploadTask, pending.path, pending.name);
  res.status(202).json({ status: 'running' });
});

app.get('/upload/status', (req, res) => {
  res.json(jobs.status());
});

app.delete('/products/:product', asyncRoute(async (req, res) => {
  if (jobs.isRunning()) {
    return sendError(res, 409, { error: 'An update is already running. Wait for it to finish, then try again.' });
  }
  if (!(await training.originalLoaded())) return sendError(res, 409, { error: training.NOT_LOADED_MESSAGE });
  const product = req.params.product;
  const resolved = await store.resolveProductDb(product);
  if (resolved.status === 'not_found') return sendError(res, 404, { error: `No product matches "${product}".` });
  if (resolved.status === 'ambiguous') {
    return sendError(res, 409, { error: 'More than one product matches. Type the exact code.', matches: resolved.matches });
  }
  const code = resolved.code;
  const name = await store.getProductName(code);
  const removed = await store.deleteProduct(code);
  forecasts.reset();
  store.clearModelCache();
  jobs.start('delete', code, training.runRetrainAfterDelete, code, name);
  res.json({ deleted_code: code, deleted_name: name, sales_rows_removed: removed, status: 'retraining' });
}));

// Deletes every sales line dated after `date` (YYYY-MM-DD), then retrains the model.
// Use it to remove test rows that were added with later dates. Do not use it on real later data.
app.post('/admin/remove-data-after', asyncRoute(async (req, res) => {
  const date = String(req.query.date || '');
  if (!isRealDate(date)) {
    return sendError(res, 400, { error: 'Use a real date in the format YYYY-MM-DD, for example 2011-12-31.' });
  }
  if (jobs.isRunning()) {
    return sendError(res, 409, { error: 'An update is already running. Wait for it to finish, then try again.' });
  }
  if (!(await training.originalLoaded())) return sendError(res, 409, { error: training.NOT_LOADED_MESSAGE });
  const removed = await db.execute('DELETE FROM sales_lines WHERE week > ?', [`${date} 23:59:59`]);
  forecasts.reset();
  store.clearModelCache();
  jobs.start('cleanup', date, training.runRebuild);
  res.json({ sales_lines_removed: removed, status: 'rebuilding', keep_data_up_to: date });
}));

// The web page (dashboard), served after the API routes.
app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

// ---------- errors ----------

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err instanceof db.DatabaseNotConfigured) {
    return sendError(res, 503, {
      error: 'Database not available. Check the MYSQL_* settings in .env.', detail: err.message,
    });
  }
  if (err instanceof db.DatabaseError) {
    return sendError(res, 503, {
      error: 'Database not available. Check the MYSQL_* settings in .env.', detail: String(err.message).slice(0, 300),
    });
  }
  if (err.type === 'entity.parse.failed') return sendError(res, 400, { error: 'The request body is not valid JSON.' });
  if (err.type === 'entity.too.large') return sendError(res, 413, { error: 'The file is larger than 25 MB.' });
  log('Unexpected error:', err.message);
  return sendError(res, 500, { error: err.message || 'Something went wrong.' });
});

module.exports = { app, provider };
