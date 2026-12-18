'use strict';
// Browser code for the dashboard and the product search screen.

// ---------- shared state ----------
const state = {
  forecasts: [],          // every product: { code, name, predicted_demand, next_week, live_stock, stock_source }
  metrics: null,          // model accuracy from /metrics
  dashboard: [],
  filter: 'all',
  tableQuery: '',
};

// ---------- small helpers ----------
const $ = (id) => document.getElementById(id);

// Clear any values saved by the old manual-entry feature.
try { localStorage.removeItem('stockLevels'); } catch (e) { /* storage unavailable */ }
function typicalError() {
  if (!state.metrics) return 0;
  return state.metrics.mae_model;
}
// Same rule as the server: HIGH below forecast, MEDIUM below 1.5x forecast, else LOW
function riskOf(stock, forecast) {
  if (stock < forecast) return 'HIGH';
  if (stock < 1.5 * forecast) return 'MEDIUM';
  return 'LOW';
}
function suggestedOrder(forecast, stock) {
  return Math.max(0, Math.round(forecast + typicalError() - stock));
}
function fmt(n) { return n.toLocaleString(undefined, { maximumFractionDigits: 0 }); }
function badge(risk) {
  if (!risk) return '<span class="badge risk-none">ENTER STOCK</span>';
  return `<span class="badge risk-${risk.toLowerCase()}">${risk}</span>`;
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------- view switching ----------
document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.view').forEach((view) => {
      view.hidden = view.id !== `view-${btn.dataset.view}`;
    });
  });
});

// ---------- dashboard ----------
function buildDashboard(forecasts) {
  return forecasts.map((f) => {
    const stock = overrides.get(f.code) ?? (f.live_stock == null ? null : Number(f.live_stock));
    return {
      ...f,
      stock,
      risk: stock !== null ? riskOf(stock, f.predicted_demand) : null,
      shortage: stock !== null ? Math.max(0, f.predicted_demand - stock) : null,
      order: stock !== null ? suggestedOrder(f.predicted_demand, stock) : null,
    };
  });
}

function dashboardRows() {
  // Forecasts arrive in descending demand order. Limit only the default overview.
  let rows = state.filter === 'all' && !state.tableQuery
    ? state.dashboard.slice(0, 50)
    : state.dashboard.slice();
  if (state.filter === 'nostock') rows = rows.filter((r) => r.risk === null);
  else if (state.filter !== 'all') rows = rows.filter((r) => r.risk === state.filter.toUpperCase());

  if (state.tableQuery) {
    const q = state.tableQuery.toLowerCase();
    rows = rows.filter((r) => (r.name || '').toLowerCase().includes(q) || r.code.toLowerCase().includes(q));
  }

  // Products with stock first, biggest shortage at the top; then by forecast
  rows.sort((a, b) => {
    if (a.shortage !== null && b.shortage !== null) return b.shortage - a.shortage;
    if (a.shortage !== null) return -1;
    if (b.shortage !== null) return 1;
    return b.predicted_demand - a.predicted_demand;
  });
  return rows;
}

function renderCards() {
  const withStock = state.dashboard.filter(r => r.risk !== null);
  const risks = withStock.map(r => r.risk);
  const high = risks.filter((r) => r === 'HIGH').length;
  const medium = risks.filter((r) => r === 'MEDIUM').length;

  $('cardHigh').textContent = withStock.length ? high.toLocaleString() : '–';
  $('cardHighSub').textContent = withStock.length
    ? `of ${withStock.length} products with stock data`
    : 'No stock data available';
  $('cardMedium').textContent = withStock.length ? medium.toLocaleString() : '–';
  $('cardMediumSub').textContent = withStock.length
    ? `of ${withStock.length} products with stock data`
    : 'No stock data available';

  const total = state.forecasts.reduce((sum, f) => sum + f.predicted_demand, 0);
  $('cardForecast').textContent = fmt(total);
  $('cardForecastSub').textContent = state.forecasts[0]
    ? `units next week (week of ${state.forecasts[0].next_week})`
    : 'units next week';

  if (state.metrics) {
    $('cardMae').textContent = fmt(typicalError());
    $('cardMaeSub').textContent = `units MAE · ${state.metrics.test_weeks} test weeks · average baseline ${fmt(state.metrics.mae_4week_average)}`;
  }
}

