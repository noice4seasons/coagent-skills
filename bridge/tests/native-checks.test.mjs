import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prepareChecks, verifyChecks } from '../dist/native-checks.js';
import { publish } from '../dist/isolator.js';

const root = await mkdtemp(path.join(tmpdir(), 'coagent-native-test-'));
after(() => rm(root, { recursive: true, force: true }));
async function fixture() {
    const runDir = await mkdtemp(path.join(root, 'run-'));
    const stage = path.join(runDir, 'stage'), workspace = path.join(runDir, 'workspace');
    await Promise.all([stage,workspace].map(dir => mkdir(dir)));
    return { stage, workspace, run: { folder: runDir }, signal: new AbortController().signal };
}
const allow = { hasInput: () => true, hasOutput: () => true };
const id = { kind: 'id_set', source: 'a.csv', output: 'b.csv', source_column: 'id' };
const rows = { kind: 'row_count', source: 'a.csv', output: 'b.csv' };
async function baseline(f, text) {
    await Promise.all([f.stage, f.workspace].map(dir => writeFile(path.join(dir, 'a.csv'), text)));
}
test('独立检查对照原始输入，识别等行数但样品被替换，支持带换行的 CSV', async () => {
    const f = await fixture();
    await baseline(f, '\uFEFFid,note\r\n001,"line 1\nline 2"\r\n002,x\r\n');
    const plan = await prepareChecks([rows,id], { ...f, ...allow });
    await writeFile(path.join(f.stage, 'a.csv'), 'id,note\n001,a\n003,b');
    await writeFile(path.join(f.stage, 'b.csv'), 'id,note\n003,b\n001,a');
    await assert.rejects(verifyChecks(plan,f), /002/);
    const [count,ids] = JSON.parse(await readFile(path.join(f.run.folder,'native-checks.json')));
    assert.equal(count.passed,true);
    assert.deepEqual([ids.missing,ids.added],[['002'],['003']]);
});
test('XLSX 指定工作表与 TSV 按文本编号比较，跳过空行', async () => {
    const f = await fixture();
    const src = path.join(f.workspace, 'source.xlsx');
    await promisify(execFile)(process.env.COAGENT_PYTHON, ['-I','-c',
        "import sys,openpyxl as x; w=x.Workbook(); s=w.create_sheet('Samples'); s.append(['id']); s.append(['001']); s.append([]); s.append(['002']); w.save(sys.argv[1])",src]);
    await writeFile(path.join(f.stage,'source.xlsx'), await readFile(src));
    await writeFile(path.join(f.stage,'out.tsv'),'name\tnote\n002\tb\n001\ta\n');
    const spec = { ...id, source:'source.xlsx', source_sheet:'Samples', output:'out.tsv', output_column:'name' };
    const plan = await prepareChecks([spec],{...f,...allow});
    const res = await verifyChecks(plan,f);
    const [actual] = JSON.parse(await readFile(res.evidencePath));
    assert.equal(actual.passed,true);
    assert.equal(actual.input_rows,2);
});
test('已有测试限于授权命令，在真实只读沙箱返回成功和失败的退出码', async () => {
    for (const exit of [0,1]) {
        const f = await fixture();
        const spec = {kind:'node_test',file:'quality.test.cjs'};
        await writeFile(path.join(f.stage,spec.file), exit ? "throw Error('expected fixture failure')" : "require('node:assert/strict').equal(1,1)");
        await assert.rejects(prepareChecks([spec],{...f,...allow,grant:{allowed_operations:['modify']}}),/run_checks/);
        const plan = await prepareChecks([spec],{...f,...allow,grant:{allowed_operations:['run_checks'],allowed_check_commands:['node --test quality.test.cjs']}});
        if (exit) await assert.rejects(verifyChecks(plan,f),/退出码 1/);
        else await verifyChecks(plan,f);
        const [e] = JSON.parse(await readFile(path.join(f.run.folder,'native-checks.json')));
        assert.equal(e.exit_code,exit);
        assert.equal(e.passed,!exit);
        assert.match(e.output_tail, /quality.test.cjs/);
    }
});
test('输入超出声明范围、已有测试被改写或已核验产物被替换时停止交付', async () => {
    const f = await fixture();
    await assert.rejects(prepareChecks([id],{...f,...allow,hasInput:()=>false}),/已声明/);
    await baseline(f,'id\n1\n');
    await assert.rejects(prepareChecks([id],{...f,...allow,hasOutput:()=>false}),/写入清单/);
    await writeFile(path.join(f.stage,'a.test.js'),'');
    const plan = await prepareChecks([{kind:'node_test',file:'a.test.js'}],{...f,...allow});
    await writeFile(path.join(f.stage,'a.test.js'),'changed');
    await assert.rejects(verifyChecks(plan,f),/被改写/);
    await mkdir(path.join(f.stage,'output'));
    await writeFile(path.join(f.stage,'output','o.csv'),'id\n2\n');
    const dest = path.join(f.run.folder,'published');
    await assert.rejects(publish(f.stage,dest,['o.csv'],undefined,new Map([['o.csv','different hash']])),/发生变化/);
    await assert.rejects(readFile(path.join(dest,'o.csv')),{code:'ENOENT'});
});
