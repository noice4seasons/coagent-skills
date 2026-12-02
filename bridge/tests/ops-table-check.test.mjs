import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = await mkdtemp(path.join(root, '表格 fixtures '));
after(() => rm(dir, { recursive: true, force: true }));
const checker = path.join(root, 'plugin/scripts/ops_table_check.py');

function python(args) {
    const result = spawnSync(process.env.COAGENT_PYTHON || 'python', ['-B', ...args], {
        cwd: root, encoding: 'utf8',
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
    });
    if (result.error) throw result.error;
    return result;
}

async function fixture(name, data) {
    const file = path.join(dir, name);
    await writeFile(file, data);
    return file;
}

function check(status, kind, source, output, ...options) {
    const run = python([checker, '--kind', kind, '--source', source, '--output', output, ...options]);
    assert.equal(run.status, status, run.stderr + run.stdout);
    const report = JSON.parse(run.stdout);
    assert.equal(report.kind, kind);
    assert.equal(report.passed, status === 0);
    if (status === 1) assert.ok(run.stderr.trim());
    return report;
}

const column = ['--source-column', 'id'];
const csv = '\uFEFFid,note\r\n001,a\r\n,\r\n1,b\r\n';
const source = await fixture('原始 表.csv', csv);
const reordered = await fixture('排序 表.csv', 'id,note\n1,b\n001,a\n');

test('BOM CSV supports all three checks with paths containing spaces', () => {
    for (const kind of ['row_count', 'id_set', 'id_multiset']) {
        const report = check(0, kind, source, reordered, ...(kind === 'row_count' ? [] : column));
        assert.equal(report.input_rows, 2);
        assert.equal(report.output_rows, 2);
        assert.equal(report.source_sha256, createHash('sha256').update(csv).digest('hex'));
        assert.match(report.output_sha256, /^[a-f0-9]{64}$/);
    }
});

test('short output fails row count and text IDs retain leading zeros', async () => {
    const short = await fixture('short.csv', 'id\n1\n');
    assert.equal(check(2, 'row_count', source, short).output_rows, 1);
    const report = check(2, 'id_set', source, short, ...column);
    assert.deepEqual(report.missing, ['001']);
    assert.equal(report.missing_count, 1);
    assert.deepEqual(report.added, []);
});

test('ID checks require a non-empty source column', () => {
    for (const kind of ['id_set', 'id_multiset']) {
        check(1, kind, source, reordered);
        check(1, kind, source, reordered, '--source-column', '');
    }
});

test('unknown kind fails even on identical inputs', () => {
    check(1, 'other', source, source);
});

test('multiset reports changed frequencies when sets match', async () => {
    const a = await fixture('a.csv', 'id\nA\nA\nB');
    const b = await fixture('b.csv', 'id\nA\nB\nB');
    check(0, 'id_set', a, b, ...column);
    const report = check(2, 'id_multiset', a, b, ...column);
    assert.equal(report.count_mismatch_count, 2);
    assert.deepEqual(report.count_mismatches, [
        { id: 'A', source_count: 2, output_count: 1 },
        { id: 'B', source_count: 1, output_count: 2 },
    ]);
});

test('XLSX requires sheet selection and compares with renamed TSV column', async (t) => {
    const probe = python(['-c', 'import importlib.util,sys; sys.exit(importlib.util.find_spec("openpyxl") is None)']);
    if (!process.env.COAGENT_PYTHON && probe.status === 1) return t.skip('openpyxl unavailable');
    const book = path.join(dir, '源 表.xlsx');
    const setup = python(['-c', [
        'import openpyxl, sys', 'w = openpyxl.Workbook()', 's = w.create_sheet("Samples")',
        's.append(["id"])', 's.append(["001"])', 's.append([1])', 'w.save(sys.argv[1])',
    ].join('\n'), book]);
    assert.equal(setup.status, 0, setup.stderr);
    const tsv = await fixture('target.tsv', 'key\tnote\n1\tb\n001\ta');
    const opts = [...column, '--output-column', 'key'];
    check(1, 'id_set', book, tsv, ...opts);
    check(0, 'id_multiset', book, tsv, ...opts, '--source-sheet', 'Samples');
    check(1, 'id_set', book, tsv, ...opts, '--source-sheet', 'Samples', '--output-sheet', 'x');
});

test('installer renders real templates with absolute paths containing spaces', () => {
    const run = python(['-c', [
        'from pathlib import Path', 'import sys', 'from install import PLUGIN, render_plugin_file',
        'base = Path(sys.argv[1])', 'exe = base / "Python Env/python.exe"', 'plugin = base / "Plugin Dir"',
        'assert "scripts/ops_table_check.py" in PLUGIN and "agents/coagent-ops.md" in PLUGIN',
        'for name in ("skills/coagent-router/SKILL.md", "agents/coagent-ops.md"):',
        '    data = (Path("plugin") / name).read_bytes()',
        '    out = render_plugin_file(name, data, runtime_name="0.3.0-test", python_exe=exe, plugin_dir=plugin).decode()',
        '    assert "@COAGENT_" not in out',
        '    if name.endswith("SKILL.md"): assert "0.3.0-test" in out',
        '    else: assert str(exe.resolve()) in out and str((plugin / "scripts/ops_table_check.py").resolve()) in out',
    ].join('\n'), dir]);
    assert.equal(run.status, 0, run.stderr);
});
