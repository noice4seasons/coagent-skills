"""Compare staged research tables without executing workbook code."""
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
    count, ids = 0, set()
    for number, row in enumerate(rows, 2):
        if not any(value not in (None, "") for value in row):
            continue
        count += 1
        if index is not None:
            value = row[index] if index < len(row) else None
            if type(value) not in (int, str) or not str(value).strip() or str(value).startswith("="):
                raise ValueError(f"第 {number} 行的编号须为非空文本或整数")
            ids.add(str(value))
    return count, ids


def compare(source, output, config):
    src_count, src_ids, src_hash = table(source, config.get("source_sheet"), config.get("source_column"))
    out_count, out_ids, out_hash = table(output, config.get("output_sheet"), config.get("output_column", config.get("source_column")))
    result = dict(input_rows=src_count, output_rows=out_count, source_sha256=src_hash, output_sha256=out_hash)
    if config["kind"] == "row_count":
        result["passed"] = src_count == out_count
    else:
        missing, added = src_ids - out_ids, out_ids - src_ids
        result.update(passed=not missing and not added, input_ids=len(src_ids), output_ids=len(out_ids),
                      missing_count=len(missing), added_count=len(added),
                      missing=sorted(missing)[:10], added=sorted(added)[:10])
    return result


if __name__ == "__main__":
    try:
        print(json.dumps(compare(sys.argv[1], sys.argv[2], json.loads(sys.argv[3])), ensure_ascii=True))
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
