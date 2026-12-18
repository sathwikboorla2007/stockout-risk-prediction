# Stockout Risk Predictor

Forecast next week’s sales for each product, compare demand with available stock, and identify which items need replenishment first.

This project implements **gradient-boosted regression trees in JavaScript**. A Node.js worker trains the model, MySQL stores sales and model parameters, and an Express API serves forecasts to a browser dashboard. The same application handles new invoices, retraining, validation, and Excel reports.

[Quick start](#quick-start) · [Model results](#model-results) · [Data pipeline](#data-pipeline) · [API](#api) · [Demo walkthrough](DEMO.md)

## A forecast in practice

In the bundled dataset, product **85123A** sold 1,321, 904, 730, and 672 units in its last four weeks. The four-week average suggests 907 units. The trained model predicts **581 units** for the week starting December 12, 2011.

| Stock on hand | Forecast | Risk | Expected shortage | Suggested order |
|---:|---:|---|---:|---:|
| 100 | 581 | High | 481 | 507 |
| 700 | 581 | Medium | 0 | 0 |
| 1,500 | 581 | Low | 0 | 0 |

Changing stock changes the risk and order suggestion. The demand estimate stays the same because current inventory is not a model input. The stock values above illustrate three scenarios.

## What you can do

| View | Capabilities |
|---|---|
| **Dashboard** | Review weekly demand, risk distribution, shortages, and suggested orders. The default view shows the 50 highest forecasts. Search and risk filters cover the entire catalogue. |
| **Inventory** | Select a stock quantity to override it in the current browser. Restore the original value at any time. Export all high-risk products to Excel, including the stock source for each row. |
| **Product search** | Find an item by name or code, try a stock level, inspect the last 12 weeks of demand, and review the forecast inputs. |
| **Model analytics** | Compare predicted and actual weekly totals, inspect individual weekly values, and compare model performance with a moving average. |
| **Dataset & training** | Review coverage, preprocessing, model settings, excluded weeks, and recorded training runs. |
| **Add data** | Import CSV or Excel invoices, monitor the background job, and refresh predictions after training. |

The interface includes light and dark themes. The optional Gemini integration explains results. Forecasting works without an AI API key.

> [!IMPORTANT]
> This is a local portfolio demo. The login screen and payment notice are illustrative. There is no authentication, authorization, or payment processing. Upload and deletion endpoints can modify stored data. Use a dedicated demo database and keep the server off the public internet.

## Quick start

Use **Node.js 22**, npm, and a running **MySQL 8** server. Run the commands from the repository directory containing `package.json`.

### 1. Install dependencies

```sh
npm ci
```

### 2. Configure MySQL

Create an empty database using a MySQL client.

```sql
CREATE DATABASE IF NOT EXISTS retail_stockout CHARACTER SET utf8mb4;
```

Copy [`.env.example`](.env.example) to `.env`. In PowerShell, run `Copy-Item .env.example .env`. On macOS or Linux, run `cp .env.example .env`. Skip this step if you already have a configured `.env`.

Set the connection details for your own MySQL account. The account needs permission to read and write data and create, rename, and drop tables in this database.

```dotenv
PORT=3000
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_USER=your_mysql_user
MYSQL_PASSWORD=your_mysql_password
MYSQL_DATABASE=retail_stockout
MYSQL_SSL=false
STOCK_PROVIDER=mock
```

For a hosted database, follow the provider’s TLS requirements. Use `MYSQL_SSL=true` or set `MYSQL_SSL_CA` to the provider’s CA certificate path. Keep credentials in `.env` and out of Git.

### 3. Load the bundled model and start the app

For a **new demo database**, run the following once.

```sh
npm run seed
npm start
```

Open [localhost:3000](http://localhost:3000), select **Log in as demo user**, and search for `85123A`. Enter `100` as current stock and select **Predict** to reproduce the first example. On subsequent launches, run only `npm start`.

> [!WARNING]
> Seeding replaces the product index, weekly sales, model, and metrics with the files in `data/`. It preserves raw invoices. Running it after uploads can hide those changes until the next database rebuild. Back up any database you want to keep.

### 4. Train from the original workbook

This step is optional. To reproduce the bundled model, place [Online Retail.xlsx](https://doi.org/10.24432/C5BW33) at `scripts/Online Retail.xlsx` if it is missing.

```sh
npm run retrain
```

This writes `weekly_history.csv`, `products.json`, `model_trees.json`, and `metrics.json` to `data/`. It leaves the running database unchanged. To publish these files to a fresh demo database, run `npm run seed` and restart the server. To train on another compatible file, run `node scripts/retrain.js "path/to/sales.xlsx"`.

## Model results

These results come from the [bundled evaluation](data/metrics.json) for the original Online Retail workbook. The live dashboard reflects the most recent database training run and can differ after uploads or deletions.

| Dataset measure | Value |
|---|---:|
| Original transaction lines | 541,909 |
| Lines retained after initial cleaning | 538,959 |
| Products in the weekly model table | 3,794 |
| Weekly periods | 54 |
| First and last week starts | 2010-11-29 to 2011-12-05 |
| Eligible examples in the final fit | 155,554 |
| Held-out product-week forecasts | 30,352 |

### Chronological validation

The validation model trains on eligible targets before the final eight eligible weeks. It predicts each held-out week using the sales available before that week. The test period runs from October 17 through December 5, 2011, by week start. This evaluates repeated **one-week-ahead** forecasts. The final model then trains on all eligible examples.

| Method | MAE in units ↓ | RMSE in units ↓ | R² ↑ |
|---|---:|---:|---:|
| Gradient-boosted trees | **25.54** | 110.42 | 0.357 |
| Four-week moving average | 26.86 | **91.58** | **0.558** |

The model lowered mean absolute error by about **4.9%** against the baseline. The moving average performed better on RMSE and R². RMSE gives more weight to large misses, which matter when planning for demand spikes.

The model also underestimated total catalogue demand in all eight validation weeks. The dashboard chart sums units across products, while the scores measure errors for individual product-week pairs. A lower average item error can coexist with a substantial shortfall in the aggregate forecast.

### Features and training

The [training code](src/model-training.js) builds ten inputs for each eligible product-week.

| Inputs | Count | Interpretation |
|---|---:|---|
| Demand lags | 4 | Units sold one, two, three, and four weeks earlier |
| Rolling means | 2 | Average demand over the previous four and eight weeks |
| Rolling standard deviation | 1 | Variation in demand over the previous four weeks |
| Calendar | 2 | Target month and ISO week number |
| Unit price | 1 | Most recent weekly price available to the predictor |

The [tree implementation](src/gbdt.js) starts from median demand and fits 150 trees using absolute-error loss. It uses a learning rate of 0.05, maximum depth of 5, up to 31 leaves per tree, and at least 20 samples per leaf. Feature values are grouped into histogram bins to evaluate candidate splits.

The importance chart reports the percentage of tree splits using each feature. It does not measure causality, direction of effect, or the accuracy lost by removing that feature.

## How stockout risk is calculated

The model predicts demand. The application rounds predictions to nonnegative whole units, then applies the following rules.

| Risk | Stock on hand |
|---|---|
| High | Below forecast demand |
| Medium | At least the forecast but below 1.5 times the forecast |
| Low | At least 1.5 times the forecast |
| No stock data | Inventory unavailable on the dashboard |

```text
Shortage        = max(0, forecast − stock)
Suggested order = max(0, round(forecast + validation MAE − stock))
```

The order calculation uses catalogue-wide MAE as a simple buffer. Risk and suggested order use different thresholds, so a medium-risk product can have a suggested order of zero. The displayed forecast range is a heuristic based on historical error, not a calibrated prediction interval.

## Data pipeline

```mermaid
flowchart TD
    A[CSV or XLSX upload] --> B[Validate columns and invoice dates]
    B --> C[Insert new invoices and update corrections]
    C --> D[(MySQL sales lines)]
    D --> E[Aggregate weekly demand and prices]
    E --> F[Build lag and rolling features]
    F --> G[Validate against a four-week average]
    G --> H[Fit final model in a Node.js worker]
    H --> I[(Weekly sales, model and metrics)]
    I --> J[Forecast next-week demand]
    K[Stock provider or manual input] --> L[Calculate stockout risk]
    J --> L
    L --> M[Dashboard and Excel report]
```

### Upload format

Use **Add data → Upload and retrain**. The uploader accepts `.csv` and `.xlsx` files up to 25 MB. It reads the first Excel worksheet. Include all eight headers below. These two synthetic rows illustrate the format.

```csv
InvoiceNo,StockCode,Description,Quantity,InvoiceDate,UnitPrice,CustomerID,Country
TEST4100,DEMO701,Ocean Blue Ceramic Mug,15,2011-11-29 10:00:00,4.95,91000,United Kingdom
TEST4101,DEMO701,Ocean Blue Ceramic Mug,18,2011-12-06 10:00:00,4.95,91001,United Kingdom
```

- **Identity.** Invoice number, stock code, and exact invoice timestamp identify a line. Reuploading an identical line skips it. Changing its quantity or price updates it. Changing the timestamp creates another line.
- **Cleaning.** The importer normalizes codes and skips invalid identifiers, dates, quantities, prices, and designated non-product codes. Use ISO dates to avoid ambiguity.
- **Aggregation.** Weeks start on Monday in UTC. For positive-price items, negative quantities on cancellation invoices beginning with `C` reduce that product’s sales for the same week. Nonpositive weekly totals contribute zero demand.
- **Missing weeks.** The weekly table fills absent sales with zero. Missing prices are filled forward and then backward within each product.
- **History.** Training uses up to 260 weeks, approximately five years. Raw invoices remain available for corrections. The original workbook covers about one year.
- **Coverage.** A week is flagged if its active product count falls below 10% of the lower median of the previous four accepted weeks. Training skips windows containing flagged weeks. Prediction uses the latest eight unflagged observations.
- **Retraining.** Continue from the next sales week when extending the dataset. After a gap, supply at least 17 consecutive weeks ending at the new latest week. Training requires eight weeks of inputs and at least nine eligible target weeks. Two sample rows alone cannot train a new model.

The quick seed loads aggregated data. On the first database update, the app can import the original workbook into `sales_lines` if the full-history marker is missing. Keep the workbook available for that step. Later uploads rebuild from stored invoices. An upload can therefore introduce historical corrections as well as new products.

### Check an upload

Use a disposable database. Upload a file with a unique product code, wait for the training job to finish, and find the product through **Product search**. The default dashboard shows only the top 50. Upload the same file again to check duplicate handling. Then change one quantity while keeping its invoice key unchanged and verify that the job reports an update.

## Architecture and code map

| Component | Implementation |
|---|---|
| Browser interface | [HTML](public/index.html), [dashboard logic](public/js/index.js), [analytics and inventory](public/js/analytics.js), CSS and SVG |
| HTTP API | [Express routes](src/app.js) and [server startup](src/index.js) |
| Data access | [MySQL connection pool](src/db.js), [store](src/store.js), and [schema](schema.sql) |
| Ingestion | [ExcelJS and CSV parsing, validation and aggregation](src/training.js) |
| Background execution | [Job tracking](src/jobs.js) and [training worker](src/train-worker.js) |
| Inference | [Feature construction and scoring](src/forecast.js) and [catalogue forecast cache](src/forecasts.js) |
| Integrations | [Stock providers](src/stock.js) and [optional explanations](src/gemini.js) |
| Reproducibility | [Workbook training](scripts/retrain.js), [database seeding](scripts/seed.js), [tests](tests/) |

MySQL stores raw invoices in `sales_lines`, aggregated observations in `weekly_sales`, the search index in `products` and `product_words`, and the trained trees in `model`. The `metrics` record includes evaluation results and prior run summaries. `app_state` tracks initialization.

### Inventory and optional services

The source workbook records sales but does not supply current warehouse balances. The default `STOCK_PROVIDER=mock` generates deterministic simulated stock based on product codes and forecasts. Dashboard risk counts therefore demonstrate the workflow and should not be interpreted as observed historical stockouts.

- **Manual stock** persists in browser storage for dashboard edits. Entering stock in Product search applies only to that prediction.
- **Warehouse integration** uses `STOCK_PROVIDER=rest`, `WMS_BASE_URL`, and optionally `WMS_API_KEY`. The provider expects `GET /health`, `GET /stock/:code`, and `POST /stock/bulk`. Timeout and cache settings are listed in [the environment template](.env.example).
- **Gemini explanations** use `GEMINI_API_KEY` when configured. Requesting an explanation can send product details, sales history, stock, and forecast inputs to the external service. Leave the key unset for a local fallback.

## API

With the server running, try a prediction in PowerShell.

```powershell
$body = @{ product = "85123A"; current_stock = 100 } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "http://localhost:3000/predict" -ContentType "application/json" -Body $body
```

Selected response fields for the bundled model

```json
{
  "method": "model",
  "stock_code": "85123A",
  "next_week": "2011-12-12",
  "predicted_demand": 581,
  "current_stock": 100,
  "risk": "HIGH RISK",
  "stock_source": "manual"
}
```

| Method | Route | Purpose |
|---|---|---|
| GET | `/health` | Check database connectivity and product count |
| GET | `/products?q=white` | Search names and stock codes |
| GET | `/forecasts` | Retrieve catalogue demand forecasts and provider stock |
| GET | `/history/:product` | Retrieve weekly observations and the next forecast |
| POST | `/predict` | Predict demand and risk for one product |
| GET | `/metrics` | Retrieve scores, weekly trends, feature splits, and training history |
| GET | `/stock/health`, `/stock/bulk`, `/stock/:product` | Check the provider and read inventory |
| GET | `/gemini/health` | Check the optional explanation service |
| POST | `/explain` | Request a forecast explanation |
| POST | `/reports/high-risk.xlsx` | Export selected high-risk rows as a workbook |
| POST | `/upload/start`, `/upload/chunk`, `/upload/finish` | Upload a file in chunks |
| POST | `/upload` | Submit a complete base64-encoded file |
| GET | `/upload/status` | Check the current or most recent background job |
| DELETE | `/products/:product` | Permanently delete a product and its sales, then retrain |
| POST | `/admin/remove-data-after?date=YYYY-MM-DD` | Delete sales with week starts after a cutoff and rebuild |

## Tests and troubleshooting

Run `npm test` from the repository root. The Node.js test suite covers model scoring, risk boundaries, date parsing, weekly aggregation, search, upload replay, corrections, validation metrics, and training history. The MySQL integration test runs when `MYSQL_HOST` is set. It expects a database seeded with the retail catalogue.

| Symptom | What to check |
|---|---|
| Server cannot connect | Check the database name, account permissions, host, port, and TLS settings. |
| Model missing | Seed a fresh database or complete a full training upload. |
| Dashboard differs from the example | Compare the source, latest sales week, and training history in **Dataset & training**. |
| New item missing from the dashboard | Clear any filters and search the full catalogue by stock code. |
| Validation details missing on an older database | Run `node scripts/evaluate.js`. It verifies the reconstructed model and errors before saving missing metrics. |
| Upload rejected for a date gap | Check the latest stored sales week and provide consecutive data. |

## Limitations

- The model learns from recorded sales. Lost sales during stockouts are not directly observable.
- The risk rules cover one week. They do not model supplier lead times, minimum order sizes, or target service levels.
- Sparse coverage detection is a heuristic. A genuine slowdown may resemble an incomplete upload.
- Historical sales, counts, and validation scores can change after corrections. Compare runs over the same period and product mix when evaluating model improvements.

## Dataset and licensing

Chen, D. (2015). [Online Retail](https://doi.org/10.24432/C5BW33). UCI Machine Learning Repository. The dataset is available under [Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/). This project cleans the invoice records and derives weekly product sales, search data, and model inputs.

The source code is marked `UNLICENSED` in [package.json](package.json). The dataset license applies separately.
