"""Compare staged research tables without executing workbook code."""
import argparse
from collections import Counter
import csv
import hashlib
import io
import json
from pathlib import Path
import sys


def table(path, sheet, column):
    data = Path(path).read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    ext = Path(path).suffix.lower()
    if ext == ".xlsx":
        from openpyxl import load_workbook
        book = load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
        try:
            if sheet is None and len(book.worksheets) != 1:
                raise ValueError("多工作表文件必须指定工作表名称")
            ws = book[sheet] if sheet is not None else book.worksheets[0]
            ws.reset_dimensions()
            result = measure(ws.values, column)
        finally:
            book.close()
    elif ext in {".csv", ".tsv"}:
        if sheet is not None:
            raise ValueError("CSV/TSV 请省略工作表名")
        with io.TextIOWrapper(io.BytesIO(data), encoding="utf-8-sig", newline="") as stream:
            result = measure(csv.reader(stream, delimiter="\t" if ext == ".tsv" else ",", strict=True), column)
    else:
        raise ValueError("仅支持 UTF-8 CSV、TSV 和 XLSX")
    return (*result, digest)


def measure(rows, column):
    rows = iter(rows)
    headers = next(rows, ())
    if not any(value not in (None, "") for value in headers):
        raise ValueError("首行需要包含表头")
    if column is not None and headers.count(column) != 1:
        raise ValueError(f"编号列缺失或重名：{column}")
    index = headers.index(column) if column is not None else None
    count, ids = 0, Counter()
    for number, row in enumerate(rows, 2):
        if not any(value not in (None, "") for value in row):
            continue
        count += 1
        if index is not None:
            value = row[index] if index < len(row) else None
            if type(value) not in (int, str) or not str(value).strip() or str(value).startswith("="):
                raise ValueError(f"第 {number} 行的编号须为非空文本或整数")
            ids[str(value)] += 1
    return count, ids


KINDS = ("row_count", "id_set", "id_multiset")


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError(message)


def main():
    result = dict(kind=None, passed=False, input_rows=None, output_rows=None,
                  source_sha256=None, output_sha256=None)
    try:
        parser = Parser(description=__doc__, add_help=False, allow_abbrev=False)
        parser.add_argument("--kind", required=True)
        for side in ("source", "output"):
            parser.add_argument(f"--{side}", required=True)
            parser.add_argument(f"--{side}-sheet")
            parser.add_argument(f"--{side}-column")
        args = parser.parse_args()
        result["kind"] = args.kind
        if args.kind not in KINDS:
            raise ValueError("--kind must be one of " + ", ".join(KINDS))
        if args.kind != "row_count" and not (args.source_column or "").strip():
            raise ValueError("--source-column is required for ID checks")
        output_column = args.source_column if args.output_column is None else args.output_column
        result["input_rows"], source, result["source_sha256"] = table(
            args.source, args.source_sheet, args.source_column)
        result["output_rows"], output, result["output_sha256"] = table(
            args.output, args.output_sheet, output_column)
        if args.kind == "row_count":
            result["passed"] = result["input_rows"] == result["output_rows"]
        elif args.kind == "id_set":
            missing = sorted(source.keys() - output.keys())
            added = sorted(output.keys() - source.keys())
            result.update(passed=not missing and not added, missing=missing[:10], added=added[:10],
                          missing_count=len(missing), added_count=len(added))
        elif args.kind == "id_multiset":
            changed = sorted(key for key in source.keys() | output.keys() if source[key] != output[key])
            result.update(passed=not changed, count_mismatch_count=len(changed), count_mismatches=[
                dict(id=key, source_count=source[key], output_count=output[key]) for key in changed[:10]])
    except Exception as exc:
        result["error"] = str(exc)
        print(json.dumps(result))
        print(f"Table check failed: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0 if result["passed"] is True else 2


if __name__ == "__main__":
    sys.exit(main())
