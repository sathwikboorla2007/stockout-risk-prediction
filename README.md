# Stockout Risk Predictor (Node.js version)

A web app that forecasts next week's demand for each product and flags stockout risk.
It runs on Node.js (Express), stores everything in MySQL, and serves the dashboard from `public/`.
It is a port of the earlier FastAPI version and gives the same forecasts.

## What's inside

| Path | Purpose |
|---|---|
| `src/app.js` | The Express server: every web address the dashboard uses |
| `src/index.js` | Starts the server |
| `src/forecast.js`, `src/products.js`, `src/stock.js` | Forecast, product search and stock levels |
| `src/store.js`, `src/db.js` | MySQL reads and writes |
| `src/training.js`, `src/gbdt.js`, `src/jobs.js` | Add data (upload) and Delete, which retrain the model in the background |
| `src/gemini.js` | AI explanations (optional) |
| `scripts/seed.js` | Quick start: loads the files in `data/` into MySQL |
| `scripts/retrain.js` | Rebuilds `data/` and the model from the raw Online Retail file |
| `scripts/remove-unused-tables.js` | Drops old tables the app no longer uses |
| `schema.sql` | Database tables (created automatically on start) |
| `public/` | The dashboard |
| `tests/` | Automated checks |

## Run it on your computer

1. Install Node.js 18 or newer (22 recommended).
2. Create the settings file: copy `.env.example` to `.env` and fill in the MySQL values.
3. Install the packages:
   ```
   npm install
   ```
4. Load the data (one of these):
   - Quick start: `npm run seed`
   - Full history: start the server and use **Add data** to upload the Excel file.
5. Start the server:
   ```
   npm start
   ```
6. Open http://localhost:3000.

## Run the checks

```
npm test
```
The database tests run only when `MYSQL_HOST` is set in `.env`.

## Model analytics and inventory

See [the walkthrough](DEMO.md) for the validation charts, training history, stock overrides and Excel reports. On a pre-analytics database, run `node scripts/evaluate.js` once to rebuild missing validation measurements. It checks that the stored model and reported errors match before updating metrics. For an older seed created with rounded CSV prices, rerun training from the original workbook if verification fails. Keep the live database intact unless you intend to reset it.

## Main features

- **Predict:** type a product name or code, optionally enter the current stock, and click Predict.
- **View forecast details:** AI explanation for a prediction (needs `GEMINI_API_KEY`; otherwise a standard explanation is shown).
- **Add data:** upload a file with the Online Retail columns. New rows are added, duplicate rows are skipped, changed rows are updated, and the model is retrained.
- **Delete product:** removes a product and its sales history from the database and retrains the model. Deleting cannot be undone.

## Tables

`products`, `product_words`, `weekly_sales`, `sales_lines`, `model`, `metrics`, `app_state`.
The earlier tables `user_history`, `uploads` and `transactions` were removed. On an existing
database, run `npm run remove-unused-tables` once to drop them.

## Web addresses

| Method | Address | What it does |
|---|---|---|
| GET | `/products?q=` | Product search |
| POST | `/predict` | Forecast and risk for one product |
| GET | `/forecasts` | Forecast for every product |
| GET | `/history/:product` | Past weeks and forecast for one product |
| GET | `/metrics` | Model accuracy and data summary |
| GET | `/health` | Server and database status |
| GET | `/stock/bulk`, `/stock/:product`, `/stock/health` | Stock levels |
| POST | `/explain`, GET `/gemini/health` | AI explanation |
| POST | `/upload/start`, `/upload/chunk`, `/upload/finish` | Upload a file in pieces (used by the dashboard) |
| POST | `/upload` | Upload a whole file as base64 |
| GET | `/upload/status` | Progress of the current upload or delete |
| DELETE | `/products/:product` | Delete a product |
| POST | `/admin/remove-data-after?date=YYYY-MM-DD` | Delete sales after a real date, then retrain |

## Notes

- The model is retrained with a JavaScript implementation of gradient-boosted trees that
  follows the original scikit-learn settings. Results are very close to the original but
  not identical, because early stopping is not used.
- Keep `.env` out of version control. It holds database and API secrets.