function renderTable() {
  const body = $('tableBody');
  const rows = dashboardRows();
  body.closest('.table-wrap').scrollTop = 0;
  const overview = state.filter === 'all' && !state.tableQuery;
  $('resultCount').textContent = overview
    ? `Showing the top ${fmt(rows.length)} of ${fmt(state.dashboard.length)} products by forecast demand`
    : `${fmt(rows.length)} matching ${rows.length === 1 ? 'product' : 'products'}`;
  if (rows.length === 0) {
    body.replaceChildren(Object.assign(document.createElement('tr'), {
      innerHTML: '<td colspan="6" class="empty">No products match this filter.</td>',
    }));
    return;
  }

  const frag = document.createDocumentFragment();
  for (const r of rows) {
    const tr = document.createElement('tr');

    const nameCell = el('td', 'product-cell');
    nameCell.append(document.createTextNode(r.name || r.code), el('small', null, r.code));

    const stockCell = el('td', 'num');
    const change = el('button', 'stock-change', r.stock === null ? 'Set stock' : fmt(r.stock));
    change.dataset.code = r.code;
    change.setAttribute('aria-label', 'Edit stock for ' + r.code);
    stockCell.append(change);
    if (r.stock !== null) {
      const manual = overrides.has(r.code);
      stockCell.append(el('span', manual ? 'stock-source manual' : 'stock-source live',
        manual ? 'manual' : state.simulated ? 'demo' : 'live'));
    }

    const riskCell = el('td');
    riskCell.innerHTML = badge(r.risk);

    tr.append(
      nameCell,
      el('td', 'num', fmt(r.predicted_demand)),
      stockCell,
      el('td', 'num', r.shortage === null ? '–' : fmt(r.shortage)),
      riskCell,
      el('td', 'num', r.order === null ? '–' : fmt(r.order)),
    );
    frag.append(tr);
  }
  body.replaceChildren(frag);
}

function refreshDashboard() {
  renderCards();
  renderRisk();
  renderTable();
}

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    state.filter = chip.dataset.filter;
    document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === chip));
    renderTable();
  });
});

$('tableSearch').addEventListener('input', (event) => {
  state.tableQuery = event.target.value.trim();
  renderTable();
});

async function loadDashboard() {
  try {
    const [forecastRes, metricsRes] = await Promise.all([fetch('/forecasts'), fetch('/metrics')]);
    const forecastData = await forecastRes.json();
    state.forecasts = forecastData.forecasts;
    state.metrics = metricsRes.ok ? await metricsRes.json() : null;

    if (!forecastRes.ok) throw new Error(forecastData.error);
    state.dashboard = buildDashboard(state.forecasts);
    state.simulated = forecastData.simulated;

    const m = state.metrics;
    $('coverage').textContent = [
      m && `Sales weeks starting ${m.data_from} to ${m.data_to}`,
      state.simulated ? 'Simulated stock' : 'Warehouse stock',
      m && `${m.source || 'Sales history'} | Gradient boosting (${m.trees || 150} trees)`
    ].filter(Boolean).join('   |   ');
    refreshDashboard();
    renderAnalytics(m);
  } catch (error) {
    $('coverage').textContent = 'Sales unavailable. Check the database connection.';
    $('tableBody').replaceChildren(Object.assign(document.createElement('tr'), {
      innerHTML: '<td colspan="6" class="empty">Could not load products. Is the server running?</td>',
    }));
  }
}

// ---------- product search: suggestions ----------
const productInput = $('product');
const suggestionList = $('suggestions');
const stockInput = $('currentStock');
const predictButton = $('predictBtn');
const result = $('result');

let selectedCode = null;
let activeIndex = -1;
let currentMatches = [];
let searchTimer = null;
let searchId = 0;

function hideSuggestions() {
  suggestionList.hidden = true;
  suggestionList.replaceChildren();
  activeIndex = -1;
}

