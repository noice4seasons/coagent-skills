import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { backupDirFor, beginStage, cleanStorage, cleanStorageIfDue, finishStage, retainStageForRecovery } from '../dist/storage.js';

const DAY = 86400000;
const daysAgo = n => new Date(Date.now() - n * DAY);
const read = async p => JSON.parse(await readFile(p, 'utf8'));
const save = (p, v) => writeFile(p, JSON.stringify(v));
const exists = p => lstat(p).then(() => true, e => e.code === 'ENOENT' ? false : Promise.reject(e));
async function setup(t) {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'coagent-storage-test-')));
    const env = ['COAGENT_STAGE_ROOT','COAGENT_BACKUP_ROOT'].map(k => [k, process.env[k]]);
    const workspace = path.join(base, 'work'), auditDir = path.join(base, 'history');
    process.env.COAGENT_STAGE_ROOT = path.join(base, 'stage');
    process.env.COAGENT_BACKUP_ROOT = path.join(base, 'backup');
    await mkdir(workspace);
    t.after(async () => {
        for (const [k,v] of env) if (v === undefined) delete process.env[k]; else process.env[k] = v;
        await rm(base, { recursive: true, force: true });
    });
    return { base, workspace, auditDir };
}
async function fixture({ workspace, auditDir }, { status = 'applied', age = 40, key } = {}) {
    const run_id = randomUUID(), folder = path.join(auditDir, 'runs', run_id);
    await mkdir(folder, { recursive: true });
    const backupDir = backupDirFor({ folder, run_id });
    await mkdir(backupDir, { recursive: true });
    await writeFile(path.join(backupDir, '0.bin'), 'prior');
    const manifest = path.join(folder, 'rollback-manifest.json');
    await save(manifest, { run_id, version: 1, status, workspace, backupDir, entries: [{ backup: '0.bin' }] });
    await save(path.join(folder, 'task.json'), { workspace, tool: 'gpt_edit_workspace', idempotency_key: key });
    await save(path.join(folder, 'result.json'), { run_id, changed_files: Array(20000).fill('large-path-data') });
    await save(path.join(folder, 'stage-before.json'), { input: 'hash' });
    await save(path.join(folder, 'response.json'), { summary: 'ok' });
    for (const f of [manifest,path.join(folder, 'result.json')]) await utimes(f, daysAgo(age), daysAgo(age));
    return { run_id, folder, manifest, backupDir };
}

test('leases use configured storage, clean after success/failure and preserve a replaced directory', async t => {
    const { workspace } = await setup(t);
    const a = await beginStage('build', [workspace]);
    assert.equal(path.dirname(a.path), process.env.COAGENT_STAGE_ROOT);
    await writeFile(path.join(a.path, 'result'), 'bytes');
    await finishStage(a);
    assert.equal(await exists(a.path), false);
    await assert.rejects(beginStage('edit', [process.env.COAGENT_STAGE_ROOT]), /重叠/);
    const b = await beginStage('edit', [workspace]);
    await rename(b.path, b.path + '-original');
    await mkdir(b.path);
    await assert.rejects(finishStage(b), /身份/);
    assert.equal(await exists(b.path), true);
});

test('orphan cleanup uses ownership, process liveness and a grace period', async t => {
    const { auditDir } = await setup(t);
    const a = await beginStage('build'), b = await beginStage('edit'), c = await beginStage('build');
    const gone = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
    for (const [v, pid, age] of [[a,gone,2],[b,process.pid,2],[c,gone,0]]) {
        await save(v.record, { ...v, pid, created: +daysAgo(age) });
    }
    const foreign = path.join(a.base, 'coagent-build-' + randomUUID());
    await mkdir(foreign);
    assert.deepEqual((await cleanStorage({ auditDir })).stages, [a.path]);
    assert.equal(await exists(a.path), true);
    const r = await cleanStorage({ auditDir, apply: true });
    assert.deepEqual(r.warnings, []);
    for (const f of [b.path,c.path,foreign]) assert.equal(await exists(f), true);
    assert.equal(await exists(a.path), false);
});

