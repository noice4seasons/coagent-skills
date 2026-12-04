import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';

const base = await realpath(tmpdir()), root = await mkdtemp(path.join(base, 'coagent-io-test-'));
process.env.COAGENT_AUDIT_ROOT = path.join(root, 'audit');
process.env.COAGENT_BACKUP_ROOT = path.join(root, 'bulk-backups');
process.env.COAGENT_STAGE_ROOT = path.join(root, 'stages');
delete process.env.COAGENT_CACHE_ROOT;
after(async () => {
    assert.equal(path.dirname(await realpath(root)), base);
    assert.ok(path.basename(root).startsWith('coagent-io-test-'));
    await rm(root, { recursive: true, maxRetries: 3 });
});
const { copyAndHash, mapFiles } = await import('../dist/file-io.js');
const { applyFileMoves, createSnapshotAndApply, rollbackFromManifest, sha256Buffer } = await import('../dist/snapshot-rollback.js');
const { editWorkspace } = await import('../dist/edit.js');
const { addGrant } = await import('../dist/edit-grants.js');
const missing = p => assert.rejects(lstat(p), { code: 'ENOENT' });
async function fixture() {
    const dir = await mkdtemp(path.join(root, 'case-')), workspace = path.join(dir, 'workspace');
    await mkdir(workspace);
    const args = { workspace, manifestPath: path.join(dir, 'rollback-manifest.json'), backupDir: path.join(dir, 'preimages'),
        runId: randomUUID(), writeScope: ['**'], maxFileBytes: 8 * 1024 * 1024, metrics: {} };
    return { dir, args, f: rel => path.join(workspace, rel) };
}
test('分块复制计算摘要，拒绝超长文件和已有目标，不留下本次未完成的文件', async () => {
    const { f } = await fixture(), bytes = Buffer.alloc(1024 * 1024 + 1, 42);
    await writeFile(f('source'), bytes);
    assert.deepEqual(await copyAndHash(f('source'), f('copy')), { hash: sha256Buffer(bytes), bytes: bytes.length });
    await assert.rejects(copyAndHash(f('source'), f('small'), { maxBytes: 32 }), { code: 'scope_violation' });
    await missing(f('small'));
    await writeFile(f('existing'), 'keep');
    await assert.rejects(copyAndHash(f('source'), f('existing')), { code: 'EEXIST' });
    assert.equal(await readFile(f('existing'), 'utf8'), 'keep');
});
test('同批大文件限两路且小文件开放更多并发，错误前会等待活动任务退出', async () => {
    for (const [bytes, expected] of [[100 * 1024 * 1024, 2], [1, 16]]) {
        let active = 0, max = 0;
        await mapFiles(Array.from({ length: 20 }), async () => {
            ++active; max = Math.max(max, active);
            await new Promise(r => setImmediate(r));
            --active;
        }, undefined, () => bytes);
        assert.equal(max, expected);
    }
    let active = 0;
    await assert.rejects(mapFiles([0,1,2], async i => {
        if (i === 1) throw new Error('interrupted');
        ++active; await new Promise(r => setImmediate(r)); --active;
    }), /interrupted/);
    assert.equal(active, 0);
});
test('备份准备失败时只移除本次创建文件，保留原有备份和工作区', async () => {
    const { dir, args, f } = await fixture();
    await mkdir(args.backupDir);
    await writeFile(path.join(args.backupDir, '1.bin'), 'keep');
    for (const name of ['a','b']) await writeFile(f(name), 'old');
    const stage = path.join(dir, 'stage'); await writeFile(stage, 'new');
    await assert.rejects(createSnapshotAndApply({ ...args, changes: ['a','b'].map(relPath => ({
        op: 'modify', relPath, tempFile: stage, expectedBeforeSha256: sha256Buffer('old')
    })) }), { code: 'EEXIST' });
    assert.deepEqual(await readdir(args.backupDir), ['1.bin']);
    assert.equal(await readFile(path.join(args.backupDir, '1.bin'), 'utf8'), 'keep');
    assert.equal(await readFile(f('a'), 'utf8'), 'old');
    await missing(args.manifestPath);
});
test('确切的同卷移动不复制前像，回滚保留外部改写，同时恢复无冲突的其他项', async () => {
    const { args, f } = await fixture();
    for (const name of ['a','b']) await writeFile(f(name), name);
    const inode = (await lstat(f('a'), { bigint: true })).ino;
    const m = await applyFileMoves({ ...args, moves: [{ from:'a', to:'new/a' },{ from:'b', to:'new/b' }] });
    assert.equal((await lstat(f('new/a'), { bigint: true })).ino, inode);
    await missing(f('a')); await missing(f('b')); await missing(args.backupDir);
    assert.equal(m.kind, 'file_moves');
    assert.deepEqual([args.metrics.move_files, args.metrics.backup_bytes], [2,0]);
    await writeFile(f('new/b'), 'external');
    const result = await rollbackFromManifest(args.manifestPath);
    assert.deepEqual(result.conflicts, ['b']); assert.equal(result.rolled_back, 1);
    assert.equal(await readFile(f('a'), 'utf8'), 'a');
    assert.equal(await readFile(f('new/b'), 'utf8'), 'external');
    await missing(f('new/a')); await missing(f('b'));
});
test('移动拒绝覆盖、重复路径、越权和超限，过期的清单不能恢复', async () => {
    const { args, dir, f } = await fixture(); await writeFile(f('source'), 'original'); await writeFile(f('occupied'), 'other');
    for (const [moves, options, code] of [
        [[{ from:'source', to:'occupied' }], {}, 'concurrent_conflict'],
        [[{ from:'source', to:'new' },{ from:'new', to:'other' }], {}, 'scope_violation'],
        [[{ from:'source', to:'new' }], { writeScope:['source'] }, 'scope_violation'],
        [[{ from:'source', to:'new' }], { maxFileBytes:1 }, 'scope_violation']
    ]) {
        await assert.rejects(applyFileMoves({ ...args, ...options, moves }), { code });
        assert.equal(await readFile(f('source'), 'utf8'), 'original'); await missing(args.manifestPath);
    }
    await applyFileMoves({ ...args, moves:[{ from:'source', to:'new' }] });
    await writeFile(path.join(dir, 'rollback-expired.json'), '{}');
    await assert.rejects(rollbackFromManifest(args.manifestPath), { code:'rollback_expired' });
    assert.equal(await readFile(f('new'),'utf8'),'original'); await missing(f('source'));
});
test('移动回放能恢复原子改名已完成、应用标记尚未写入的状态', async () => {
    const { args,f } = await fixture(); await writeFile(f('a'), 'a');
    const m = await applyFileMoves({ ...args, moves:[{ from:'a',to:'nested/a' }] });
    m.status = 'prepared'; m.created_dirs = [];
    const e = m.entries[0]; e.applied = false; delete e.afterSha256;
    const digest = e.beforeSha256; delete e.beforeSha256; delete e.intendedSha256;
    await writeFile(args.manifestPath, JSON.stringify(m));
    await writeFile(args.manifestPath + '.progress.ndjson', JSON.stringify({ phase:'apply',i:0,s:'applying',digest,dirs:['nested'] }) + '\n');
    assert.equal((await rollbackFromManifest(args.manifestPath)).status, 'rolled_back');
    assert.equal(await readFile(f('a'),'utf8'), 'a'); await missing(f('nested'));
});
test('模型报告明确失败时无需全副本差异扫描；暂存位于配置根并按次清理', async () => {
    const { args, dir, f } = await fixture(), grantsFile = path.join(dir, 'grants.json');
    await writeFile(f('a'), 'old');
    const req = { workspace:args.workspace, write_scope:['a'], allowed_operations:['modify'], user_approved:true,
        request:'edit', user_named_model:'mock' };
    await addGrant({ ...req, id:'test', max_file_bytes:16 }, grantsFile);
    let failure, stagePath;
    await assert.rejects(editWorkspace(req, undefined, { grantsFile, locateCodex:async ()=>'mock',
        runCodex: async (_exe, cli, stage) => {
            stagePath = stage;
            assert.equal(path.relative(process.env.COAGENT_STAGE_ROOT, stage).split(path.sep).length, 2);
            await writeFile(path.join(stage, 'a'), Buffer.alloc(1000));
            await writeFile(cli[cli.indexOf('-o')+1], JSON.stringify({status:'failed',summary:'failed',checks:[],intended_changes:[],commands_run:[]}));
            return randomUUID();
        } }), e => { failure=e; return e.code === 'edit_failed'; });
    assert.equal(await readFile(f('a'), 'utf8'), 'old'); await missing(stagePath);
    const metrics=JSON.parse(await readFile(path.join(failure.audit_dir, 'metrics.json'), 'utf8'));
    assert.equal(metrics.input_bytes, 3); assert.equal(metrics.input_files, 1);
    assert.equal(metrics.diff_ms, undefined);
});
test('真实无覆盖系统改名拒绝抢先创建的目标；Python 不可用时整个清单不动', async () => {
    const { args, f } = await fixture();
    const { withMoveWorker } = await import('../dist/move-no-replace.js');
    await writeFile(f('a'), 'source'); await writeFile(f('new'), 'external');
    await withMoveWorker(renameExclusive => assert.rejects(renameExclusive(f('a'), f('new')), { code:'concurrent_conflict', syscallRejected:true }));
    assert.equal(await readFile(f('new'),'utf8'), 'external');
    await unlink(f('new'));
    const old = process.env.COAGENT_PYTHON;
    process.env.COAGENT_PYTHON = f('missing-python.exe');
    try {
        await assert.rejects(applyFileMoves({ ...args, moves:[{from:'a',to:'new'}] }), {code:'move_worker_failed'});
        assert.equal(await readFile(f('a'),'utf8'), 'source'); await missing(f('new')); await missing(args.manifestPath);
    } finally { if (old === undefined) delete process.env.COAGENT_PYTHON; else process.env.COAGENT_PYTHON = old; }
});
test('幂等键包含检查前提变更，无须执行模型来查出冲突', async () => {
    const { args, dir, f } = await fixture(), grantsFile=path.join(dir,'grants.json');
    const req={workspace:args.workspace,write_scope:['a'],allowed_operations:['modify'],request:'edit',user_named_model:'mock',
        user_approved:true,required_checks:['one'],idempotency_key:randomUUID()};
    await addGrant({...req,id:'grant'},grantsFile); await writeFile(f('a'),'old');
    const call = file => editWorkspace({...req,check_prerequisites:[{check:'one',files:[file]}]},undefined,
        {grantsFile,locateCodex:async()=>assert.fail('must fail before opening model')});
    await assert.rejects(call('missing'), {code:'check_preflight_failed'});
    await assert.rejects(call('different'), {code:'idempotency_conflict'});
});
test('Git 默认按未跟踪目录记录，全集模式保留具体未跟踪文件', async () => {
    const { args, f } = await fixture();
    const { captureGitMeta } = await import('../dist/snapshot-rollback.js');
    const { execFile } = await import('node:child_process');
    await new Promise((resolve,reject)=>execFile('git',['init','-q'],{ cwd:args.workspace,windowsHide:true },e=>e?reject(e):resolve()));
    await mkdir(f('nested')); await writeFile(f('nested/file'), 'data'); await writeFile(f('file'), 'root');
    const original=process.env.COAGENT_FULL_GIT_STATUS;
    try {
        delete process.env.COAGENT_FULL_GIT_STATUS;
        const brief=await captureGitMeta(args.workspace);
        assert.ok(brief.porcelain.includes('?? nested/\0')); assert.ok(brief.porcelain.includes('?? file\0'));
        assert.ok(!brief.porcelain.includes('nested/file'));
        process.env.COAGENT_FULL_GIT_STATUS='1';
        assert.ok((await captureGitMeta(args.workspace)).porcelain.includes('?? nested/file\0'));
    } finally { if(original===undefined) delete process.env.COAGENT_FULL_GIT_STATUS; else process.env.COAGENT_FULL_GIT_STATUS=original; }
});
test('已回滚的压缩清单从过期回执读取真实恢复数，重复调用不触碰文件', async () => {
    const {args,dir} = await fixture();
    await writeFile(args.manifestPath,JSON.stringify({version:1,run_id:args.runId,workspace:args.workspace,
        backupDir:args.backupDir,status:'expired',entries:[]}));
    await writeFile(path.join(dir,'rollback-expired.json'),JSON.stringify({
        run_id:args.runId,previous_status:'rolled_back',entry_count:10,rolled_back_count:7}));
    assert.deepEqual(await rollbackFromManifest(args.manifestPath),{status:'rolled_back',rolled_back:7,conflicts:[],entries:[]});
});
