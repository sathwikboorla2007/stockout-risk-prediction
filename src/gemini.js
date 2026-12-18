'use strict';
// AI explanations for a forecast, using the Gemini REST API (text only).
const { env } = require('./config');

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_RATE_LIMIT = 10; // requests per minute (free Gemini tiers allow only a few)
const CACHE_TTL_MS = 10 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const API_URL = 'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent';

// Token bucket: at most `perMinute` requests per minute.
class RateLimiter {
  constructor(perMinute = DEFAULT_RATE_LIMIT) {
    this.capacity = Number(perMinute);
    this.tokens = Number(perMinute);
    this.refillPerMs = Number(perMinute) / 60000;
    this.last = Date.now();
  }
  refill() {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + (now - this.last) * this.refillPerMs);
    this.last = now;
  }
  tryConsume() {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
  retryAfterMs() {
    this.refill();
    if (this.tokens >= 1) return 0;
    return Math.ceil((1 - this.tokens) / this.refillPerMs);
  }
}

const fixed = (n, digits) => Number(n).toFixed(digits);

// Text of a Gemini reply. Fails with the finish reason if the reply is empty (for example, cut off).
function replyText(raw) {
  const body = JSON.parse(raw);
  const candidate = body.candidates?.[0];
  const text = (candidate?.content?.parts || []).map((part) => part.text || '').join('');
  if (!text.trim()) {
    throw new Error(`Empty reply${candidate?.finishReason ? ` (finish reason: ${candidate.finishReason})` : ''}`);
  }
  return text;
}

function cacheKey(data) {
  return [data.code, data.nextWeek, Number(data.predictedDemand).toFixed(1), data.currentStock, data.risk].join('|');
}

function buildExplanationPrompt(data) {
  const history = (data.history || []).map((w) => (w.demand ?? 0)).slice(-12);
  const historyText = history.map(String).join(', ');
  const f = data.features;
  const trend = f.rolling_mean_4 - f.rolling_mean_8;
  const trendDirection = trend > 5 ? 'rising' : trend < -5 ? 'falling' : 'stable';
  const cv = f.rolling_mean_4 > 0 ? f.rolling_std_4 / f.rolling_mean_4 : 0;
  const volatility = cv > 0.5 ? 'high' : cv > 0.25 ? 'moderate' : 'low';
  return `You are a supply chain analyst. Explain this demand forecast in plain English for a warehouse manager.

PRODUCT: ${data.productName} (${data.code})
FORECAST WEEK: ${data.nextWeek}
PREDICTED DEMAND: ${fixed(data.predictedDemand, 0)} units
CURRENT STOCK: ${data.currentStock} units
RISK LEVEL: ${data.risk}

KEY METRICS:
- Recent 4-week average: ${fixed(f.rolling_mean_4, 0)} units (trend: ${trendDirection})
- 8-week baseline average: ${fixed(f.rolling_mean_8, 0)} units
- Demand volatility: ${volatility} (4-week std dev: ${fixed(f.rolling_std_4, 1)})
- Last 4 weeks actual: ${f.lag_4}, ${f.lag_3}, ${f.lag_2}, ${f.lag_1}
- Current unit price: $${fixed(f.UnitPrice, 2)}
- Seasonality: Month ${f.month}, ISO Week ${f.week_of_year}

RECENT HISTORY (12 weeks): ${historyText} units

INSTRUCTIONS:
- Write 3-4 sentences maximum. Report item quantities in whole units.
- Focus on actionable insights: why this forecast, what to watch
- Avoid technical ML jargon (no "features", "model", "trees")
- Be specific about drivers (price, seasonality, trend, volatility)
- Mention risk context if stock is low

OUTPUT FORMAT (JSON only, no markdown):
{
  "summary": "One-sentence executive summary of the forecast",
  "drivers": ["Specific driver 1", "Specific driver 2", "Specific driver 3"],
  "risks": ["Risk factor to monitor", "Another risk factor"],
  "confidence": "HIGH|MEDIUM|LOW"
}`;
}

function fallbackExplanation() {
  return {
    summary: 'AI explanation unavailable. Demand was predicted by the trained gradient-boosted trees.',
    drivers: ['Recent sales history', 'Seasonal patterns', 'Price levels'],
    risks: ['Forecast uncertainty', 'Demand volatility'],
    confidence: 'MEDIUM',
  };
}

