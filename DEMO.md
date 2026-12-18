# Stockout Risk Predictor

## A short demo for LinkedIn

Run `npm start` with the configured MySQL database and open [the local dashboard](http://localhost:3000). Use **Log in as demo user**. This screen collects no credentials or payments. The app has no access controls. Record a local walkthrough and keep the write-enabled API and .env file private.

1. Point out the sales dates and the simulated stock label. The forecast is for the week after the data ends.
2. Select **High** to find shortages. Search for **85123A** in **Product search**, enter **100** units and click **Predict**. Compare the weekly chart, risk and suggested order. Increase stock to **1500** and repeat to show how risk changes.
3. Open **Add data** to show the import format. Use a separate demo database for uploads or deletion. Both operations change stored data.

## Showing model performance

Open **Model analytics**. MAE and RMSE measure errors in units for individual product-week forecasts. R² measures fit relative to predicting the sample mean, and can be negative. Weekly chart lines sum across the catalogue, so their distance is a different measure from the average absolute product error. The feature chart counts internal tree splits and does not measure causal effects.

Open **Dataset & training** for weekly coverage, training settings and saved runs. The initial workbook and uploaded sales may have different invoice counts and coverage. Only compare their scores with that context. Future successful uploads append the prior measurements. Running the seed command resets the database history to the bundled snapshot.

In **Dashboard**, select a stock number to save an override in this browser. Use **Use original** to restore the provider value. Explicit stock in **Product search** applies to that prediction only. **Export high risk to Excel** exports every high-risk product regardless of the active search or filter. Stock source is included in the export. The dark mode preference is local to this browser.

## Adding sales

Upload a CSV or the first worksheet of an XLSX file up to 25 MB. Use the eight column headers shown on the page and ISO dates (YYYY-MM-DD). A matching invoice number, product code and timestamp updates the existing line. Identical lines are skipped. Use distinct timestamps or invoice numbers for separate sales of the same product. Weekly demand uses positive-price sales less cancellation invoices (C prefix) for the same product and week. Negative weekly totals are treated as zero.

The training window covers up to 260 Monday-based weeks. Raw invoices remain available for corrections. Upload the next week in sequence or provide at least 17 consecutive weeks ending at the new date when starting a separate period. Training requires eight weeks of inputs and at least nine usable target weeks. Eight targets are held out for validation.

If the number of selling products drops below a tenth of the lower median of the last four accepted weeks, the app flags that week as potentially incomplete. Training skips examples that contain it. At prediction time the model uses the latest eight unflagged weeks. The four-week average is only a benchmark. Inventory is simulated unless you enter stock or connect a warehouse provider. Stock affects risk and ordering, never the demand prediction.

## Reproducing the model

Run `npm run retrain` to rebuild local artifacts from `scripts/Online Retail.xlsx`. See `data/metrics.json` for its SHA-256, row count and chronological test errors. The first fit excludes the last eight target weeks. Each validation prediction uses only previous sales. The final 150-tree model fits all eligible weeks. Its ten features cover four demand lags, rolling averages and variability, month, ISO week and unit price. Forecasts are rounded before computing stock risk.

`npm run seed` replaces the derived MySQL dashboard tables with these files. Restart the server afterward to clear cached predictions. Raw sales lines are preserved. A later upload retrains from those stored invoices, including earlier uploads.
