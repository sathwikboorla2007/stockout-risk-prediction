"""Adds sales data to MySQL and retrains the model, using little memory.

Memory plan (for small hosts such as Render's 512 MB free plan):
- The file is read in chunks, never all at once.
- Sales are added up per product per week inside MySQL, so the individual lines are not loaded into Python.
- Training rows are built with numpy arrays instead of one Python object per row.
- Database writes are sent in small batches.
"""
import hashlib
import json
import math
import re
import sys
from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd
from sqlalchemy import text

from . import db, store
from .config import ORIGINAL_XLSX, ROOT

sys.path.insert(0, str(ROOT / "scripts"))
from retrain import FEATURES, MIN_HISTORY_WEEKS, WINDOW_WEEKS, build_weekly_table, is_product, new_model  # noqa: E402

COLUMNS = ["InvoiceNo", "StockCode", "Description", "Quantity", "InvoiceDate", "UnitPrice", "CustomerID", "Country"]
CHUNK_ROWS = 20000
BATCH = 2000
LOADED_MARKER = "original_loaded"
FULL_DATA_MIN_ROWS = 100000  # an upload this large is treated as the full Online Retail data
NOT_LOADED_MESSAGE = ("The full Online Retail data is not in the database yet. Upload the full "
                      "Online Retail.xlsx file first. Until then, changes are paused so no data is lost.")


def finite(values: dict) -> dict:
    return {k: (None if isinstance(v, float) and not math.isfinite(v) else v) for k, v in values.items()}


# ---------- reading the file in chunks ----------

def _check_columns(df: pd.DataFrame) -> pd.DataFrame:
    missing = [c for c in COLUMNS if c not in df.columns]
    if missing:
        raise ValueError("The file is missing these columns: " + ", ".join(missing))
    return df[COLUMNS]


def read_chunks(path):
    """Yields DataFrames of CHUNK_ROWS rows each, with the Online Retail columns."""
    if str(path).lower().endswith(".csv"):
        for chunk in pd.read_csv(path, dtype={"InvoiceNo": str, "StockCode": str},
                                 chunksize=CHUNK_ROWS, encoding_errors="replace"):
            yield _check_columns(chunk)
        return

    from openpyxl import load_workbook  # streams the sheet row by row
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        rows = workbook.active.iter_rows(values_only=True)
        header = [str(h).strip() if h is not None else "" for h in next(rows)]
        missing = [c for c in COLUMNS if c not in header]
        if missing:
            raise ValueError("The file is missing these columns: " + ", ".join(missing))
        positions = [header.index(c) for c in COLUMNS]
        buffer = []
        for row in rows:
            buffer.append([row[i] for i in positions])
            if len(buffer) >= CHUNK_ROWS:
                yield pd.DataFrame(buffer, columns=COLUMNS)
                buffer = []
        if buffer:
            yield pd.DataFrame(buffer, columns=COLUMNS)
    finally:
        workbook.close()


def clean(df: pd.DataFrame) -> pd.DataFrame:
    """Same rules as scripts/retrain.py: valid rows, product codes only, weeks starting on Monday."""
    df = df.copy()
    df["InvoiceNo"] = df["InvoiceNo"].astype(str)
    df["InvoiceDate"] = pd.to_datetime(df["InvoiceDate"], errors="coerce")
    df["Quantity"] = pd.to_numeric(df["Quantity"], errors="coerce")
    df["UnitPrice"] = pd.to_numeric(df["UnitPrice"], errors="coerce")
    df = df.dropna(subset=["InvoiceDate", "StockCode", "Quantity", "UnitPrice"])
    df["StockCode"] = df["StockCode"].astype(str).str.strip().str.upper()
    df = df[df["StockCode"].map(is_product)].copy()
    df["Description"] = df["Description"].fillna("").astype(str)
    df["Week"] = df["InvoiceDate"].dt.to_period("W-SUN").dt.start_time
    return df


def row_ids(df: pd.DataFrame) -> list:
    text_rows = ["|".join(str(v) for v in row) for row in df[COLUMNS].itertuples(index=False, name=None)]
    return [hashlib.sha1(t.encode("utf-8")).hexdigest() for t in text_rows]


# ---------- transactions table ----------

def _count_transactions() -> int:
    return db.run("SELECT COUNT(*) AS n FROM transactions")[0]["n"]


