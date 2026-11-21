"""Rows of sqlite_stat1 (`tbl|idx|stat`, as the sqlite3 shell lists them)
as the INSERTs of src/production_stats.sql, each table's rows rounded to
two significant digits (a database's size, not its exact count)."""

import sys


def rounded(n: int) -> int:
    return n if n < 100 else int(float(f"{n:.2g}"))


def quoted(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


for line in sys.stdin:
    tbl, idx, stat = line.rstrip("\n").split("|")
    fields = stat.split(" ")
    fields[0] = str(rounded(int(fields[0])))
    idx_sql = quoted(idx) if idx else "NULL"
    print(f"INSERT INTO sqlite_stat1 VALUES ({quoted(tbl)}, {idx_sql}, {quoted(' '.join(fields))});")
