import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareChecks, verifyChecks } from '../dist/native-checks.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const worker = path.join(repo, 'bridge/dist/table-check.py');
const python = process.env.COAGENT_PYTHON || 'python';
const specs = [{ kind: 'row_count' }, { kind: 'id_set', source_column: 'id' },
    { kind: 'id_set', source_column: 'group' }, { kind: 'id_multiset', source_column: 'id' }];
const text = 'id,group\n001,x\n002,y\n001,y\n';
const hash = s => createHash('sha256').update(s).digest('hex');
async function fixture(t) {
    const root = await mkdtemp(path.join(tmpdir(), 'coagent-table-batch-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const stage = path.join(root, 'stage');
    await mkdir(stage);
    const src = path.join(root, 'src.csv'), dst = path.join(stage, 'dst.csv');
    await Promise.all([src, dst, path.join(stage, 'src.csv')].map(f => writeFile(f, text)));
    return { stage, workspace: root, src, dst, run: { folder: root },
        hasInput: () => true, hasOutput: () => true, signal: new AbortController().signal };
}

test('batch reads each CSV once for row count, two ID columns and frequencies, without buffering entire files', async t => {
    const f = await fixture(t);
    const script = [
        'import sys,json,runpy,pathlib', 'from unittest.mock import Mock,patch',
        'ns=runpy.run_path(sys.argv[1]); compare=ns["compare_many"]; g=compare.__globals__',
        'with patch.dict(g, measure=Mock(wraps=g["measure"])):',
        '    with patch.object(pathlib.Path, "read_bytes", side_effect=AssertionError("whole-file read")):',
        '        checks=compare(sys.argv[2],sys.argv[3],json.loads(sys.argv[4]))',
        '        assert g["measure"].call_count == 2, g["measure"].call_count',
        'print(json.dumps(checks))',
    ].join('\n');
    const check = spawnSync(python, ['-I', '-c', script, worker, f.src, f.dst, JSON.stringify(specs)], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    assert.deepEqual(JSON.parse(check.stdout).map(c => [c.passed,c.source_sha256,c.output_sha256]),
        specs.map(() => [true, hash(text), hash(text)]));
    const cli = spawnSync(python, ['-I', path.join(repo,'plugin/scripts/ops_table_check.py'), '--checks-json', JSON.stringify(specs),
        '--source', f.src, '--output', f.dst], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout).checks, JSON.parse(check.stdout));
});

test('batched native checks retain source baseline, individual failures and request order', async t => {
    const f = await fixture(t);
    const checks = [specs[2], specs[0], specs[1], {kind:'id_set', source_column:'absent'}]
        .map(spec => ({ ...spec, source:'src.csv', output:'dst.csv' }));
    const plan = await prepareChecks(checks, f);
    await writeFile(f.dst, text.replace('002', '003'));
    await assert.rejects(verifyChecks(plan, f), /002/);
    const evidence = async () => JSON.parse(await readFile(path.join(f.run.folder, 'native-checks.json')));
    const r = await evidence();
    assert.deepEqual(r.map(x => x.passed), [true, true, false, false]);
    assert.deepEqual(r[2].missing, ['002']);
    assert.match(r[3].error, /absent/);
    await writeFile(f.src, text.replace('002', '003'));
    f.run.folder = await mkdtemp(path.join(f.workspace, 'retry-'));
    await assert.rejects(verifyChecks(plan, f), /原始输入已变更/);
    assert.ok((await evidence()).every(x => !x.passed));
});
