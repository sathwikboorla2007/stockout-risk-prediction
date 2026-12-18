'use strict';
// Stock levels: a demo generator ("mock") or a warehouse system over HTTP ("rest").
// The mock output is identical to the Python version.
const { env } = require('./config');

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_CACHE_TTL_MS = 60000;

// Same arithmetic as the earlier JavaScript hash: h = ((h << 5) - h) + char, kept to 32 bits.
function jsStringHash(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) {
    h = (((h << 5) - h) + text.charCodeAt(i)) | 0;
  }
  return h;
}

class MockStockProvider {
  constructor(forecasts = []) {
    this.provider = 'mock';
    this.forecastMap = new Map();
    this.setForecasts(forecasts);
  }

  setForecasts(forecasts) {
    this.forecastMap = new Map(forecasts.map((f) => [f.code, f.predicted_demand]));
  }

  generate(code, forecast) {
    if (!forecast || forecast <= 0) return 0;
    const seeded = (Math.abs(Math.sin(jsStringHash(code)) * 10000) % 1000) / 1000; // 0 to 1
    // About 15% HIGH risk, 25% MEDIUM risk, 60% LOW risk
    let multiplier;
    if (seeded < 0.15) multiplier = 0.3 + seeded * 0.7;
    else if (seeded < 0.40) multiplier = 1.0 + ((seeded - 0.15) / 0.25) * 0.5;
    else multiplier = 1.5 + ((seeded - 0.40) / 0.60) * 1.0;
    return Math.floor(forecast * multiplier + 0.5);
  }

  async getStockLevels(codes) {
    const result = {};
    for (const code of codes) result[code] = this.generate(code, this.forecastMap.get(code) || 0);
    return result;
  }

  async getStockLevel(code) {
    return this.generate(code, this.forecastMap.get(code) || 0);
  }

  async healthCheck() {
    return { ok: true, latencyMs: 1, provider: 'mock' };
  }
}

class TtlCache {
  constructor(ttlMs) {
    this.ttlMs = ttlMs;
    this.items = new Map();
  }
  get(key) {
    const entry = this.items.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expires) {
      this.items.delete(key);
      return undefined;
    }
    return entry.value;
  }
  set(key, value) {
    this.items.set(key, { value, expires: Date.now() + this.ttlMs });
  }
}

class RestStockProvider {
  constructor() {
    this.provider = 'rest';
    this.baseUrl = env('WMS_BASE_URL').replace(/\/+$/, '');
    this.apiKey = env('WMS_API_KEY');
    this.timeoutMs = Number(env('WMS_TIMEOUT_MS', '5000') || 5000) || DEFAULT_TIMEOUT_MS;
    this.cache = new TtlCache(Number(env('WMS_CACHE_TTL_MS', '60000') || 60000) || DEFAULT_CACHE_TTL_MS);
  }

  headers() {
    const headers = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    return headers;
  }

  requireUrl() {
    if (!this.baseUrl) throw new Error('WMS_BASE_URL not configured');
  }

  async request(method, path, body) {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers(),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    return response;
  }

  async getStockLevels(codes) {
    this.requireUrl();
    const sorted = [...codes].sort();
    const key = `bulk:${sorted.join(',')}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const response = await this.request('POST', '/stock/bulk', { codes: sorted });
    if (response.status >= 400) {
      throw new Error(`WMS API error: ${response.status} ${(await response.text()).slice(0, 200)}`);
    }
    const data = await response.json();
    const result = {};
    if (data.stock && typeof data.stock === 'object' && !Array.isArray(data.stock)) {
      for (const [code, qty] of Object.entries(data.stock)) result[code.toUpperCase()] = Number(qty || 0);
    } else if (Array.isArray(data)) {
      for (const item of data) {
        if (item.code && typeof item.qty === 'number') result[item.code.toUpperCase()] = item.qty;
      }
    }
    this.cache.set(key, result);
    return result;
  }

  async getStockLevel(code) {
    this.requireUrl();
    const key = `single:${code.toUpperCase()}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const response = await this.request('GET', `/stock/${code.toUpperCase()}`);
    if (response.status === 404) return 0;
    if (response.status >= 400) {
      throw new Error(`WMS API error: ${response.status} ${(await response.text()).slice(0, 200)}`);
    }
    const data = await response.json();
    let qty = 0;
    for (const field of ['qty', 'stock', 'quantity']) {
      if (typeof data[field] === 'number') { qty = data[field]; break; }
    }
    this.cache.set(key, qty);
    return qty;
  }

  async healthCheck() {
    if (!this.baseUrl) return { ok: false, error: 'WMS_BASE_URL not configured', provider: 'rest' };
    const start = Date.now();
    try {
      const response = await this.request('GET', '/health');
      return { ok: response.status < 400, latencyMs: Date.now() - start, provider: 'rest', status: response.status };
    } catch (err) {
      return { ok: false, error: err.message, latencyMs: Date.now() - start, provider: 'rest' };
    }
  }
}

function createProvider(forecasts = []) {
  const kind = (env('STOCK_PROVIDER', 'mock') || 'mock').toLowerCase();
  if (kind === 'rest') return new RestStockProvider();
  if (kind === 'database') throw new Error('Database provider not yet implemented. Use "mock" or "rest".');
  return new MockStockProvider(forecasts);
}

module.exports = { jsStringHash, MockStockProvider, RestStockProvider, createProvider };