function renderSuggestions(matches) {
  currentMatches = matches;
  activeIndex = -1;
  if (matches.length === 0) return hideSuggestions();
  suggestionList.replaceChildren(...matches.map((m) => {
    const li = el('li', 'suggestion');
    li.setAttribute('role', 'option');
    li.append(el('span', null, m.name), el('span', 'code', m.code));
    // mousedown runs before the input loses focus, so the choice is not lost
    li.addEventListener('mousedown', (event) => {
      event.preventDefault();
      selectProduct(m.code, m.name);
    });
    return li;
  }));
  suggestionList.hidden = false;
}

function setActive(index) {
  const items = suggestionList.querySelectorAll('.suggestion');
  items.forEach((item) => item.classList.remove('active'));
  if (index >= 0 && index < items.length) {
    items[index].classList.add('active');
    activeIndex = index;
  }
}

async function fetchSuggestions(text) {
  const id = ++searchId;
  try {
    const res = await fetch(`/products?q=${encodeURIComponent(text)}`);
    const data = await res.json();
    if (id === searchId) renderSuggestions(data.products);
  } catch (e) {
    hideSuggestions();
  }
}

productInput.addEventListener('input', () => {
  selectedCode = null;
  const text = productInput.value.trim();
  clearTimeout(searchTimer);
  if (!text) return hideSuggestions();
  searchTimer = setTimeout(() => fetchSuggestions(text), 150);
});

productInput.addEventListener('keydown', (event) => {
  const open = !suggestionList.hidden && currentMatches.length > 0;
  if (event.key === 'ArrowDown' && open) {
    event.preventDefault();
    setActive(Math.min(activeIndex + 1, currentMatches.length - 1));
  } else if (event.key === 'ArrowUp' && open) {
    event.preventDefault();
    setActive(Math.max(activeIndex - 1, 0));
  } else if (event.key === 'Enter') {
    event.preventDefault();
    if (open && activeIndex >= 0) {
      const m = currentMatches[activeIndex];
      selectProduct(m.code, m.name);
    } else {
      hideSuggestions();
      predict();
    }
  } else if (event.key === 'Escape') {
    hideSuggestions();
  }
});

productInput.addEventListener('blur', () => setTimeout(hideSuggestions, 100));

function selectProduct(code, name) {
  selectedCode = code;
  productInput.value = name;
  hideSuggestions();
  // The stock box stays as the user left it. If it is empty, the server uses live stock.
  predict();
}

// ---------- product search: result ----------
function showChoices(matches) {
  const heading = el('p', 'message', 'More than one product matches. Pick one:');
  const list = el('div', 'choices');
  for (const m of matches) {
    const b = el('button', 'choice', `${m.name} (${m.code})`);
    b.type = 'button';
    b.addEventListener('click', () => selectProduct(m.code, m.name));
    list.append(b);
  }
  result.replaceChildren(heading, list);
}

function showError(text) {
  result.replaceChildren(el('div', 'error', text));
}

// Forecast range bar: shaded band (forecast ± typical error), forecast marker, your stock line
function rangeBar(forecast, stock) {
  const m = typicalError();
  const low = Math.max(0, forecast - m);
  const high = forecast + m;
  const max = Math.max(high, stock, 1) * 1.15;
  const pct = (v) => `${((v / max) * 100).toFixed(2)}%`;

  const wrap = el('div', 'range-wrap');
  wrap.append(el('p', 'range-title', `Forecast range: ${fmt(low)} to ${fmt(high)} units`));
  const bar = el('div', 'range');
  const band = el('div', 'band');
  band.style.left = pct(low);
  band.style.width = pct(high - low);
  const marker = el('div', 'marker');
  marker.style.left = pct(forecast);
  const markerLabel = el('span', 'marker-label', `Forecast ${fmt(forecast)}`);
  markerLabel.style.left = pct(forecast);
  bar.append(band, marker, markerLabel);
  const stockLine = el('div', 'stock-marker');
  stockLine.style.left = pct(stock);
  const stockLabel = el('span', 'stock-label', `Stock ${fmt(stock)}`);
  stockLabel.style.left = pct(stock);
  bar.append(stockLine, stockLabel);
  wrap.append(bar);
  return wrap;
}

