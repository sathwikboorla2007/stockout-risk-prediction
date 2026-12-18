'use strict';
// Settings from the .env file (or the environment). Variables that are already
// set in the environment are not replaced by the .env file.
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  require('dotenv').config({ path: envFile });
}

function env(name, fallback = '') {
  const value = process.env[name];
  if (value === undefined || value === null) return fallback;
  return String(value).trim();
}

function projectPath(value) {
  return path.isAbsolute(value) ? value : path.join(ROOT, value);
}

module.exports = {
  ROOT,
  DATA_DIR: path.join(ROOT, 'data'),
  PUBLIC_DIR: path.join(ROOT, 'public'),
  SCHEMA_FILE: path.join(ROOT, 'schema.sql'),
  ORIGINAL_XLSX: path.join(ROOT, 'scripts', 'Online Retail.xlsx'),
  env,
  projectPath,
};
