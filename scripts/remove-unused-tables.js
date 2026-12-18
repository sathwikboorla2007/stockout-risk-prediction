'use strict';
// Removes database tables the app no longer uses (user_history, uploads, transactions).
// Run it once on an existing database:   npm run remove-unused-tables
// It is safe to run again. It does not touch products, sales or the model.
const db = require('../src/db');

const UNUSED = ['user_history', 'uploads', 'transactions'];

async function main() {
  for (const table of UNUSED) {
    await db.getPool().query(`DROP TABLE IF EXISTS \`${table}\``);
    console.log(`Dropped table ${table} (if it existed).`);
  }
  console.log('Done.');
}

main()
  .catch((err) => {
    console.error(`Failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => db.close());
