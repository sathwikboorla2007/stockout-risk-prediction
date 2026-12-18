'use strict';
// Gemini client with a stubbed API: retries, empty replies, and the reply cache. No network needed.
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.GEMINI_API_KEY = 'test-key';
process.env.GEMINI_RETRY_MS = '1';
const { GeminiService } = require('../src/gemini');

const DATA = {
  productName: 'TEST', code: 'T1', predictedDemand: 12, currentStock: 3, risk: 'HIGH RISK',
  features: { rolling_mean_4: 10, rolling_mean_8: 9, rolling_std_4: 2, lag_1: 1, lag_2: 2, lag_3: 3, lag_4: 4, month: 1, week_of_year: 2, UnitPrice: 1 },
  history: [{ demand: 5 }], nextWeek: '2026-12-21',
};
const reply = (text) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
const GOOD = '{"summary":"Demand is rising.","drivers":["Trend"],"risks":["Stock"],"confidence":"HIGH"}';

function stubFetch(responses) {
  const original = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    const next = responses[Math.min(calls, responses.length - 1)];
    calls++;
    return typeof next === 'function' ? next() : next;
  };
  return { restore: () => { global.fetch = original; }, count: () => calls };
}

test('retries after a rate-limit response, then uses the answer', async () => {
  const stub = stubFetch([() => new Response('slow down', { status: 429 }), () => reply(GOOD)]);
  try {
    const out = await new GeminiService().generateExplanation(DATA);
    assert.equal(out.source, 'gemini');
    assert.equal(stub.count(), 2);
  } finally { stub.restore(); }
});

test('an empty reply explains why it failed', async () => {
  const stub = stubFetch([() => reply('   ')]);
  try {
    const out = await new GeminiService().generateExplanation({ ...DATA, code: 'T2' });
    assert.equal(out.source, 'error');
    assert.match(out.note, /Empty reply/);
  } finally { stub.restore(); }
});

test('a repeated product is answered from the cache', async () => {
  const stub = stubFetch([() => reply(GOOD)]);
  try {
    const service = new GeminiService();
    await service.generateExplanation({ ...DATA, code: 'T3' });
    const again = await service.generateExplanation({ ...DATA, code: 'T3' });
    assert.equal(again.source, 'gemini');
    assert.equal(stub.count(), 1);
  } finally { stub.restore(); }
});