def _store_transactions(df: pd.DataFrame) -> int:
    """Insert rows that are new (identical rows are skipped). Returns how many were added."""
    if df.empty:
        return 0
    before = _count_transactions()
    ids = row_ids(df)
    engine = db.get_engine()
    sql = ("INSERT IGNORE INTO transactions (id, stock_code, description, quantity, unit_price, week) "
           "VALUES (%s, %s, %s, %s, %s, %s)")
    for start in range(0, len(df), BATCH):
        part = df.iloc[start:start + BATCH]
        records = [
            (i, s, d, float(q), float(p), w.to_pydatetime())
            for i, s, d, q, p, w in zip(ids[start:start + BATCH], part["StockCode"], part["Description"],
                                        part["Quantity"], part["UnitPrice"], part["Week"])
        ]
        with engine.begin() as conn:
            conn.exec_driver_sql(sql, records)
    return _count_transactions() - before


def _keep_only_window(progress) -> None:
    """Keep only the newest 2 years of sales. Older sales lines are deleted, and with them any
    product that has no sales in that period."""
    newest = db.run("SELECT MAX(week) AS newest FROM transactions")[0]["newest"]
    if newest is None:
        return
    cutoff = newest - timedelta(weeks=WINDOW_WEEKS - 1)  # same window the model trains on
    removed = db.execute("DELETE FROM transactions WHERE week < :cutoff", cutoff=cutoff)
    if removed:
        progress(f"Removed {removed:,} sales lines older than 2 years (before {cutoff:%Y-%m-%d}).")


def _marker_set() -> bool:
    rows = db.run("SELECT v FROM app_state WHERE k = :k", k=LOADED_MARKER)
    return bool(rows)


def original_loaded() -> bool:
    return _marker_set()


def _set_marker() -> None:
    db.execute("REPLACE INTO app_state (k, v) VALUES (:k, '1')", k=LOADED_MARKER)


def _ensure_original(progress) -> None:
    """Load the original Online Retail file once. Safe to repeat: rows already stored are skipped."""
    if _marker_set() or not ORIGINAL_XLSX.exists():
        return
    progress("First update: loading the original Online Retail data (this takes a while)...")
    added = 0
    for number, chunk in enumerate(read_chunks(ORIGINAL_XLSX), 1):
        added += _store_transactions(clean(chunk))
        progress(f"Loading the original data... part {number}")
    progress(f"Original data loaded: {added:,} new rows.")
    _set_marker()


# ---------- weekly sales, names and products ----------

def _weekly_input_from_db(engine) -> pd.DataFrame:
    """Adds up each product's sales per week inside MySQL. One row per product per week."""
    raw = pd.read_sql(text(
        "SELECT stock_code AS StockCode, week AS Week, SUM(quantity) AS Quantity, AVG(unit_price) AS UnitPrice "
        "FROM transactions WHERE quantity > 0 AND unit_price > 0 GROUP BY stock_code, week"), engine)
    raw["Week"] = pd.to_datetime(raw["Week"])
    return raw


def _names_from_db(engine) -> dict:
    """Most common product name per code. Only all-capital descriptions count as names."""
    rows = pd.read_sql(text(
        "SELECT stock_code AS StockCode, description AS Description, COUNT(*) AS n "
        "FROM transactions GROUP BY stock_code, description"), engine)
    rows["Description"] = rows["Description"].fillna("").str.strip()
    rows = rows[(rows["Description"] != "") & (rows["Description"] == rows["Description"].str.upper())]
    best = rows.sort_values(["StockCode", "n"], ascending=[True, False]).drop_duplicates("StockCode")
    return dict(zip(best["StockCode"], best["Description"]))


def _write_products(codes: list, names: dict) -> list:
    existing = {r["code"] for r in db.run("SELECT code FROM products")}
    product_rows, word_rows = [], []
    for code in codes:
        name = names.get(code, "")
        lower = name.lower()
        product_rows.append((code, name, code.lower(), lower))
        word_rows.extend((code, w) for w in sorted({w for w in re.split(r"[^a-z0-9]+", lower) if w}))

    engine = db.get_engine()
    with engine.begin() as conn:
        conn.exec_driver_sql("DROP TABLE IF EXISTS products_new")
        conn.exec_driver_sql("DROP TABLE IF EXISTS product_words_new")
        conn.exec_driver_sql("CREATE TABLE products_new LIKE products")
        conn.exec_driver_sql("CREATE TABLE product_words_new LIKE product_words")
    for start in range(0, len(product_rows), BATCH):
        with engine.begin() as conn:
            conn.exec_driver_sql("INSERT INTO products_new (code, name, lower_code, lower_name) VALUES (%s, %s, %s, %s)",
                                 product_rows[start:start + BATCH])
    for start in range(0, len(word_rows), BATCH):
        with engine.begin() as conn:
            conn.exec_driver_sql("INSERT INTO product_words_new (code, word) VALUES (%s, %s)",
                                 word_rows[start:start + BATCH])
    with engine.begin() as conn:
        conn.exec_driver_sql("RENAME TABLE products TO products_old, products_new TO products, "
                             "product_words TO product_words_old, product_words_new TO product_words")
        conn.exec_driver_sql("DROP TABLE products_old")
        conn.exec_driver_sql("DROP TABLE product_words_old")
    return [c for c in codes if c not in existing]


