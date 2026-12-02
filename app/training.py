"""Adds sales data to MySQL and retrains the model. Used by the upload and the delete feature."""
import hashlib
import json
import math
import re
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
from sqlalchemy import text

from . import db, store
from .config import ORIGINAL_XLSX, ROOT

# Reuse the feature definitions and cleaning rules from scripts/retrain.py
sys.path.insert(0, str(ROOT / "scripts"))
from retrain import (  # noqa: E402
    FEATURES, build_names, build_weekly_table, is_product, make_training_rows, new_model,
)

MIN_HISTORY_WEEKS = 8
COLUMNS = ["InvoiceNo", "StockCode", "Description", "Quantity", "InvoiceDate", "UnitPrice", "CustomerID", "Country"]
BATCH = 5000


def finite(values: dict) -> dict:
    """Replace NaN or infinite numbers with None, because JSON cannot store them."""
    return {k: (None if isinstance(v, float) and not math.isfinite(v) else v) for k, v in values.items()}


def read_file(path) -> pd.DataFrame:
    dtypes = {"InvoiceNo": str, "StockCode": str}
    if str(path).lower().endswith(".csv"):
        try:
            df = pd.read_csv(path, dtype=dtypes)
        except UnicodeDecodeError:
            df = pd.read_csv(path, dtype=dtypes, encoding="latin-1")
    else:
        df = pd.read_excel(path, dtype=dtypes)
    missing = [c for c in COLUMNS if c not in df.columns]
    if missing:
        raise ValueError("The file is missing these columns: " + ", ".join(missing))
    return df[COLUMNS]


def clean(df: pd.DataFrame) -> pd.DataFrame:
    """Same rules as scripts/retrain.py: valid rows, product codes only, weeks starting on Monday."""
    df = df.copy()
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
    """Fingerprint of every column: identical lines get the same id, so duplicates are skipped."""
    text_rows = df[COLUMNS].astype(str).agg("|".join, axis=1)
    return [hashlib.sha1(t.encode("utf-8")).hexdigest() for t in text_rows]


def _count_transactions() -> int:
    return db.run("SELECT COUNT(*) AS n FROM transactions")[0]["n"]


def _store_transactions(df: pd.DataFrame) -> int:
    """Insert the rows that are new. Returns how many were added."""
    before = _count_transactions()
    rows = [
        {"id": i, "code": s, "descr": d, "qty": float(q), "price": float(p), "week": w.to_pydatetime()}
        for i, s, d, q, p, w in zip(row_ids(df), df["StockCode"], df["Description"],
                                    df["Quantity"], df["UnitPrice"], df["Week"])
    ]
    sql = text("INSERT IGNORE INTO transactions (id, stock_code, description, quantity, unit_price, week) "
               "VALUES (:id, :code, :descr, :qty, :price, :week)")
    engine = db.get_engine()
    for start in range(0, len(rows), BATCH):
        with engine.begin() as conn:
            conn.execute(sql, rows[start:start + BATCH])
    return _count_transactions() - before


def _ensure_original(progress) -> None:
    """The first time, load the original Online Retail file so the history starts complete."""
    if _count_transactions() == 0 and ORIGINAL_XLSX.exists():
        progress("First update: loading the original Online Retail data...")
        added = _store_transactions(clean(read_file(ORIGINAL_XLSX)))
        progress(f"Original data loaded: {added:,} rows.")


