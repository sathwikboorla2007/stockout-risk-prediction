'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Excel = require('exceljs');
const db = require('../src/db');
const { app } = require('../src/app');
const { buildWeeklyTable, validateTimeline, toDateMs } = require('../src/training');
const { sparseWeeks } = require('../src/coverage');
const { forecastStockout, DAY_MS } = require('../src/forecast');
const W = DAY_MS * 7;

test('five-year cutoff removes old-only codes and keeps exactly 260 Mondays', () => {
  const row = (StockCode, Week) => ({ StockCode, Week, Quantity: 22, UnitPrice: 5 });
  const table = buildWeeklyTable([row('old', 0), row('A', W), row('A', 260*W)]);
  assert.equal(table.length, 260);
  assert.equal(table[0].Week, W);
  assert.equal(table.at(-1).Demand, 22);
  assert.ok(table.every(r => r.StockCode === 'A'));
});

test('reject impossible dates and isolated distant uploads before invoice writes', () => {
  assert.ok(Number.isNaN(toDateMs('2025-02-29')));
  assert.throws(() => validateTimeline(0, new Set([900*W])), /Gap/);
  assert.doesNotThrow(() => validateTimeline(0, new Set([W])));
});

test('thin catalogue update preserves true zero sales and uses the trained model on complete weeks', () => {
  const rows = [2,3,4,5,10,0,30,40,0].map((demand,i) => ({ demand, week:i*W, unit_price:3 }));
  const sparse = sparseWeeks(rows.map((r,i) => [r.week,i===8 ? 1 : 200]));
  const result = forecastStockout(new Map([['A',rows]]), { sparse, baseline: 12.6, features: ['lag_1'], trees: [] }, 'A', 5);
  assert.equal(result.data.features.lag_1,40);
  assert.equal(result.data.features.rolling_mean_4,20);
  assert.equal(result.data.predicted_demand,13);
  assert.equal(result.data.risk,'HIGH RISK');
});

test('chunk upload, Excel replay and CSV correction retrain via worker with isolated storage', async t => {
  const lines = [];
  let names, history, model, metrics;
  db.applySchema = async () => {};
  db.run = async sql => {
    if (sql.includes('FROM metrics')) return metrics ? [{ data: metrics }] : [];
    if (sql.startsWith('SELECT COUNT(*)')) return [{ n: lines.length }];
    if (sql.includes('app_state')) return [{v:1}];
    if (sql.includes('MAX(week)')) return [{newest:lines.at(-1)?.week}];
    if (sql.includes('FROM products')) return names || [];
    if (sql.includes('FROM sales_lines')) return lines;
    throw Error(sql);
  };
  db.execute = async (sql, params) => {
    if (sql.includes('INTO metrics')) metrics = JSON.parse(params[0]);
    if (sql.includes('INTO model')) model = JSON.parse(params[2]);
  };
  db.getPool = () => ({query: async (sql,params) => {
    if (sql.startsWith('INSERT INTO products_new')) names = params[0].map(([code,name]) => ({code,name}));
    if (sql.startsWith('INSERT INTO weekly_sales_new')) history = params[0];
  }});
  db.transaction = async fn => fn({query: async (sql,params) => {
    if (sql.startsWith('INSERT')) {
      for (const [invoice_no,stock_code,invoice_date,description,quantity,unit_price,customer_id,country,week] of params[0])
        lines.push({invoice_no,stock_code,invoice_date,description,quantity,unit_price,customer_id,country,week,n:1});
    } else lines.find(r => r.invoice_no===params[6]).quantity=params[1];
  }});
  const server = app.listen(0,'127.0.0.1');
  await require('node:events').once(server,'listening');
  t.after(() => server.close());
  const request = async (action,body) => {
    const response = await fetch('http://127.0.0.1:'+server.address().port+'/upload/'+action,
      body && {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.ok(response.ok);
    return response.json();
  };
  const upload = async (file_name,bytes) => {
    const {upload_id} = await request('start',{file_name});
    for (const [index,part] of [bytes.subarray(0,50),bytes.subarray(50)].entries())
      await request('chunk',{upload_id,index,data_base64:part.toString('base64')});
    await request('finish',{upload_id});
    for (let i=0;i<500;i++) {
      const job = await request('status');
      if (job.status==='done') return job.result;
      assert.equal(job.status,'running',job.error);
      await new Promise(resolve => setTimeout(resolve,20));
    }
    assert.fail('Upload timed out');
  };
  const rows = ['InvoiceNo,StockCode,Description,Quantity,InvoiceDate,UnitPrice,CustomerID,Country'.split(',')];
  for (let i=0;i<22;i++) rows.push(['I'+i,'ABC','Blue mug',20+i,new Date(Date.UTC(2024,0,1)+i*W).toISOString().slice(0,10),3,123,'UK']);
  const csv = () => Buffer.from(rows.map(r => r.join(',')).join('\n'));
  assert.equal((await upload('first.csv',csv())).rows_added,22);
  assert.equal(names[0].name,'Blue mug');
  assert.equal(model.length,150);
  const book = new Excel.Workbook();
  book.addWorksheet('Sales').addRows(rows);
  assert.equal((await upload('again.xlsx',await book.xlsx.writeBuffer())).duplicates_skipped,22);
  rows.at(-1)[3]=75;
  assert.equal((await upload('change.csv',csv())).rows_updated,1);
  assert.equal(history.at(-1)[2],75);
  assert.equal(metrics.cleaned_rows,22);
  assert.equal(metrics.source,'change.csv');
  assert.deepEqual(metrics.history.map(r => r.source), ['again.xlsx','first.csv']);
  const { weekly, samples, splits } = metrics.evaluation;
  assert.equal(samples,8);
  assert.equal(weekly.length,8);
  assert.equal(weekly.at(-1).actual,75);
  assert.equal(Object.keys(splits).length,10);
  for (const [key, field] of [['model','predicted'],['baseline','baseline']]) {
    const mean = weekly.reduce((s,r) => s+r.actual,0)/samples;
    const total = weekly.reduce((s,r) => s+(r.actual-mean)**2,0);
    const sum = weekly.reduce((s,r) => s+(r.actual-r[field])**2,0);
    assert.equal(metrics.evaluation[key].rmse,Math.sqrt(sum/samples));
    assert.equal(metrics.evaluation[key].r2,1-sum/total);
  }
});
