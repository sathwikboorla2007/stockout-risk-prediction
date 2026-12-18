'use strict';

const overrides = new Map();
const themeButton = document.getElementById('theme');
function setTheme(dark) {
  document.documentElement.classList.toggle('dark', dark);
  themeButton.textContent = dark ? 'Light mode' : 'Dark mode';
}
try {
  setTheme(localStorage.getItem('theme') === 'dark');
  for (const [code, units] of JSON.parse(localStorage.getItem('inventoryOverrides') || '[]')) {
    if (Number.isSafeInteger(units) && units >= 0) overrides.set(code, units);
  }
} catch { /* browser storage may be disabled */ }
themeButton.onclick = () => {
  const dark = !document.documentElement.classList.contains('dark');
  setTheme(dark);
  try { localStorage.setItem('theme', dark ? 'dark' : 'light'); } catch { /* session only */ }
};

let editing;
document.getElementById('tableBody').addEventListener('click', event => {
  const button = event.target.closest('.stock-change');
  if (!button) return;
  editing = state.dashboard.find(r => r.code === button.dataset.code);
  $('stockProduct').textContent = editing.code + '  ' + (editing.name || '');
  $('stockUnits').value = editing.stock ?? '';
  $('undoStock').disabled = !overrides.has(editing.code);
  $('stockEditor').showModal();
  $('stockUnits').select();
});
function saveStock(units) {
  if (units === null) overrides.delete(editing.code);
  else overrides.set(editing.code, units);
  let message = units === null ? 'Original stock restored' : 'Stock saved in this browser';
  try { localStorage.setItem('inventoryOverrides', JSON.stringify([...overrides])); }
  catch { message = 'Stock changed for this session only'; }
  $('stockEditor').close();
  $('stockMessage').textContent = message + ' for ' + editing.code + '.';
  const wrap = $('tableBody').closest('.table-wrap');
  const scroll = wrap.scrollTop;
  state.dashboard = buildDashboard(state.forecasts);
  refreshDashboard();
  wrap.scrollTop = scroll;
  if ($('result').querySelector('.result-card')) {
    $('result').replaceChildren(el('p','message','Stock changed. Predict again to refresh your result.'));
  }
}
document.getElementById('stockForm').onsubmit = e => {
  e.preventDefault();
  saveStock($('stockUnits').valueAsNumber);
};
document.getElementById('undoStock').onclick = () => saveStock(null);
document.getElementById('cancelStock').onclick = () => $('stockEditor').close();

document.getElementById('downloadRisk').onclick = async () => {
  const rows = state.dashboard.filter(r => r.risk === 'HIGH')
    .map(r => ({ code: r.code, stock: r.stock, manual: overrides.has(r.code) }));
  $('downloadRisk').disabled = true;
  try {
    const res = await fetch('/reports/high-risk.xlsx', {
      method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({rows})
    });
    if (!res.ok) throw Error('Export failed. Refresh the dashboard and try again.');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(await res.blob());
    link.download = 'high-risk.xlsx';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    $('stockMessage').textContent = fmt(rows.length) + ' high-risk products exported.';
  } catch (error) { $('stockMessage').textContent = error.message; }
  finally { renderRisk(); }
};

function bar(label, count, total, text, color) {
  const line = el('div','meter');
  const track = el('div','track');
  const fill = el('div');
  fill.style.width = (total ? count / total * 100 : 0) + '%';
  fill.style.background = color;
  track.append(fill);
  line.append(el('span',null,label),track,el('strong',null,text));
  return line;
}
function renderRisk() {
  const dist = $('distribution');
  dist.replaceChildren();
  for (const [risk, label, color] of [['HIGH','High','--high'],['MEDIUM','Medium','--medium'],
    ['LOW','Low','--low'],[null,'No stock data','--muted']]) {
    const n = state.dashboard.filter(r => r.risk === risk).length;
    if (risk === 'HIGH') $('downloadRisk').disabled = !n;
    dist.append(bar(label,n,state.dashboard.length,fmt(n),'var(' + color + ')'));
  }
}