test('retention marks expiry, drops owned preimages and compacts the duplicate audit lists', async t => {
    const s = await setup(t), old = await fixture(s), recent = await fixture(s, { age: 2 });
    const preview = await cleanStorage({ auditDir: s.auditDir });
    assert.deepEqual(preview.backups, [old.backupDir]);
    assert.ok(await exists(path.join(old.backupDir, '0.bin')));
    const result = await cleanStorage({ auditDir: s.auditDir, apply: true });
    assert.deepEqual(result.warnings, []);
    assert.equal(await exists(old.backupDir), false);
    assert.equal(await exists(path.join(old.folder, 'stage-before.json')), false);
    assert.ok(await exists(path.join(old.folder, 'response.json')));
    assert.ok(await exists(path.join(old.folder, 'rollback-expired.json')));
    assert.equal((await read(old.manifest)).status, 'expired');
    const receipt = await read(path.join(old.folder, 'result.json'));
    assert.equal(receipt.total_changed_files, 20000);
    assert.equal(receipt.changed_files.length, 10);
    assert.ok(await exists(recent.backupDir));
    assert.deepEqual((await cleanStorage({ auditDir: s.auditDir, apply: true })).audits, []);
});

test('incomplete, conflicting, live, foreign and unrecognized rollback material survives', async t => {
    const s = await setup(t), unfinished = await fixture(s, { status: 'prepared' }), conflict = await fixture(s, { status: 'conflict_preserved' });
    const log = await fixture(s); await writeFile(log.manifest + '.progress.ndjson','');
    const foreign = await fixture(s); const fm = await read(foreign.manifest);
    await save(foreign.manifest, { ...fm, backupDir: s.workspace });
    await utimes(foreign.manifest, daysAgo(40), daysAgo(40));
    const odd = await fixture(s); await writeFile(path.join(odd.backupDir,'user-file'), 'keep');
    const key = 'in-progress-test', active = await fixture(s, { key });
    const idem = path.join(s.auditDir, 'idempotency'); await mkdir(idem);
    await save(path.join(idem, createHash('sha256').update(key).digest('hex') + '.json'), { run_id: active.run_id, status:'in_progress' });
    const r = await cleanStorage({ auditDir: s.auditDir, apply: true });
    assert.deepEqual(r.audits, []);
    for (const v of [unfinished,conflict,log,foreign,odd,active]) {
        assert.ok(await exists(path.join(v.backupDir, '0.bin')));
        assert.equal(await exists(path.join(v.folder,'rollback-expired.json')), false);
    }
    const locked = await fixture(s); const tx = path.join(s.auditDir, 'transactions'); await mkdir(tx, { recursive: true });
    await save(path.join(tx, 'live.json'), { workspace: s.workspace, pid: process.pid });
    const busy = await cleanStorage({ auditDir: s.auditDir, apply: true });
    assert.ok(busy.warnings.some(x => x.includes('事务')));
    assert.ok(await exists(path.join(locked.backupDir, '0.bin')));
});

test('daily automatic passes are shared across processes; explicit preview is independent', async t => {
    const { auditDir } = await setup(t);
    const today = Date.now();
    const pair = await Promise.all([cleanStorageIfDue({ auditDir, now:today }), cleanStorageIfDue({ auditDir, now:today })]);
    assert.equal(pair.filter(Boolean).length, 1);
    assert.equal(await cleanStorageIfDue({ auditDir, now:today }), null);
    assert.ok(await cleanStorageIfDue({ auditDir, now:today + DAY }));
    assert.equal((await readdir(path.join(auditDir, 'maintenance'))).length, 1);
    assert.equal((await cleanStorage({ auditDir })).apply, false);
});
test('legacy recovery uses a timed lease and recognizes only the two managed backup layouts', async t => {
    const s = await setup(t), lease = await beginStage('build');
    const held = await retainStageForRecovery(lease, 30);
    const a = await fixture(s), manifest = await read(a.manifest);
    const local = path.join(a.folder, 'backups');
    await rename(a.backupDir, local);
    manifest.backupDir = local;
    manifest.entries.push({ backup:'1.bin' }); // pre-existing loss must be reported accurately
    await save(a.manifest, manifest);
    await utimes(a.manifest, daysAgo(40), daysAgo(40));
    const r = await cleanStorage({ auditDir:s.auditDir, apply:true });
    assert.deepEqual(r.missing_backups, [{run_id:a.run_id,expected:2,already_missing:1}]);
    assert.ok(await exists(held.path));
    assert.equal((await read(path.join(a.folder, 'rollback-expired.json'))).present_backup_count,1);
    const later = await cleanStorage({ auditDir:s.auditDir, now:Date.parse(held.expires_at) + 1, apply:true });
    assert.deepEqual(later.stages,[held.path]);
});