def _write_weekly_sales(table: pd.DataFrame) -> None:
    engine = db.get_engine()
    with engine.begin() as conn:
        conn.exec_driver_sql("DROP TABLE IF EXISTS weekly_sales_new")
        conn.exec_driver_sql("CREATE TABLE weekly_sales_new LIKE weekly_sales")
    sql = "INSERT INTO weekly_sales_new (stock_code, week, demand, unit_price) VALUES (%s, %s, %s, %s)"
    for start in range(0, len(table), BATCH):
        part = table.iloc[start:start + BATCH]
        records = [(s, w.to_pydatetime(), float(d), float(p))
                   for s, w, d, p in zip(part["StockCode"], part["Week"], part["Demand"], part["UnitPrice"])]
        with engine.begin() as conn:
            conn.exec_driver_sql(sql, records)
    with engine.begin() as conn:
        conn.exec_driver_sql("RENAME TABLE weekly_sales TO weekly_sales_old, weekly_sales_new TO weekly_sales")
        conn.exec_driver_sql("DROP TABLE weekly_sales_old")


# ---------- training ----------

def make_training_rows(table: pd.DataFrame) -> pd.DataFrame:
    """Same features as scripts/retrain.py, built with arrays (one block per product)."""
    parts = []
    for code, group in table.groupby("StockCode", sort=False):
        demand = group["Demand"].to_numpy(dtype=float)
        price = group["UnitPrice"].to_numpy(dtype=float)
        n = len(demand)
        if n <= MIN_HISTORY_WEEKS:
            continue
        k = MIN_HISTORY_WEEKS
        windows = np.lib.stride_tricks.sliding_window_view(demand, k)[: n - k]  # the 8 weeks before each target
        last4 = windows[:, -4:]
        weeks = pd.DatetimeIndex(group["Week"].to_numpy())[k:]
        parts.append(pd.DataFrame({
            "StockCode": code,
            "Week": weeks,
            "lag_1": windows[:, -1], "lag_2": windows[:, -2], "lag_3": windows[:, -3], "lag_4": windows[:, -4],
            "rolling_mean_4": last4.mean(axis=1),
            "rolling_std_4": last4.std(axis=1, ddof=1),
            "rolling_mean_8": windows.mean(axis=1),
            "month": weeks.month.to_numpy(),
            "week_of_year": weeks.isocalendar().week.to_numpy(),
            "UnitPrice": price[k - 1: n - 1],
            "Demand": demand[k:],
        }))
    return pd.concat(parts, ignore_index=True)


def _model_to_dict(model) -> dict:
    trees = []
    for predictors in model._predictors:
        trees.append([{
            "leaf": bool(n["is_leaf"]),
            "v": float(n["value"]),
            "f": int(n["feature_idx"]),
            "t": float(n["num_threshold"]),
            "miss_left": bool(n["missing_go_to_left"]),
            "l": int(n["left"]),
            "r": int(n["right"]),
        } for n in predictors[0].nodes])
    return {"features": FEATURES, "baseline": float(model._baseline_prediction[0][0]), "trees": trees}


