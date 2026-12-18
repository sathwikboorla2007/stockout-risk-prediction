'use strict';
// MySQL connection pool (mysql2). All datetimes are stored and read as UTC.
const fs = require('fs');
const mysql = require('mysql2/promise');
const { SCHEMA_FILE, env, projectPath } = require('./config');

let pool = null;

class DatabaseNotConfigured extends Error {}
class DatabaseError extends Error {}

function connectionSsl() {
  const ca = env('MYSQL_SSL_CA');
  if (ca) return { ca: fs.readFileSync(projectPath(ca)) };
  if (['true', '1', 'yes'].includes(env('MYSQL_SSL').toLowerCase())) return {};
  return undefined;
}

function getPool() {
  if (pool) return pool;
  const host = env('MYSQL_HOST');
  if (!host) {
    throw new DatabaseNotConfigured('MYSQL_HOST is not set. Add the MySQL settings to your .env file.');
  }
  pool = mysql.createPool({
    host,
    port: Number(env('MYSQL_PORT', '3306') || 3306),
    user: env('MYSQL_USER', 'root'),
    password: env('MYSQL_PASSWORD'),
    database: env('MYSQL_DATABASE', 'retail_stockout'),
    charset: 'utf8mb4',
    timezone: 'Z',            // DATETIME values are UTC Date objects
    connectionLimit: 10,
    waitForConnections: true,
    ssl: connectionSsl(),
    multipleStatements: false,
  });
  return pool;
}

// Wrap driver errors so the HTTP layer can answer with 503 like the Python version.
async function wrap(promise) {
  try {
    return await promise;
  } catch (err) {
    throw new DatabaseError(err.message);
  }
}

// Read query -> array of row objects.
async function run(sql, params = []) {
  const [rows] = await wrap(getPool().query(sql, params));
  return rows;
}

// Write query -> number of affected rows.
async function execute(sql, params = []) {
  const [result] = await wrap(getPool().query(sql, params));
  return result.affectedRows;
}

// Runs fn(connection) inside one transaction.
async function transaction(fn) {
  const conn = await wrap(getPool().getConnection());
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (err instanceof DatabaseError) throw err;
    throw new DatabaseError(err.message);
  } finally {
    conn.release();
  }
}

// Creates any missing tables from schema.sql. Existing tables and data are not changed.
async function applySchema() {
  const lines = fs.readFileSync(SCHEMA_FILE, 'utf8').split(/\r?\n/)
    .filter((l) => !l.trim().startsWith('--'));
  const statements = lines.join('\n').split(';').map((s) => s.trim()).filter(Boolean);
  for (const statement of statements) {
    await wrap(getPool().query(statement));
  }
}

async function close() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = {
  DatabaseNotConfigured, DatabaseError, getPool, run, execute, transaction, applySchema, close,
};
