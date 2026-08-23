#!/usr/bin/env python3
# 校验 D1 导出的 SQL 备份是否“看起来正常”（非空 + 包含关键表）。
import sys
from pathlib import Path


REQUIRED_TABLES = [
    "customers",
    "entitlements",
    "devices",
    "device_slots",
    "audit_events",
]


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: python3 scripts/ops/verify_backup_sql.py <backup.sql>", file=sys.stderr)
        return 2

    p = Path(sys.argv[1])
    if not p.exists():
        print(f"Backup not found: {p}", file=sys.stderr)
        return 2

    size = p.stat().st_size
    if size < 200:  # too small to be a real export
        print(f"Backup too small: {p} ({size} bytes)", file=sys.stderr)
        return 3

    raw = p.read_text(encoding="utf-8", errors="replace")
    missing = []
    for t in REQUIRED_TABLES:
        if f"CREATE TABLE" not in raw or t not in raw:
            # D1 export may output inserts first; still ensure name appears.
            if t not in raw:
                missing.append(t)

    if missing:
        print(f"Backup seems incomplete, missing table names: {', '.join(missing)}", file=sys.stderr)
        return 4

    print(f"OK: backup looks valid ({size} bytes): {p}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