def _rebuild_and_train(progress) -> dict:
    engine = db.get_engine()
    _ensure_original(progress)
    if not _marker_set():
        raise ValueError(NOT_LOADED_MESSAGE)
    progress("Adding up weekly sales in the database...")
    raw = _weekly_input_from_db(engine)
    if raw.empty:
        raise ValueError("There is no sales data in the database. Upload a file first.")
    table = build_weekly_table(raw)
    # Products whose sales are all older than the training window have no price in it.
    # Use their average price from the full history instead (0 if there is none).
    average_price = raw.groupby("StockCode")["UnitPrice"].mean()
    table["UnitPrice"] = table["UnitPrice"].fillna(table["StockCode"].map(average_price)).fillna(0.0)
    names = _names_from_db(engine)
    codes = sorted(table["StockCode"].unique())
    del raw

    progress(f"Saving {len(codes):,} products...")
    new_products = _write_products(codes, names)
    progress("Saving weekly sales...")
    _write_weekly_sales(table)

    progress("Training the model (this can take a few minutes)...")
    train_rows = make_training_rows(table)
    weeks = sorted(train_rows["Week"].unique())
    if len(weeks) < 9 or train_rows.empty:
        raise ValueError("Not enough weekly history to train the model (at least 9 weeks are needed).")
    cutoff = weeks[-8]
    train = train_rows[train_rows["Week"] < cutoff]
    test = train_rows[train_rows["Week"] >= cutoff]
    model = new_model().fit(train[FEATURES], train["Demand"])
    pred = np.maximum(model.predict(test[FEATURES]), 0)
    mae = float(np.mean(np.abs(pred - test["Demand"])))
    baseline = float(np.mean(np.abs(test["rolling_mean_4"] - test["Demand"])))
    final = new_model().fit(train_rows[FEATURES], train_rows["Demand"])
    model_doc = _model_to_dict(final)

    now = datetime.now(timezone.utc)
    metrics = {
        "mae_model": round(mae, 2),
        "mae_4week_average": round(baseline, 2),
        "test_weeks": 8,
        "data_from": table["Week"].min().strftime("%Y-%m-%d"),
        "data_to": table["Week"].max().strftime("%Y-%m-%d"),
        "products": len(codes),
        "products_named": sum(1 for c in codes if names.get(c)),
        "trained_on": now.strftime("%Y-%m-%d"),
    }
    with engine.begin() as conn:
        conn.execute(text("REPLACE INTO model (id, features, baseline, trees) VALUES (1, :f, :b, :t)"),
                     {"f": json.dumps(model_doc["features"]), "b": model_doc["baseline"],
                      "t": json.dumps(model_doc["trees"])})
        conn.execute(text("REPLACE INTO metrics (id, data) VALUES (1, :d)"), {"d": json.dumps(finite(metrics))})
    store.clear_model_cache()
    return {"metrics": metrics, "total_products": len(codes), "new_products": len(new_products)}


def run_upload(path: str, file_name: str, progress) -> dict:
    db.apply_schema()
    progress("Reading the uploaded file...")
    _ensure_original(progress)

    rows_in_file = 0
    rows_added = 0
    for number, chunk in enumerate(read_chunks(path), 1):
        cleaned = clean(chunk)
        rows_in_file += len(cleaned)
        rows_added += _store_transactions(cleaned)
        progress(f"Adding rows from the file... part {number}, {rows_in_file:,} valid rows read")
    if rows_in_file >= FULL_DATA_MIN_ROWS:
        _set_marker()
    if rows_in_file == 0:
        raise ValueError("No valid product rows were found. Check the StockCode, InvoiceDate, Quantity and UnitPrice columns.")
    progress(f"{rows_added:,} new rows added, {rows_in_file - rows_added:,} duplicate rows skipped.")
    _keep_only_window(progress)

    trained = _rebuild_and_train(progress)
    result = {
        "kind": "upload",
        "rows_in_file": int(rows_in_file),
        "rows_added": int(rows_added),
        "duplicates_skipped": int(rows_in_file - rows_added),
        "new_products": int(trained["new_products"]),
        "total_products": int(trained["total_products"]),
        "mae_model": trained["metrics"]["mae_model"],
    }
    db.execute(
        "INSERT INTO uploads (file_name, rows_in_file, rows_added, duplicates_skipped, new_products, "
        "total_products, mae_model, created_at) VALUES (:fn, :rf, :ra, :ds, :np, :tp, :mae, UTC_TIMESTAMP())",
        fn=file_name[:255], rf=result["rows_in_file"], ra=result["rows_added"], ds=result["duplicates_skipped"],
        np=result["new_products"], tp=result["total_products"], mae=result["mae_model"],
    )
    return result


def run_rebuild(progress) -> dict:
    progress("Rebuilding the products, sales and model...")
    trained = _rebuild_and_train(progress)
    return {"kind": "cleanup", "total_products": trained["total_products"],
            "mae_model": trained["metrics"]["mae_model"]}


def run_retrain_after_delete(code: str, name, progress) -> dict:
    progress("Retraining the model without this product...")
    trained = _rebuild_and_train(progress)
    return {"kind": "delete", "deleted_code": code, "deleted_name": name,
            "total_products": trained["total_products"], "mae_model": trained["metrics"]["mae_model"]}
