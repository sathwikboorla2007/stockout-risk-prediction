'use strict';
// Search, mock stock and AI-reply parsing. No database needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildIndex, searchProducts } = require('../src/products');
const { MockStockProvider, jsStringHash } = require('../src/stock');
const { parseExplanationResponse } = require('../src/gemini');

const PRODUCTS = [
  { code: '85123A', name: 'WHITE HANGING HEART T-LIGHT HOLDER' },
  { code: '22086', name: "PAPER CHAIN KIT 50'S CHRISTMAS" },
  { code: '22197', name: 'POPCORN HOLDER' },
];
const INDEX = buildIndex(PRODUCTS);

test('search by start of name', () => {
  assert.deepEqual(searchProducts(INDEX, 'wh').map((p) => p.code), ['85123A']);
});

test('search by words in name', () => {
  assert.deepEqual(searchProducts(INDEX, 'hanging heart').map((p) => p.code), ['85123A']);
});

test('empty search returns nothing', () => {
  assert.deepEqual(searchProducts(INDEX, '   '), []);
});

test('js hash matches the old JavaScript version', () => {
  assert.equal(jsStringHash('ab'), 3105); // ((97 * 31) + 98)
});

test('mock stock is deterministic and zero without a forecast', async () => {
  const mock = new MockStockProvider([{ code: 'X', predicted_demand: 10 }]);
  assert.equal(await mock.getStockLevel('X'), await mock.getStockLevel('X'));
  assert.equal(await mock.getStockLevel('NO_FORECAST'), 0);
});

test('AI reply without JSON uses the fallback', () => {
  assert.equal(parseExplanationResponse('no json here').confidence, 'MEDIUM');
});

test('AI reply with JSON is read', () => {
  const text = '{"summary": "s", "drivers": ["a"], "risks": ["b"], "confidence": "high"}';
  assert.equal(parseExplanationResponse(text).confidence, 'HIGH');
});