function isEmpty(value) {
  if (value === null || value === undefined || value === '' || value === false || value === 0) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

// Pull the JSON out of the reply. Falls back to a generic explanation if it can't be read.
function parseExplanationResponse(text) {
  try {
    const match = /\{[\s\S]*\}/.exec(text);
    if (!match) throw new Error('No JSON found in response');
    const parsed = JSON.parse(match[0]);
    for (const field of ['summary', 'drivers', 'risks', 'confidence']) {
      if (isEmpty(parsed[field])) throw new Error(`Missing field: ${field}`);
    }
    const confidence = String(parsed.confidence).toUpperCase();
    parsed.confidence = ['HIGH', 'MEDIUM', 'LOW'].includes(confidence) ? confidence : 'MEDIUM';
    const drivers = Array.isArray(parsed.drivers) ? parsed.drivers : [];
    const risks = Array.isArray(parsed.risks) ? parsed.risks : [];
    parsed.drivers = drivers.slice(0, 3).map((d) => String(d).slice(0, 150));
    parsed.risks = risks.slice(0, 3).map((r) => String(r).slice(0, 150));
    parsed.summary = String(parsed.summary).slice(0, 300);
    return parsed;
  } catch (err) {
    console.log(`Failed to parse Gemini response: ${err.message}. Reply started with: ${String(text).slice(0, 200)}`);
    return fallbackExplanation();
  }
}

class GeminiService {
  constructor() {
    this.apiKey = env('GEMINI_API_KEY');
    this.modelName = env('GEMINI_MODEL', DEFAULT_MODEL) || DEFAULT_MODEL;
    this.limiter = new RateLimiter(Number(env('GEMINI_RATE_LIMIT', String(DEFAULT_RATE_LIMIT))) || DEFAULT_RATE_LIMIT);
    this.retryMs = Number(env('GEMINI_RETRY_MS', '1500')) || 1500;
    this.cache = new Map(); // explanations already received, so reopening a product costs no call
  }

  isConfigured() {
    return Boolean(this.apiKey);
  }

  async call(prompt) {
    const url = API_URL.replace('{model}', encodeURIComponent(this.modelName));
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 2048 },
        }),
        signal: AbortSignal.timeout(30000),
      });
      const text = await response.text();
      if (response.status < 400) return replyText(text);
      lastError = new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
      lastError.status = response.status;
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt === 3) break;
      await sleep(this.retryMs * 2 ** (attempt - 1)); // wait longer each time
    }
    throw lastError;
  }

  async generateExplanation(data) {
    if (!this.isConfigured()) {
      return { ...fallbackExplanation(), generatedAt: new Date().toISOString(), source: 'fallback', note: 'GEMINI_API_KEY not configured' };
    }
    const key = cacheKey(data);
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

    if (!this.limiter.tryConsume()) {
      const retry = this.limiter.retryAfterMs();
      return {
        ...fallbackExplanation(), generatedAt: new Date().toISOString(), source: 'rate_limited',
        note: `too many requests in one minute; try again in ${Math.ceil(retry / 1000)}s`, retryAfterMs: retry,
      };
    }
    try {
      const explanation = parseExplanationResponse(await this.call(buildExplanationPrompt(data)));
      const value = { ...explanation, generatedAt: new Date().toISOString(), source: 'gemini', model: this.modelName };
      this.cache.set(key, { at: Date.now(), value });
      return value;
    } catch (err) {
      console.log(`Gemini API error for ${data.code}: ${err.message}`);
      const note = err.status === 429
        ? 'Gemini rate limit reached; wait a minute and try again'
        : `API error: ${err.message}`;
      return { ...fallbackExplanation(), generatedAt: new Date().toISOString(), source: 'error', note };
    }
  }

  async healthCheck() {
    if (!this.isConfigured()) return { ok: false, configured: false, error: 'GEMINI_API_KEY not set' };
    try {
      await this.call('Reply "ok"');
      return { ok: true, configured: true, model: this.modelName, latencyMs: 0 };
    } catch (err) {
      return { ok: false, configured: true, error: err.message };
    }
  }
}

let service = null;
function getGemini() {
  if (!service) service = new GeminiService();
  return service;
}

module.exports = { GeminiService, RateLimiter, buildExplanationPrompt, parseExplanationResponse, fallbackExplanation, getGemini };
