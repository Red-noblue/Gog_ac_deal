#!/usr/bin/env python3
import argparse
import csv
import json
import os
import re
import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  created_text TEXT,
  created_at TEXT,
  scraped_at TEXT,
  raw_text TEXT,
  source_file TEXT,
  imported_at TEXT NOT NULL,
  UNIQUE(url)
);

CREATE INDEX IF NOT EXISTS idx_links_account ON links(account);
CREATE INDEX IF NOT EXISTS idx_links_title ON links(title);
"""


def utc_now_iso() -> str:
    return datetime.utcnow().replace(microsecond=0).isoformat() + "Z"


def ensure_parent_dir(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)


def connect(db_path: Path) -> sqlite3.Connection:
    ensure_parent_dir(db_path)
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    return conn


def init_db(db_path: Path) -> None:
    conn = connect(db_path)
    try:
        conn.executescript(SCHEMA_SQL)
        conn.commit()
    finally:
        conn.close()


def parse_created_at(created_text: str) -> Optional[str]:
    """
    Best-effort parse for strings like:
      "Created January 31, 2026 at 07:19 PM"
    Returns an ISO8601 naive timestamp (no timezone) or None.
    """
    if not created_text:
        return None
    s = created_text.strip()
    if s.lower().startswith("created "):
        s = s[len("Created ") :].strip()
    s = re.sub(r"\s+", " ", s)

    fmts = [
        "%B %d, %Y at %I:%M %p",
        "%b %d, %Y at %I:%M %p",
        "%B %d, %Y, %I:%M %p",
        "%b %d, %Y, %I:%M %p",
    ]
    for fmt in fmts:
        try:
            dt = datetime.strptime(s, fmt)
            return dt.replace(second=0, microsecond=0).isoformat()
        except ValueError:
            pass
    return None


def upsert_links(conn: sqlite3.Connection, rows: Iterable[Dict[str, Any]], source_file: str) -> Tuple[int, int]:
    """
    Returns (inserted, updated) based on SQLite's ON CONFLICT DO UPDATE behavior.
    """
    inserted = 0
    updated = 0
    imported_at = utc_now_iso()

    sql = """
    INSERT INTO links (
      account, title, url, created_text, created_at, scraped_at, raw_text, source_file, imported_at
    ) VALUES (
      :account, :title, :url, :created_text, :created_at, :scraped_at, :raw_text, :source_file, :imported_at
    )
    ON CONFLICT(url) DO UPDATE SET
      account=excluded.account,
      title=excluded.title,
      created_text=excluded.created_text,
      created_at=excluded.created_at,
      scraped_at=excluded.scraped_at,
      raw_text=excluded.raw_text,
      source_file=excluded.source_file,
      imported_at=excluded.imported_at
    ;
    """

    cur = conn.cursor()
    for r in rows:
        url = (r.get("url") or "").strip()
        if not url:
            continue
        title = (r.get("title") or "").strip() or "(untitled)"
        account = (r.get("account") or "").strip() or "(unknown)"
        created_text = (r.get("created_text") or "").strip()
        scraped_at = (r.get("scraped_at") or "").strip()
        raw_text = (r.get("raw_text") or "").strip()
        created_at = parse_created_at(created_text) if created_text else None

        # Detect whether this will be insert or update by probing existence.
        # (SQLite doesn't expose this cleanly for ON CONFLICT in a portable way.)
        exists = cur.execute("SELECT 1 FROM links WHERE url = ? LIMIT 1", (url,)).fetchone() is not None

        cur.execute(
            sql,
            {
                "account": account,
                "title": title,
                "url": url,
                "created_text": created_text or None,
                "created_at": created_at,
                "scraped_at": scraped_at or None,
                "raw_text": raw_text or None,
                "source_file": source_file,
                "imported_at": imported_at,
            },
        )
        if exists:
            updated += 1
        else:
            inserted += 1

    conn.commit()
    return inserted, updated


def load_json_links(path: Path) -> List[Dict[str, Any]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(data, dict) and "items" in data and isinstance(data["items"], list):
        items = data["items"]
        top_account = data.get("account")
        out: List[Dict[str, Any]] = []
        for it in items:
            if not isinstance(it, dict):
                continue
            it2 = dict(it)
            if not it2.get("account") and top_account:
                it2["account"] = top_account
            out.append(it2)
        return out
    if isinstance(data, list):
        return [x for x in data if isinstance(x, dict)]
    raise ValueError("Unrecognized JSON format: expected {items:[...]} or a list of objects")


def load_csv_links(path: Path) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    with path.open(newline="", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            out.append(dict(row))
    return out


def cmd_import(args: argparse.Namespace) -> None:
    db_path = Path(args.db)
    src = Path(args.file)
    if not src.exists():
        raise SystemExit(f"File not found: {src}")

    init_db(db_path)  # ensure schema exists

    ext = src.suffix.lower()
    if ext == ".json":
        rows = load_json_links(src)
    elif ext == ".csv":
        rows = load_csv_links(src)
    else:
        raise SystemExit("Unsupported file type. Use .json or .csv")

    # Dedup within the file by URL (keep the last occurrence).
    by_url: Dict[str, Dict[str, Any]] = {}
    for r in rows:
        url = (r.get("url") or "").strip()
        if not url:
            continue
        by_url[url] = r

    with connect(db_path) as conn:
        inserted, updated = upsert_links(conn, by_url.values(), str(src))

    print(f"Imported: inserted={inserted} updated={updated} total_in_file={len(by_url)}")


def cmd_search(args: argparse.Namespace) -> None:
    db_path = Path(args.db)
    q = (args.q or "").strip()
    if not q:
        raise SystemExit("--q is required")

    sql = """
    SELECT account, title, url, created_text, created_at, scraped_at, imported_at
    FROM links
    WHERE (title LIKE :q OR url LIKE :q)
    """
    params = {"q": f"%{q}%"}
    if args.account:
        sql += " AND account = :account"
        params["account"] = args.account
    sql += " ORDER BY created_at DESC, imported_at DESC LIMIT :limit"
    params["limit"] = int(args.limit)

    with connect(db_path) as conn:
        rows = conn.execute(sql, params).fetchall()

    if args.format == "json":
        print(json.dumps([dict(r) for r in rows], ensure_ascii=False, indent=2))
        return

    for r in rows:
        created = r["created_at"] or r["created_text"] or ""
        print(f"[{r['account']}] {r['title']} | {created} | {r['url']}")


def cmd_list_accounts(args: argparse.Namespace) -> None:
    db_path = Path(args.db)
    with connect(db_path) as conn:
        rows = conn.execute("SELECT account, COUNT(*) AS n FROM links GROUP BY account ORDER BY n DESC").fetchall()
    for r in rows:
        print(f"{r['account']}\t{r['n']}")


def main(argv: Optional[List[str]] = None) -> int:
    p = argparse.ArgumentParser(description="Import/export Gemini public links into SQLite")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_init = sub.add_parser("init", help="Initialize database schema")
    p_init.add_argument("--db", required=True, help="Path to SQLite DB, e.g. data/gemini_links.sqlite3")
    p_init.set_defaults(func=lambda a: (init_db(Path(a.db)), print(f"OK: initialized {a.db}")))

    p_import = sub.add_parser("import", help="Import a JSON/CSV export into the database")
    p_import.add_argument("--db", required=True)
    p_import.add_argument("--file", required=True)
    p_import.set_defaults(func=cmd_import)

    p_search = sub.add_parser("search", help="Search by substring (title/url)")
    p_search.add_argument("--db", required=True)
    p_search.add_argument("--q", required=True)
    p_search.add_argument("--account", help="Filter by account label")
    p_search.add_argument("--limit", default="50")
    p_search.add_argument("--format", choices=["text", "json"], default="text")
    p_search.set_defaults(func=cmd_search)

    p_acc = sub.add_parser("accounts", help="List accounts in the database")
    p_acc.add_argument("--db", required=True)
    p_acc.set_defaults(func=cmd_list_accounts)

    args = p.parse_args(argv)
    args.func(args)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