// 12 weeks of actual demand, with next week's forecast as a dashed point
function drawChart(container, weeks, forecast) {
  const last = weeks.slice(-12);
  const n = last.length;
  const W = 600, H = 200, P = 30;
  const values = last.map((w) => w.demand).concat([forecast]);
  const max = Math.max(...values, 1) * 1.15;
  const x = (i) => P + (i * (W - 2 * P)) / n;
  const y = (v) => H - P - (v / max) * (H - 2 * P);
  const NS = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs) => {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  };

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Weekly demand, last 12 weeks, with forecast' });
  // Horizontal guide lines
  for (let i = 0; i <= 4; i++) {
    const v = (max / 1.15) * (i / 4);
    svg.append(svgEl('line', { x1: P, x2: W - P, y1: y(v), y2: y(v), stroke: 'var(--border)' }));
    const label = svgEl('text', { x: 4, y: y(v) + 4 });
    label.textContent = fmt(v);
    svg.append(label);
  }
  // Actual demand line
  const points = last.map((w, i) => `${x(i)},${y(w.demand)}`).join(' ');
  svg.append(svgEl('polyline', { class: 'line-actual', points }));
  last.forEach((w, i) => svg.append(svgEl('circle', { class: 'dot-actual', cx: x(i), cy: y(w.demand), r: 3 })));
  // Forecast point, joined to the last actual week
  const fx = x(n);
  svg.append(svgEl('line', {
    class: 'line-forecast', x1: x(n - 1), y1: y(last[n - 1].demand), x2: fx, y2: y(forecast),
  }));
  svg.append(svgEl('circle', { class: 'dot-forecast', cx: fx, cy: y(forecast), r: 5 }));
  const fLabel = svgEl('text', { x: fx - 6, y: y(forecast) - 10, 'text-anchor': 'end' });
  fLabel.textContent = `forecast ${fmt(forecast)}`;
  svg.append(fLabel);

  const wrap = el('div', 'chart');
  wrap.append(svg, el('p', 'note', 'Blue line: actual weekly demand (last 12 weeks). Dashed orange point: next week’s forecast.'));
  container.replaceChildren(wrap);
}

function whyPanel(weeks, forecastInfo) {
  const last4 = weeks.filter(w => !w.partial).slice(-4);
  const avg4 = last4.reduce((s, w) => s + w.demand, 0) / last4.length;
  const latest = weeks[weeks.length - 1];
  const month = forecastInfo ? new Date(forecastInfo.next_week + 'T00:00:00Z').toLocaleString('en', { month: 'long', timeZone: 'UTC' }) : '–';

  const panel = el('div', 'panel');
  panel.append(el('h3', null, 'What the forecast is based on'));
  const list = el('ul');
  for (const w of last4) {
    const li = el('li');
    li.append(el('span', null, `Week ${w.week}`), el('strong', null, `${fmt(w.demand)} units`));
    list.append(li);
  }
  const rows = [
    ['4-week average', `${fmt(avg4)} units`],
    ['Latest unit price', latest.unit_price.toFixed(2)],
    ['Forecast month', month],
  ];
  for (const [label, value] of rows) {
    const li = el('li');
    li.append(el('span', null, label), el('strong', null, value));
    list.append(li);
  }
  panel.append(list);
  return panel;
}

async function showResult(data, weeks) {
  const forecast = data.predicted_demand;
  const stock = Number(data.current_stock);
  const risk = riskOf(stock, forecast);
  const stockSource = data.stock_source || 'manual';

  const card = el('div', 'result-card');
  const head = el('div', 'result-head');
  const titleBox = el('div');
  titleBox.append(el('h2', null, data.product_name || data.stock_code), el('div', 'code', `Code ${data.stock_code} · next week ${data.next_week}`));
  titleBox.append(el('small', null, 'Next-week demand predicted by gradient-boosted trees'));
  const badgeBox = el('div');
  badgeBox.innerHTML = badge(risk);
  head.append(titleBox, badgeBox);

  const grid = el('div', 'stat-grid');
  const stats = [
    ['Forecast next week', `${fmt(forecast)} units`],
    ['Current stock', `${fmt(stock)} units`],
    ['Shortage', `${fmt(Math.max(0, forecast - stock))} units`],
    ['Suggested order', `${fmt(suggestedOrder(forecast, stock))} units`],
  ];
  for (const [label, value] of stats) {
    const box = el('div', 'stat');
    box.append(el('span', null, label), el('strong', null, value));
    grid.append(box);
  }

  // Add stock source indicator
  if (stockSource === 'live' || stockSource === 'demo') {
    const sourceNote = el('p', 'stock-source-note');
    sourceNote.textContent = stockSource === 'demo' ? 'Simulated stock' : 'Live stock';
    grid.append(sourceNote);
  }

  const analysis = el('div', 'analysis');
  const chartBox = el('div');
  analysis.append(chartBox);
  if (weeks) {
    analysis.append(whyPanel(weeks, { next_week: data.next_week }));
    drawChart(chartBox, weeks, forecast);
  }

  card.append(head, rangeBar(forecast, stock), grid, analysis);
  result.replaceChildren(card);

  // Add AI explanation button
  explanationCache.clear();
  addExplainButton(data, weeks?.filter(w => !w.partial));

}