function reportTable(headings, rows) {
  const box = el('div','table-wrap');
  const table = el('table','table report-table');
  const head = table.createTHead().insertRow();
  headings.forEach(h => head.append(el('th',null,h)));
  const body = table.createTBody();
  rows.forEach(row => {
    const tr = body.insertRow();
    row.forEach(v => tr.append(el('td',null,v)));
  });
  box.append(table);
  return box;
}
function panel(title, note) {
  const p = el('section','insight');
  p.append(el('h2',null,title));
  if (note) p.append(el('p','note',note));
  return p;
}
function seriesChart(points, fields) {
  const box = el('div','series');
  if (!points.length) return el('p','note','No weekly sales available.');
  const svg = (tag, attrs) => {
    const x = document.createElementNS('http://www.w3.org/2000/svg',tag);
    Object.entries(attrs).forEach(([k,v])=>x.setAttribute(k,v));
    return x;
  };
  const graph = svg('svg',{viewBox:'0 0 540 145',role:'img','aria-label':fields.map(f=>f[1]).join(' and ')+' in units by week'});
  const max = Math.max(1,...points.flatMap(p=>fields.map(([key])=>p[key])));
  const x = i => 64 + i * 444 / Math.max(1,points.length-1);
  const y = v => 118 - v/max*103;
  for (const tick of [0,0.5,1]) {
    const value = tick*max;
    graph.append(svg('line',{x1:64,x2:508,y1:y(value),y2:y(value),stroke:'var(--border)'}));
    const label = svg('text',{x:57,y:y(value)+4,'text-anchor':'end'});
    label.textContent = fmt(value);
    graph.append(label);
  }
  const legend = el('div','legend');
  for (const [key, name, stroke] of fields) {
    const item = el('span',null,name);
    item.style.borderColor = stroke;
    legend.append(item);
    graph.append(svg('polyline',{points:points.map((p,i)=>x(i)+','+y(p[key])).join(' '),
      stroke, fill:'none','stroke-width':2.4,'stroke-dasharray':key==='baseline'?'5 4':'none'}));
    points.forEach((p,i)=>{
      const point = svg('circle',{cx:x(i),cy:y(p[key]),r:3.6,fill:stroke});
      const tip = svg('title',{});
      tip.textContent = p.week+'  '+name+'  '+fmt(p[key]);
      point.append(tip);
      graph.append(point);
    });
  }
  points.forEach((p,i)=>{
    if (i && i!==points.length-1 && (points.length>9 ? i%3 : i%2)) return;
    const label = svg('text',{x:x(i),y:139,'text-anchor':'middle'});
    label.textContent = p.week.slice(5);
    graph.append(label);
  });
  box.append(legend,graph);
  return box;
}

