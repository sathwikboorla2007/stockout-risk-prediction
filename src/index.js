'use strict';
// Starts the server:  npm start   then open http://localhost:3000
const { app } = require('./app');
const db = require('./db');
const store = require('./store');

const PORT = Number(process.env.PORT || 3000);

async function main() {
  try {
    await db.applySchema();
    console.log('Connected to MySQL');
  } catch (err) {
    console.error(`Could not connect to MySQL: ${err.message}`);
    console.error('Check the MYSQL_* settings in your .env file.');
    process.exit(1);
  }
  try {
    await store.getModel();
    console.log('Trained model loaded');
  } catch (err) {
    console.warn('No trained model in the database yet. Run: npm run seed, or upload data on the Add data page.');
  }
  const server = app.listen(PORT, () => console.log(`Stockout Risk Predictor running at http://localhost:${PORT}`));
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Another copy of this server may still be running.`);
      console.error('Stop that process, or set a different PORT in your .env file (for example PORT=3001).');
    } else {
      console.error(err);
    }
    process.exit(1);
  });
}

main();