async function predict() {
  const text = productInput.value.trim();
  const product = selectedCode || text;
  const currentStock = parseFloat(stockInput.value);

  if (!product) return showError('Please type a product name or code.');
  // current_stock is now optional - server will auto-fetch if not provided
  if (!Number.isNaN(currentStock) && (!Number.isInteger(currentStock) || currentStock < 0)) return showError('Please enter a whole stock number (0 or more).');

  predictButton.disabled = true;
  predictButton.textContent = 'Predicting…';
  result.replaceChildren(el('p', 'message', 'Predicting…'));

  try {
    const body = { product };
    if (!Number.isNaN(currentStock)) body.current_stock = currentStock;

    const response = await fetch('/predict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();

    if (response.status === 409 && data.matches) {
      showChoices(data.matches);
    } else if (!response.ok || data.error) {
      showError(data.error || 'The server returned an error. Please try again.');
    } else {
      // Past weeks for the chart and the "what the forecast is based on" panel
      let weeks = null;
      try {
        const hist = await fetch(`/history/${encodeURIComponent(data.stock_code)}`);
        if (hist.ok) weeks = (await hist.json()).weeks;
      } catch (e) { /* the chart is optional */ }
      if (Number.isNaN(currentStock) && overrides.has(data.stock_code)) {
        data.current_stock = overrides.get(data.stock_code);
        data.stock_source = 'manual';
        data.risk = riskOf(data.current_stock, data.predicted_demand) + ' RISK';
      }
      await showResult(data, weeks);
    }
  } catch (error) {
    showError('Could not reach the server. Make sure it is running (npm start) and reload the page.');
  } finally {
    predictButton.disabled = false;
    predictButton.textContent = 'Predict';
  }
}

predictButton.addEventListener('click', () => { hideSuggestions(); predict(); });

// ---------- AI Explanation ----------
async function fetchExplanation(productCode, productName, forecastData, features, historyData) {
  try {
    const response = await fetch('/explain', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        product: productCode,
        forecast: forecastData,
        features,
        history: historyData,
      }),
    });
    const data = await response.json();
    if (!response.ok || data.error) {
      throw new Error(data.error || 'Failed to fetch explanation');
    }
    return data.explanation;
  } catch (error) {
    console.error('Explanation fetch error:', error);
    return null;
  }
}

function renderExplanation(explanation) {
  if (!explanation) return el('div', 'ai-explanation', 'Forecast analysis details are unavailable at this moment.');

  const container = el('div', 'ai-explanation');

  // Source indicator - subtle and professional
  const sourceBadge = el('div', 'ai-source');
  sourceBadge.textContent = explanation.source && explanation.source !== 'gemini'
    ? `📊 Standard analysis (AI not used: ${explanation.note || explanation.source})`
    : '📊 Forecast Analysis & Executive Breakdown';

  // Summary
  const summary = el('p', 'ai-summary', explanation.summary);

  // Drivers
  const driversSection = el('div', 'ai-section');
  const driversTitle = el('h4', null, 'Key Drivers');
  const driversList = el('ul', 'ai-list');
  explanation.drivers.forEach(d => {
    const li = el('li', null, d);
    driversList.append(li);
  });
  driversSection.append(driversTitle, driversList);

  // Risks
  const risksSection = el('div', 'ai-section');
  const risksTitle = el('h4', null, 'Risks to Monitor');
  const risksList = el('ul', 'ai-list');
  explanation.risks.forEach(r => {
    const li = el('li', null, r);
    risksList.append(li);
  });
  risksSection.append(risksTitle, risksList);

  // Confidence
  const confidenceColors = { HIGH: 'var(--low)', MEDIUM: 'var(--medium)', LOW: 'var(--high)' };
  const confidence = el('div', 'ai-confidence');
  confidence.innerHTML = `Forecast Confidence: <strong style="color: ${confidenceColors[explanation.confidence] || 'var(--text)'}">${explanation.confidence}</strong>`;

  container.append(sourceBadge, summary, driversSection, risksSection, confidence);
  return container;
}