const featureNames = {
  lag_1:'Previous week',lag_2:'Two weeks ago',lag_3:'Three weeks ago',lag_4:'Four weeks ago',
  rolling_mean_4:'4-week mean',rolling_std_4:'4-week volatility',rolling_mean_8:'8-week mean',
  month:'Month',week_of_year:'ISO week',UnitPrice:'Unit price'
};
function renderAnalytics(m) {
  const analytics = $('evaluation'), dataset = $('dataset');
  if (!m) {
    $('trend').textContent = 'Weekly history unavailable.';
    analytics.textContent = dataset.textContent = 'Training metrics unavailable.';
    return;
  }
  const e = m.evaluation;
  const dec = (n,digits=2) => n == null ? '—' : n.toFixed(digits);
  const actual = ['actual','Actual','var(--accent)'];
  const complete = (m.trend || []).filter(p=>!p.partial).slice(-12);
  $('trend').replaceChildren(seriesChart(complete,[[actual[0],'Units sold in the last 12 unflagged weeks',actual[2]]]));
  analytics.replaceChildren();
  const scores = panel('Validation results', e
    ? fmt(e.samples)+' product-week forecasts over the last '+m.test_weeks+' eligible weeks. Lower MAE and RMSE are better. Higher R² is better.'
    : 'Detailed scores will be available after retraining.');
  scores.append(reportTable(['Method','MAE (units)','RMSE (units)','R²'],[
    ['Gradient boosting',dec(m.mae_model),dec(e?.model.rmse),dec(e?.model.r2,3)],
    ['4-week average',dec(m.mae_4week_average),dec(e?.baseline.rmse),dec(e?.baseline.r2,3)]
  ]));
  analytics.append(scores);
  const grid = el('div','insight-grid');
  if (e) {
    const comparison = panel('Actual vs predicted demand','Weekly totals across products. Each forecast uses prior sales only.');
    comparison.append(seriesChart(e.weekly,[actual,['predicted','Model','var(--chart-green)'],['baseline','4-week average','var(--chart-orange)']]));
    const details = el('details');
    details.append(el('summary',null,'Show weekly values'),reportTable(['Week starting','Actual','Model','Average'],
      e.weekly.map(w=>[w.week,fmt(w.actual),fmt(w.predicted),fmt(w.baseline)])));
    comparison.append(details);
    grid.append(comparison);
  }
  const importance = panel('Feature importance','Share of all splits in the fitted trees. Frequent splits show how often the model uses a feature.');
  const splits = Object.entries(m.splits || e?.splits || {}).sort((a,b)=>b[1]-a[1]);
  const total = splits.reduce((s,[,count])=>s+count,0);
  if (!total) importance.append(el('p','note','No recorded splits.'));
  for (const [key,count] of splits) {
    importance.append(bar(featureNames[key] || key,count,total,total ? dec(100*count/total,1)+'%' : '—','var(--accent)'));
  }
  grid.append(importance);
  analytics.append(grid);
  dataset.replaceChildren();
  const cards = el('div','cards');
  for (const [label,value] of [['Sales lines',m.cleaned_rows == null ? '—' : fmt(m.cleaned_rows)],
    ['Products',fmt(m.products)],['Sales weeks',m.trend?.length ?? '—'],['Last trained',m.trained_on]]) {
    const card = el('div','card-stat');
    card.append(el('span','label',label),el('strong',null,value));
    cards.append(card);
  }
  dataset.append(cards);
  const context = el('div','insight-grid');
  const prep = panel('Sales preparation','Weeks starting '+m.data_from+' to '+m.data_to);
  prep.append(el('p',null,'Sales are grouped by product and Monday-based week. Cancellation invoices reduce that week’s sales. Negative totals become zero. The training window covers up to 260 weeks.'));
  const flagged = (m.trend || []).filter(p=>p.partial);
  prep.append(el('p','note', flagged.length ? 'Low-coverage weeks excluded from training windows: '+flagged.map(p=>p.week).join(', ') : 'No low-coverage weeks flagged.'));
  const config = panel('Model configuration','Gradient-boosted regression trees');
  config.append(el('p',null, m.trees+' trees with up to 31 leaves each, maximum depth 5 and learning rate 0.05. The model minimizes absolute error.'));
  config.append(el('p',null,'Ten features describe the previous eight weeks of sales, price and calendar timing. Validation precedes the final fit on all eligible weeks.'));
  context.append(prep,config);
  dataset.append(context);
  const history = panel('Training history','Newest first. Errors can change when the product mix or validation period changes. A dash means that measurement was not saved.');
  history.append(reportTable(['Trained (UTC)','Source','Last week','Products','MAE','Baseline MAE','RMSE','R²'],
    [m,...(m.history || [])].map(r=>[r.trained_at?.slice(0,19).replace('T',' ') || r.trained_on,r.source || 'Sales history',
      r.data_to,fmt(r.products),dec(r.mae_model),dec(r.mae_4week_average),dec(r.evaluation?.model.rmse ?? r.rmse),dec(r.evaluation?.model.r2 ?? r.r2,3)])));
  dataset.append(history);
}
