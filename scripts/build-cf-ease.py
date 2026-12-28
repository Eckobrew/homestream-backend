#!/usr/bin/env python3
"""
Offline Netflix EASE^R (Embarrassingly Shallow Autoencoders, Steck 2019) builder.

Reads MovieLens CSV files (`ratings.csv` + `links.csv`), computes the closed-form
item-to-item weight matrix B = -P / diag(P) with zero diagonal, and writes the
top-K positive neighbors per item directly into HomeStream's SQLite table
`recommender_cf_neighbors` (source='movielens_ease').

Usage:
  python3 scripts/build-cf-ease.py \
    --movielens-dir /path/to/ml-32m \
    --sqlite /path/to/homestream.sqlite \
    --min-ratings 20 --min-rating 3.5 --lambda 500 --top-k 50 --max-items 20000
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import sqlite3
import time
from collections import Counter

import numpy as np
from scipy import sparse


def load_links(links_path: str) -> dict[str, str]:
    mapping: dict[str, str] = {}
    with open(links_path, newline="", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            movie_id = (row.get("movieId") or "").strip()
            tmdb_raw = (row.get("tmdbId") or "").strip()
            if not movie_id or not tmdb_raw:
                continue
            try:
                tmdb_id = int(tmdb_raw)
            except ValueError:
                continue
            if tmdb_id > 0:
                mapping[movie_id] = f"Movie:{tmdb_id}"
    return mapping


def build_ease(
    movielens_dir: str,
    sqlite_path: str,
    min_ratings: int,
    min_rating: float,
    reg_lambda: float,
    top_k: int,
    max_items: int,
) -> dict[str, float | int]:
    t0 = time.perf_counter()
    links_path = os.path.join(movielens_dir, "links.csv")
    ratings_path = os.path.join(movielens_dir, "ratings.csv")

    if not os.path.isfile(links_path) or not os.path.isfile(ratings_path):
        raise FileNotFoundError(f"Expected links.csv and ratings.csv in {movielens_dir}")

    movie_to_key = load_links(links_path)

    # Pass 1: count positive ratings per mapped movieId
    item_counts: Counter[str] = Counter()
    with open(ratings_path, newline="", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            mid = row.get("movieId") or ""
            if mid not in movie_to_key:
                continue
            try:
                rating = float(row.get("rating") or 0.0)
            except ValueError:
                continue
            if rating >= min_rating:
                item_counts[mid] += 1

    eligible = [
        (mid, cnt)
        for mid, cnt in item_counts.items()
        if cnt >= min_ratings
    ]
    eligible.sort(key=lambda pair: (-pair[1], pair[0]))
    if max_items > 0 and len(eligible) > max_items:
        eligible = eligible[:max_items]

    if len(eligible) < 2:
        raise ValueError(
            f"Not enough eligible items ({len(eligible)}) with min_ratings={min_ratings}, min_rating={min_rating}"
        )

    item_ids = [mid for mid, _ in eligible]
    item_keys = [movie_to_key[mid] for mid in item_ids]
    mid_to_col = {mid: idx for idx, mid in enumerate(item_ids)}
    n_items = len(item_ids)

    # Pass 2: build sparse binary positive-interaction matrix X (float32)
    user_to_row: dict[str, int] = {}
    rows: list[int] = []
    cols: list[int] = []
    with open(ratings_path, newline="", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            mid = row.get("movieId") or ""
            col = mid_to_col.get(mid)
            if col is None:
                continue
            try:
                rating = float(row.get("rating") or 0.0)
            except ValueError:
                continue
            if rating < min_rating:
                continue
            uid = row.get("userId") or ""
            r_idx = user_to_row.get(uid)
            if r_idx is None:
                r_idx = len(user_to_row)
                user_to_row[uid] = r_idx
            rows.append(r_idx)
            cols.append(col)

    data = np.ones(len(rows), dtype=np.float32)
    mat_x = sparse.csr_matrix((data, (rows, cols)), shape=(len(user_to_row), n_items), dtype=np.float32)

    # Gram matrix G = X^T X + lambda * I
    gram = (mat_x.T @ mat_x).toarray().astype(np.float32, copy=False)
    diag_idx = np.diag_indices(n_items)
    gram[diag_idx] += np.float32(reg_lambda)

    # Closed-form EASE^R inverse: P = G^{-1}, B = -P / diag(P), diag(B) = 0
    prec = np.linalg.inv(gram).astype(np.float32, copy=False)
    del gram
    diag_p = np.diag(prec).copy()
    diag_p[diag_p == 0] = 1e-8
    mat_b = (-prec) / diag_p[np.newaxis, :]
    del prec
    mat_b[diag_idx] = 0.0

    # Write top-K positive edges per item directly into SQLite
    now_ms = int(time.time() * 1000)
    k = max(1, min(top_k, n_items - 1))
    edges: list[tuple[str, str, float, str, int]] = []
    source_items_with_edges = 0

    for i in range(n_items):
        scores = mat_b[i]
        if k < n_items:
            top_idx = np.argpartition(scores, -k)[-k:]
        else:
            top_idx = np.arange(n_items)
        top_idx = top_idx[np.argsort(scores[top_idx])[::-1]]
        src_key = item_keys[i]
        added = 0
        for j in top_idx:
            w = float(scores[j])
            if w <= 0.005:
                continue
            tgt_key = item_keys[j]
            if tgt_key == src_key:
                continue
            edges.append((src_key, tgt_key, round(w, 6), "movielens_ease", now_ms))
            added += 1
        if added > 0:
            source_items_with_edges += 1

    os.makedirs(os.path.dirname(os.path.abspath(sqlite_path)) or ".", exist_ok=True)
    conn = sqlite3.connect(sqlite_path, timeout=30.0)
    try:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS recommender_cf_neighbors (
              source_key TEXT NOT NULL,
              target_key TEXT NOT NULL,
              weight REAL NOT NULL,
              source TEXT NOT NULL DEFAULT 'local_ease',
              updated_at INTEGER NOT NULL,
              PRIMARY KEY(source_key, target_key, source)
            )
        """)
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_rec_cf_source ON recommender_cf_neighbors(source_key, weight DESC)"
        )
        conn.execute("""
            CREATE TABLE IF NOT EXISTS recommender_cf_meta (
              source TEXT PRIMARY KEY,
              item_count INTEGER NOT NULL DEFAULT 0,
              edge_count INTEGER NOT NULL DEFAULT 0,
              updated_at INTEGER NOT NULL
            )
        """)
        with conn:
            conn.execute("DELETE FROM recommender_cf_neighbors WHERE source='movielens_ease'")
            batch_size = 5000
            for start in range(0, len(edges), batch_size):
                conn.executemany(
                    """
                    INSERT INTO recommender_cf_neighbors (source_key, target_key, weight, source, updated_at)
                    VALUES (?,?,?,?,?)
                    ON CONFLICT(source_key, target_key, source) DO UPDATE SET
                      weight=excluded.weight, updated_at=excluded.updated_at
                    """,
                    edges[start : start + batch_size],
                )
            conn.execute(
                """
                INSERT INTO recommender_cf_meta (source, item_count, edge_count, updated_at)
                VALUES (?,?,?,?)
                ON CONFLICT(source) DO UPDATE SET
                  item_count=excluded.item_count, edge_count=excluded.edge_count, updated_at=excluded.updated_at
                """,
                ("movielens_ease", source_items_with_edges, len(edges), now_ms),
            )
    finally:
        conn.close()

    elapsed = round(time.perf_counter() - t0, 3)
    return {
        "items": source_items_with_edges,
        "edges": len(edges),
        "elapsedSec": elapsed,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Build offline MovieLens EASE^R neighbors for HomeStream.")
    parser.add_argument("--movielens-dir", required=True, help="Directory containing ratings.csv and links.csv")
    parser.add_argument("--sqlite", required=True, help="Path to HomeStream SQLite database")
    parser.add_argument("--min-ratings", type=int, default=20)
    parser.add_argument("--min-rating", type=float, default=3.5)
    parser.add_argument("--lambda", dest="reg_lambda", type=float, default=500.0)
    parser.add_argument("--top-k", type=int, default=50)
    parser.add_argument("--max-items", type=int, default=20000)
    args = parser.parse_args()

    result = build_ease(
        movielens_dir=args.movielens_dir,
        sqlite_path=args.sqlite,
        min_ratings=args.min_ratings,
        min_rating=args.min_rating,
        reg_lambda=args.reg_lambda,
        top_k=args.top_k,
        max_items=args.max_items,
    )
    print(json.dumps(result))


if __name__ == "__main__":
    main()