// Cache explanations per product code to keep view fast and toggleable
const explanationCache = new Map();

async function toggleForecastDetails(button, productCode, productName, forecastData, features, historyData) {
  let container = document.getElementById('ai-explanation-container');
  if (!container) {
    container = el('div', 'ai-explanation-container');
    container.id = 'ai-explanation-container';
    container.hidden = true;
    result.appendChild(container);
  }

  // If already visible for the current product, toggle it closed
  if (!container.hidden && container.dataset.productCode === productCode) {
    container.hidden = true;
    button.textContent = '📊 View Forecast Details';
    return;
  }

  // Check if we already fetched/cached it
  if (explanationCache.has(productCode)) {
    container.dataset.productCode = productCode;
    container.replaceChildren(renderExplanation(explanationCache.get(productCode)));
    container.hidden = false;
    button.textContent = '📊 Hide Forecast Details';
    return;
  }

  // Fetch in background while showing retrieval state
  button.disabled = true;
  button.textContent = 'Opening details…';
  container.hidden = false;
  container.dataset.productCode = productCode;
  container.innerHTML = '<div class="ai-loading">Retrieving forecast breakdown…</div>';

  const explanation = await fetchExplanation(productCode, productName, forecastData, features, historyData);

  button.disabled = false;
  if (explanation) {
    explanationCache.set(productCode, explanation);
    container.replaceChildren(renderExplanation(explanation));
    button.textContent = '📊 Hide Forecast Details';
  } else {
    container.innerHTML = '<div class="ai-error">Could not load forecast details. Please try again.</div>';
    button.textContent = '📊 View Forecast Details';
  }
}

function addExplainButton(data, weeks) {
  // Check if we already have the button
  if (document.getElementById('explain-btn')) return;

  // Find a good place to insert the button - after the stat-grid
  const statGrid = result.querySelector('.stat-grid');
  if (!statGrid) return;

  const btn = el('button', 'primary explain-btn', '📊 View Forecast Details');
  btn.id = 'explain-btn';
  btn.style.marginTop = '16px';
  btn.style.width = '100%';
  btn.addEventListener('click', () => {
    toggleForecastDetails(btn, data.stock_code, data.product_name || data.stock_code, data,
      data.features,
      weeks || []
    );
  });

  statGrid.parentNode.insertBefore(btn, statGrid.nextSibling);
}

// ---------- start ----------
$('welcome').showModal();
loadDashboard();

// ---------- add data and delete: background jobs ----------
const uploadFile = $('uploadFile');
const uploadBtn = $('uploadBtn');
const uploadStatus = $('uploadStatus');
const deleteBtn = $('deleteBtn');
const deleteStatus = $('deleteStatus');
let jobPoll = null;

function showStatus(target, text, kind) {
  target.replaceChildren(el('p', kind ? `message ${kind}` : 'message', text));
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error('Could not read the file.'));
    reader.readAsDataURL(file);
  });
}

// ---------- data pipeline card (Add data) ----------
const pipelineBox = $('pipeline');
const PIPELINE_STEPS = [
  ['Upload file', 'Sending the file in parts to the server'],
  ['Validate & parse', 'Checking required Online Retail columns'],
  ['Ingest & deduplicate', 'Updating invoices for the five-year training window'],
  ['Aggregate weekly sales', 'Computing weekly demand & prices in MySQL'],
  ['Retrain ML model', 'Fitting demand forecast model & updating accuracy metrics'],
  ['Completed', 'Dashboard & predictions are ready with the new data'],
];
let pipelineTimer = null;
let pipelineState = null; // { fileName, step, percent, message, status, error, startedAt, endedAt }

