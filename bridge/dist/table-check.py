"""Compare research tables. Both the Bridge and the installed ops checker use this reader."""
import argparse
from collections import Counter, defaultdict
import csv
import hashlib
from heapq import nsmallest
import io
import json
from pathlib import Path
import sys


KINDS = ("row_count", "id_set", "id_multiset")


class DigestReader(io.RawIOBase):
    """Hash the exact CSV/TSV bytes handed to the text decoder."""
    def __init__(self, stream, digest):
        self.stream, self.digest = stream, digest

    def readable(self):
        return True

    def readinto(self, buffer):
        size = self.stream.readinto(buffer)
        self.digest.update(memoryview(buffer)[:size])
        return size


def measure(rows, columns):
    rows = iter(rows)
    headers = next(rows, ())
    if not any(value not in (None, "") for value in headers):
        raise ValueError("首行需要包含表头")
    counters, errors, indices = {}, {}, {}
    for key in columns:
        if headers.count(key) != 1:
            errors[key] = f"编号列缺失或重名：{key}"
        else:
            indices[key] = headers.index(key)
            counters[key] = Counter()
    count = 0
    for number, row in enumerate(rows, 2):
        if not any(value not in (None, "") for value in row):
            continue
        count += 1
        for key, index in indices.items():
            if key in errors:
                continue
            value = row[index] if index < len(row) else None
            if type(value) not in (int, str) or not str(value).strip() or str(value).startswith("="):
                errors[key] = f"第 {number} 行的编号须为非空文本或整数"
            else:
                counters[key][str(value)] += 1
    return count, counters, errors


def scan_file(file, requests):
    path = Path(file)
    result = {}
    if path.suffix.lower() in {".csv", ".tsv"}:
        for sheet in requests:
            if sheet is not None:
                result[sheet] = ValueError("CSV/TSV 请省略工作表名")
        digest = hashlib.sha256()
        with path.open("rb", buffering=0) as raw:
            if None in requests:
                with io.TextIOWrapper(io.BufferedReader(DigestReader(raw, digest), 128 * 1024),
                                      encoding="utf-8-sig", newline="") as stream:
                    reader = csv.reader(stream, delimiter="\t" if path.suffix.lower() == ".tsv" else ",", strict=True)
                    result[None] = measure(reader, requests[None])
            else:
                return result, None
        return result, digest.hexdigest()
    if path.suffix.lower() != ".xlsx":
        raise ValueError("仅支持 UTF-8 CSV、TSV 和 XLSX")
    from openpyxl import load_workbook
    # ZIP needs random access. All worksheet scans and the digest use one immutable snapshot.
    with io.BytesIO(path.read_bytes()) as snapshot:
        digest = hashlib.sha256(snapshot.getbuffer()).hexdigest()
        book = load_workbook(snapshot, read_only=True, data_only=False, keep_links=False)
        try:
            sheets = defaultdict(list)
            for key in requests:
                if key is None and len(book.worksheets) != 1:
                    result[key] = ValueError("多工作表文件必须指定工作表名称")
                else:
                    sheets[book.worksheets[0].title if key is None else key].append(key)
            for title, keys in sheets.items():
                try:
                    ws = book[title]
                    ws.reset_dimensions()
                    value = measure(ws.values, set().union(*(requests[k] for k in keys)))
                except Exception as exc:
                    value = exc
                for key in keys:
                    result[key] = value
        finally:
            book.close()
    return result, digest


def compare_many(source, output, specs, source_sheet=None, output_sheet=None,
                 source_column=None, output_column=None):
    if not isinstance(specs, list) or not specs:
        raise ValueError("检查列表须为非空数组")
    sides = [defaultdict(set), defaultdict(set)]
    checks = []
    for spec in specs:
        kind = spec["kind"]
        if kind not in KINDS:
            raise ValueError("--kind must be one of " + ", ".join(KINDS))
        scol = spec.get("source_column", source_column)
        ocol = spec.get("output_column", output_column if output_column is not None else scol)
        if kind != "row_count" and not (scol or "").strip():
            raise ValueError("--source-column is required for ID checks")
        keys = (spec.get("source_sheet", source_sheet), spec.get("output_sheet", output_sheet))
        for requests, key, col in zip(sides, keys, (scol, ocol)):
            columns = requests[key]
            if kind != "row_count":
                columns.add(col)
        checks.append((kind, keys, (scol, ocol)))

    (src, shash), (out, ohash) = [scan_file(file, req) for file, req in zip((source, output), sides)]
    results = []
    for kind, (si, oi), (sc, oc) in checks:
        r = dict(kind=kind, passed=False, input_rows=None, output_rows=None, source_sha256=shash, output_sha256=ohash)
        results.append(r)
        try:
            for side in (src[si], out[oi]):
                if isinstance(side, Exception):
                    raise side
            r["input_rows"], ss, se = src[si]
            r["output_rows"], os, oe = out[oi]
            if kind == "row_count":
                r["passed"] = r["input_rows"] == r["output_rows"]
                continue
            if sc in se or oc in oe:
                raise ValueError(se.get(sc) or oe[oc])
            a, b = ss[sc], os[oc]
            if kind == "id_set":
                missing, added = a.keys() - b.keys(), b.keys() - a.keys()
                r.update(passed=not missing and not added, input_ids=len(a), output_ids=len(b),
                         missing=nsmallest(10, missing), added=nsmallest(10, added),
                         missing_count=len(missing), added_count=len(added))
            else:
                changed = {key for key in a.keys() | b.keys() if a[key] != b[key]}
                r.update(passed=not changed, count_mismatch_count=len(changed), count_mismatches=[
                    dict(id=key, source_count=a[key], output_count=b[key]) for key in nsmallest(10, changed)])
        except Exception as exc:
            r["error"] = str(exc)
    return results


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError(message)


def main():
    result = dict(kind=None, passed=False, input_rows=None, output_rows=None,
                  source_sha256=None, output_sha256=None)
    try:
        # Bridge passes its JSON via stdin, outside the Windows command-line size limit.
        if len(sys.argv) == 4 and (sys.argv[3] == "-" or sys.argv[3].lstrip().startswith("{")):
            batch = sys.argv[3] == "-"
            specs = json.load(sys.stdin) if batch else [json.loads(sys.argv[3])]
            checks = compare_many(sys.argv[1], sys.argv[2], specs)
            if not batch and "error" in checks[0]:
                raise ValueError(checks[0]["error"])
            print(json.dumps(checks if batch else checks[0]))
            return 0
        parser = Parser(description=__doc__, add_help=False, allow_abbrev=False)
        mode = parser.add_mutually_exclusive_group(required=True)
        mode.add_argument("--kind")
        mode.add_argument("--checks-json", help="JSON array of checks for the same two files")
        for side in ("source", "output"):
            parser.add_argument(f"--{side}", required=True)
            parser.add_argument(f"--{side}-sheet")
            parser.add_argument(f"--{side}-column")
        args = parser.parse_args()
        result["kind"] = args.kind
        specs = [{"kind": args.kind}] if args.kind else json.loads(args.checks_json)
        results = compare_many(args.source, args.output, specs, args.source_sheet, args.output_sheet,
                               args.source_column, args.output_column)
        result = results[0] if args.kind else dict(passed=all(r["passed"] for r in results), checks=results)
        error = next((r["error"] for r in results if "error" in r), None)
        if error:
            raise ValueError(error)
    except Exception as exc:
        result["error"] = str(exc)
        print(json.dumps(result))
        print(f"Table check failed: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0 if result["passed"] else 2


if __name__ == "__main__":
    sys.exit(main())