def _write_products(codes: list, names: dict) -> list:
    """Rewrite the product list and its search words. Returns the codes that are new."""
    existing = {r["code"] for r in db.run("SELECT code FROM products")}
    product_rows, word_rows = [], []
    for code in codes:
        name = names.get(code, "")
        lower = name.lower()
        product_rows.append({"code": code, "name": name, "lc": code.lower(), "ln": lower})
        for word in sorted({w for w in re.split(r"[^a-z0-9]+", lower) if w}):
            word_rows.append({"code": code, "word": word})

    engine = db.get_engine()
    with engine.begin() as conn:
        conn.exec_driver_sql("DROP TABLE IF EXISTS products_new")
        conn.exec_driver_sql("DROP TABLE IF EXISTS product_words_new")
        conn.exec_driver_sql("CREATE TABLE products_new LIKE products")
        conn.exec_driver_sql("CREATE TABLE product_words_new LIKE product_words")
    with engine.begin() as conn:
        for start in range(0, len(product_rows), BATCH):
            conn.execute(text("INSERT INTO products_new (code, name, lower_code, lower_name) "
                              "VALUES (:code, :name, :lc, :ln)"), product_rows[start:start + BATCH])
        for start in range(0, len(word_rows), BATCH):
            conn.execute(text("INSERT INTO product_words_new (code, word) VALUES (:code, :word)"),
                         word_rows[start:start + BATCH])
    with engine.begin() as conn:
        conn.exec_driver_sql("RENAME TABLE products TO products_old, products_new TO products, "
                             "product_words TO product_words_old, product_words_new TO product_words")
        conn.exec_driver_sql("DROP TABLE products_old")
        conn.exec_driver_sql("DROP TABLE product_words_old")
    return [c for c in codes if c not in existing]


def _write_weekly_sales(table: pd.DataFrame) -> None:
    rows = [
        {"code": s, "week": w.to_pydatetime(), "demand": float(d), "price": float(p)}
        for s, w, d, p in zip(table["StockCode"], table["Week"], table["Demand"], table["UnitPrice"])
    ]
    engine = db.get_engine()
    with engine.begin() as conn:
        conn.exec_driver_sql("DROP TABLE IF EXISTS weekly_sales_new")
        conn.exec_driver_sql("CREATE TABLE weekly_sales_new LIKE weekly_sales")
    sql = text("INSERT INTO weekly_sales_new (stock_code, week, demand, unit_price) "
               "VALUES (:code, :week, :demand, :price)")
    for start in range(0, len(rows), BATCH):
        with engine.begin() as conn:
            conn.execute(sql, rows[start:start + BATCH])
    with engine.begin() as conn:
        conn.exec_driver_sql("RENAME TABLE weekly_sales TO weekly_sales_old, weekly_sales_new TO weekly_sales")
        conn.exec_driver_sql("DROP TABLE weekly_sales_old")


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
    progress("Loading all sales data...")
    raw = pd.read_sql(text("SELECT stock_code, description, quantity, unit_price, week FROM transactions"), engine)
    if raw.empty:
        raise ValueError("There is no sales data in the database. Upload a file first.")
    raw = raw.rename(columns={"stock_code": "StockCode", "description": "Description", "quantity": "Quantity",
                              "unit_price": "UnitPrice", "week": "Week"})
    raw["Week"] = pd.to_datetime(raw["Week"])

    table = build_weekly_table(raw)
    names = build_names(raw)
    codes = sorted(table["StockCode"].unique())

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
        conn.execute(text("REPLACE INTO metrics (id, data) VALUES (1, :d)"),
                     {"d": json.dumps(finite(metrics))})
    store.clear_model_cache()
    return {"metrics": metrics, "total_products": len(codes), "new_products": len(new_products)}


def run_upload(path: str, file_name: str, progress) -> dict:
    progress("Reading the uploaded file...")
    new_rows = clean(read_file(path))
    if new_rows.empty:
        raise ValueError("No valid product rows were found. Check the StockCode, InvoiceDate, Quantity and UnitPrice columns.")
    db.apply_schema()
    _ensure_original(progress)
    progress(f"Adding {len(new_rows):,} rows from the file...")
    added = _store_transactions(new_rows)
    progress(f"{added:,} new rows added, {len(new_rows) - added:,} duplicate rows skipped.")
    trained = _rebuild_and_train(progress)
    result = {
        "kind": "upload",
        "rows_in_file": int(len(new_rows)),
        "rows_added": int(added),
        "duplicates_skipped": int(len(new_rows) - added),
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


def run_retrain_after_delete(code: str, name, progress) -> dict:
    progress("Retraining the model without this product...")
    trained = _rebuild_and_train(progress)
    return {"kind": "delete", "deleted_code": code, "deleted_name": name,
            "total_products": trained["total_products"], "mae_model": trained["metrics"]["mae_model"]}
