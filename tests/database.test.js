'use strict';
// Database checks. They run only when MYSQL_HOST is set in .env.
const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/config');

const skip = !process.env.MYSQL_HOST;

test('connect and search', { skip }, async () => {
  const db = require('../src/db');
  const store = require('../src/store');
  await db.applySchema();
  const names = (await store.searchProductsDb('wh', 50)).map((p) => p.name);
  assert.ok(names.includes('WHITE HANGING HEART T-LIGHT HOLDER'));
  await db.close();
});