function formatSeconds(total) {
  total = Math.max(0, Math.round(total));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function remainingText(percent, elapsedSec, status) {
  if (status === 'done') return '0s';
  if (status === 'failed') return '-';
  if (percent < 15) return 'Estimating...';
  return formatSeconds((elapsedSec * (100 - percent)) / percent);
}

function renderPipeline() {
  const s = pipelineState;
  if (!s) return;
  const elapsed = ((s.endedAt || Date.now()) - s.startedAt) / 1000;
  const percent = Math.min(100, Math.max(0, s.percent || 0));

  const card = el('div', 'pipe-card');

  const head = el('div', 'pipe-head');
  const titleBox = el('div');
  titleBox.append(el('div', 'pipe-kicker', 'DATA PIPELINE'));
  const titleRow = el('div', 'pipe-title-row');
  const pill = s.status === 'done' ? 'COMPLETED' : s.status === 'failed' ? 'FAILED' : 'IN PROGRESS';
  titleRow.append(el('span', 'pipe-file', s.fileName), el('span', `pipe-pill ${s.status}`, pill));
  titleBox.append(titleRow);
  head.append(titleBox, el('div', 'pipe-percent', `${Math.round(percent)}%`));
  card.append(head);

  const bar = el('div', 'pipe-bar');
  const fill = el('div', 'pipe-fill');
  fill.style.width = `${percent}%`;
  bar.append(fill);
  card.append(bar);

  const list = el('ol', 'pipe-steps');
  PIPELINE_STEPS.forEach(([name, description], i) => {
    const n = i + 1;
    let state;
    if (s.status === 'done' || n < s.step) state = 'done';
    else if (n === s.step) state = s.status === 'failed' ? 'failed' : 'active';
    else state = 'next';
    const item = el('li', `pipe-step ${state}`);
    const node = el('span', 'pipe-node', state === 'done' ? '\u2713' : String(n));
    const body = el('div', 'pipe-body');
    body.append(el('div', 'pipe-name', name));
    const showLive = (state === 'active' || state === 'failed') && s.message;
    body.append(el('div', 'pipe-desc', showLive ? s.message : description));
    const tagText = { done: 'DONE', active: 'ACTIVE', failed: 'FAILED', next: 'NEXT' }[state];
    item.append(node, body, el('span', `pipe-tag ${state}`, tagText));
    list.append(item);
  });
  card.append(list);

  const foot = el('div', 'pipe-foot');
  const left = el('div');
  left.append(el('div', 'pipe-label', 'ELAPSED'), el('div', 'pipe-value', formatSeconds(elapsed)));
  const right = el('div', 'pipe-right');
  right.append(
    el('div', 'pipe-label', 'ESTIMATED TIME REMAINING'),
    el('div', 'pipe-value accent', remainingText(percent, elapsed, s.status)),
  );
  foot.append(left, right);
  card.append(foot);

  if (s.status === 'failed' && s.error) card.append(el('p', 'message error', s.error));
  pipelineBox.replaceChildren(card);
  pipelineBox.hidden = false;
}

function startPipeline(fileName) {
  clearInterval(pipelineTimer);
  pipelineState = { fileName, step: 1, percent: 0, message: '', status: 'running', error: null, startedAt: Date.now(), endedAt: null };
  pipelineTimer = setInterval(renderPipeline, 1000);
  renderPipeline();
}

function updatePipeline(patch) {
  if (!pipelineState) return;
  pipelineState = { ...pipelineState, ...patch };
  renderPipeline();
}

function finishPipeline(job) {
  clearInterval(pipelineTimer);
  if (!pipelineState) return;
  if (job.status === 'done') {
    updatePipeline({ status: 'done', step: PIPELINE_STEPS.length, percent: 100, message: '', error: null, endedAt: Date.now() });
  } else {
    updatePipeline({ status: 'failed', step: job.step || pipelineState.step, error: job.error || 'The update failed.', endedAt: Date.now() });
  }
}

// Checks the background job about once a second. Uploads update the pipeline card; deletes show text.
function waitForJob(target, onDone) {
  clearInterval(jobPoll);
  jobPoll = setInterval(async () => {
    try {
      const job = await (await fetch('/upload/status')).json();
      if (job.status === 'running') {
        if (target === uploadStatus) {
          updatePipeline({ step: job.step, percent: job.percent, message: job.message, status: 'running' });
        } else {
          showStatus(target, job.message || 'Working...');
        }
        return;
      }
      clearInterval(jobPoll);
      onDone(job);
    } catch (err) {
      /* network hiccup: keep checking */
    }
  }, 1000);
}

function finishUpload(job) {
  finishPipeline(job);
  uploadBtn.disabled = false;
  if (job.status === 'done') {
    const r = job.result;
    showStatus(uploadStatus,
      `Done. ${r.rows_added.toLocaleString()} new rows added, ${r.duplicates_skipped.toLocaleString()} duplicate rows skipped, ` +
      `${(r.rows_updated || 0).toLocaleString()} rows updated, ${r.new_products.toLocaleString()} new products. The model was retrained (typical error ${fmt(r.mae_model)} units).`,
      'success');
    uploadFile.value = '';
    result.replaceChildren(el('p', 'message', 'Sales updated. Predict again to see the latest forecast.'));
    loadDashboard();
  } else {
    showStatus(uploadStatus, job.error || 'The update failed.', 'error');
  }
}

function finishDelete(job) {
  deleteBtn.disabled = false;
  if (job.status === 'done') {
    const r = job.result;
    showStatus(deleteStatus, `Deleted ${r.deleted_name || r.deleted_code}. The model was retrained without it.`, 'success');
    loadDashboard();
  } else {
    showStatus(deleteStatus, job.error || 'The retrain failed.', 'error');
  }
}

const CHUNK_BYTES = 2 * 1024 * 1024; // each piece is sent separately, so no request is large

function bytesToBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The server returned an error (HTTP ${res.status}).`);
  return data;
}

uploadBtn.addEventListener('click', async () => {
  const file = uploadFile.files[0];
  if (!file) return showStatus(uploadStatus, 'Please choose an .xlsx or .csv file first.', 'error');

  uploadBtn.disabled = true;
  uploadStatus.replaceChildren();
  startPipeline(file.name);
  try {
    const { upload_id } = await postJson('/upload/start', { file_name: file.name });
    const total = Math.max(1, Math.ceil(file.size / CHUNK_BYTES));
    for (let index = 0; index < total; index++) {
      const piece = new Uint8Array(await file.slice(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES).arrayBuffer());
      const sent = Math.round(((index + 1) / total) * 100);
      // Step 1 is 10% of the whole pipeline
      updatePipeline({ step: 1, percent: ((index + 1) / total) * 10, message: `Uploading chunk ${index + 1} of ${total} (${sent}%)`, status: 'running' });
      await postJson('/upload/chunk', { upload_id, index, data_base64: bytesToBase64(piece) });
    }
    await postJson('/upload/finish', { upload_id });
    updatePipeline({ step: 2, percent: 10, message: 'File received. Checking the columns...', status: 'running' });
    waitForJob(uploadStatus, finishUpload);
  } catch (err) {
    uploadBtn.disabled = false;
    finishPipeline({ status: 'failed', error: err.message });
    showStatus(uploadStatus, err.message, 'error');
  }
});

deleteBtn.addEventListener('click', async () => {
  const text = productInput.value.trim();
  if (!text) return showStatus(deleteStatus, 'Type a product name or code first.', 'error');
  if (!confirm(`Delete "${text}" from the database? Its sales history will be removed. This cannot be undone.`)) return;

  deleteBtn.disabled = true;
  showStatus(deleteStatus, 'Deleting...');
  try {
    const res = await fetch(`/products/${encodeURIComponent(text)}`, { method: 'DELETE' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'Delete failed.');
    selectedCode = null;
    productInput.value = '';
    hideSuggestions();
    $('result').replaceChildren();
    showStatus(deleteStatus, 'Product deleted. Retraining the model...');
    waitForJob(deleteStatus, finishDelete);
  } catch (err) {
    deleteBtn.disabled = false;
    showStatus(deleteStatus, err.message, 'error');
  }
});
