import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rm, rmdir, unlink } from 'node:fs/promises';
import { assertPlainPath, inTree } from './edit-grants.js';
import { atomicJson, auditRoot, uuid } from './audit-log.js';

const DAY = 86400000;
const missing = e => e.code === 'ENOENT';
const same = (a, b) => path.relative(a, b) === '';
const info = p => lstat(p).catch(e => { if (!missing(e)) throw e; return null; });
const entries = p => readdir(p, { withFileTypes: true }).catch(e => { if (!missing(e)) throw e; return []; });
const json = async p => {
    const s = await lstat(p);
    if (!s.isFile() || s.nlink !== 1) throw new Error('记录文件类型不符：' + p);
    return JSON.parse(await readFile(p, 'utf8'));
};
function directory(value) {
    if (!path.isAbsolute(value)) throw new Error('缓存根需要绝对路径：' + value);
    return path.resolve(value);
}
export const stageRoot = () => directory(process.env.COAGENT_STAGE_ROOT || tmpdir());
async function canonical(p) {
    try { return await realpath(p); }
    catch (err) {
        if (!missing(err) || path.dirname(p) === p) throw err;
        return path.join(await canonical(path.dirname(p)), path.basename(p));
    }
}
export const backupDirFor = run => {
    if (!uuid.test(run.run_id)) throw new Error('备份需要有效 run_id');
    return process.env.COAGENT_BACKUP_ROOT ? path.join(directory(process.env.COAGENT_BACKUP_ROOT), run.run_id) :
        path.join(directory(run.folder), 'backups');
};
function stageFields(base, kind, id) {
    if (!['build','edit','scratch'].includes(kind) || !uuid.test(id)) throw new Error('临时目录标记无效');
    const name = 'coagent-' + kind + '-' + id;
    return { path: path.join(base, name), record: path.join(base, '.coagent-leases', name + '.json') };
}
async function identity(folder) {
    const s = await lstat(folder, { bigint: true });
    if (!s.isDirectory() || s.ino === 0n) throw new Error('无法确认临时目录身份：' + folder);
    return [String(s.dev), String(s.ino), String(s.birthtimeNs)].join('/');
}
export async function beginStage(kind, excludedRoots = []) {
    const requested = stageRoot(), id = randomUUID();
    await assertPlainPath(requested, true);
    const base = await canonical(requested);
    const lease = { version: 1, kind, id, base, pid: process.pid, created: Date.now(), ...stageFields(base, kind, id) };
    const roots = await Promise.all(excludedRoots.map(r => canonical(directory(r))));
    if (roots.some(r => inTree(r, lease.path) || inTree(lease.path, r)))
        throw new Error('临时区与原始、输出或管理目录重叠');
    await assertPlainPath(path.dirname(lease.record), true);
    await mkdir(path.dirname(lease.record), { recursive: true });
    await mkdir(lease.path, { mode: 0o700 });
    try {
        lease.identity = await identity(lease.path);
        await atomicJson(lease.record, lease, true);
    } catch (e) { await rmdir(lease.path).catch(() => {}); throw e; }
    return lease;
}
async function checkLease(lease, base, marker) {
    const expected = stageFields(base, lease.kind, lease.id);
    if (lease.version !== 1 || !Number.isInteger(lease.pid) || lease.pid < 1 ||
        !same(base, lease.base) || !same(marker, expected.record) || !same(expected.path, lease.path) ||
        !same(marker, lease.record) || typeof lease.identity !== 'string' || !Number.isFinite(lease.created))
        throw new Error('忽略身份不明的临时目录');
    await assertPlainPath(expected.path, true);
    if (!await info(expected.path)) return false;
    if (await identity(expected.path) !== lease.identity || !same(await realpath(expected.path), expected.path))
        throw new Error('临时目录身份已改变：' + expected.path);
    return true;
}
async function removeOwnedStage(lease, base, marker) {
    if (await checkLease(lease, base, marker))
        await rm(stageFields(base, lease.kind, lease.id).path, { recursive: true, maxRetries: 2, retryDelay: 100 });
    await unlink(marker).catch(e => { if (!missing(e)) throw e; });
}
export async function finishStage(lease) {
    const base = directory(lease.base), marker = stageFields(base, lease.kind, lease.id).record;
    await assertPlainPath(marker);
    const saved = await json(marker);
    if (saved.id !== lease.id || saved.identity !== lease.identity || saved.pid !== process.pid)
        throw new Error('临时目录不属于本次任务');
    try { await removeOwnedStage(saved, base, marker); }
    catch (err) {
        // A transient Windows lock can outlive this call. Keep the marker for the next sweep.
        await atomicJson(marker, { ...saved, released: true }).catch(() => {});
        throw err;
    }
}
// For a one-time recovery of legacy, unpublished files. A retained directory is still
// identified by the same lease; normal jobs should use finishStage immediately.
export async function retainStageForRecovery(lease, days = 30) {
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('恢复期需要为 1–365 天');
    await assertPlainPath(lease.record);
    const saved = await json(lease.record);
    if (saved.pid !== process.pid || saved.id !== lease.id || saved.identity !== lease.identity ||
        !await checkLease(saved, directory(lease.base), lease.record)) throw new Error('恢复目录归属不明');
    const keep_until = Date.now() + days * DAY;
    await atomicJson(lease.record, { ...saved, released: true, keep_until });
    return { path: saved.path, expires_at: new Date(keep_until).toISOString() };
}
function pidAlive(pid) {
    try { process.kill(pid, 0); } catch (e) { return e.code !== 'ESRCH'; }
    return true;
}
async function staleStages(report, apply, now) {
    const requested = stageRoot();
    await assertPlainPath(requested, true);
    const base = await canonical(requested), dir = path.join(base, '.coagent-leases');
    await assertPlainPath(dir, true);
    for (const f of await entries(dir)) {
        if (!f.isFile() || !/^coagent-(build|edit|scratch)-[a-f0-9-]{36}\.json$/i.test(f.name)) continue;
        const marker = path.join(dir, f.name);
        try {
            const lease = await json(marker);
            await checkLease(lease, base, marker);
            if (Number.isFinite(lease.keep_until) && now < lease.keep_until) continue;
            if (lease.released !== true && (now - lease.created < DAY || pidAlive(lease.pid))) continue;
            if (apply) await removeOwnedStage(lease, base, marker);
            report.stages.push(lease.path);
        } catch (err) { if (!missing(err)) report.warnings.push(marker + '：' + err.message); }
    }
}
async function compactOutputs(folder) {
    // Keep task/response paths and idempotency/continuation receipts valid. Only the full
    // duplicated lists in a large result are reduced; original counts and a preview remain.
    const file = path.join(folder, 'result.json');
    if ((await info(file))?.size > 256 * 1024) {
        const v = await json(file);
        let changed = false;
        for (const k of ['created','modified','deleted','changed_files']) if (Array.isArray(v[k]) && v[k].length > 10) {
            v['total_' + k] = v[k].length;
            v[k] = v[k].slice(0, 10);
            changed = true;
        }
        if (changed) await atomicJson(file, { ...v, archive_truncated: true });
    }
    for (const name of ['stage-before.json','model-schema.json']) {
        const p = path.join(folder, name), s = await info(p);
        if (s?.isFile() && s.nlink === 1) await unlink(p);
    }
}
async function cleanRun(root, run, cutoff, apply, report) {
    const folder = path.join(root, 'runs', run), result = path.join(folder, 'result.json');
    const manifest = path.join(folder, 'rollback-manifest.json'), expired = path.join(folder, 'rollback-expired.json');
    const flag = path.join(folder, 'archive-cleaned.json');
    if (await info(flag)) return;
    const finished = (await info(result)) ?? await info(path.join(folder, 'error.json'));
    if (!finished?.isFile() || (finished.mtimeMs > cutoff && !await info(expired))) return;
    const task = await json(path.join(folder, 'task.json'));
    if (!['gpt_build_script','gpt_review_plan','gpt_audit_work','gpt_second_opinion','gpt_edit_workspace','coagent_move_files','coagent_verify_files'].includes(task.tool)) return;
    if (task.idempotency_key) {
        const { createHash } = await import('node:crypto');
        const key = createHash('sha256').update(task.idempotency_key).digest('hex');
        const keyFile = path.join(root, 'idempotency', key + '.json');
        if (!await info(keyFile)) return;
        const receipt = await json(keyFile);
        if (receipt.run_id !== run || !['completed','partial_completed','failed'].includes(receipt.status)) return;
    }
    const s = await info(manifest);
    const preferred = backupDirFor({ folder, run_id: run }), local = path.join(folder, 'backups');
    const record = { version: 1, run_id: run, expired_at: new Date().toISOString() };
    const sweep = async () => {
        if (await info(flag) || await info(manifest + '.progress.ndjson')) return;
        if (s) {
            const m = await json(manifest);
            const marked = await info(expired);
            if (marked && (await json(expired)).run_id !== run) return;
            if (m.version !== 1 || m.run_id !== run || !['applied','rolled_back','expired'].includes(m.status) ||
                !path.isAbsolute(m.workspace || '') || !path.isAbsolute(task.workspace || '') ||
                !same(m.workspace, task.workspace) || !path.isAbsolute(m.backupDir || '') ||
                (!same(preferred, m.backupDir) && !same(local, m.backupDir)) ||
                (!marked && ((await lstat(manifest)).mtimeMs > cutoff || m.status === 'expired'))) return;
            const backup = same(preferred, m.backupDir) ? preferred : local;
            await assertPlainPath(backup, true);
            const b = await info(backup);
            if (b && !b.isDirectory()) return;
            // Only remove regular payloads named by this run's own manifest. Leave unexpected
            // contents and old storage roots untouched even when a similarly named folder exists.
            const names = new Set();
            if (!Array.isArray(m.entries)) return;
            for (const [i, entry] of m.entries.entries()) if (entry.backup != null) {
                if (entry.backup !== i + '.bin') return;
                names.add(entry.backup);
            }
            const files = b ? await entries(backup) : [];
            if (files.some(f => !f.isFile() || !names.has(f.name))) return;
            if (apply) {
                if (!marked) await atomicJson(expired, { ...record, previous_status: m.status,
                    rolled_back_count: m.entries.filter(e => e.rollback_status === 'rolled_back').length,
                    entry_count: m.entries.length, expected_backup_count: names.size, present_backup_count: files.length,
                    already_missing_backup_count: names.size - files.length }, true);
                for (const f of files) await unlink(path.join(backup, f.name));
                if (b) await rmdir(backup);
                if (m.status !== 'expired') await atomicJson(manifest, { version: 1, run_id: run,
                    workspace: m.workspace, backupDir: backup, status: 'expired', entries: [], expiry_path: expired });
            }
            if (b) report.backups.push(backup);
            if (names.size > files.length && !marked) report.missing_backups.push({ run_id: run, expected: names.size, already_missing: names.size - files.length });
        } else if (await info(preferred) || await info(local)) return; // orphaned pre-image without a manifest needs manual inspection
        if (apply) {
            await compactOutputs(folder);
            await atomicJson(flag, record, true);
        }
        report.audits.push(folder);
    };
    if (s && apply) {
        const m = await json(manifest);
        if (typeof m.workspace !== 'string' || !path.isAbsolute(m.workspace) ||
            typeof task.workspace !== 'string' || !same(m.workspace, task.workspace)) return;
        const { withWorkspaceTransaction } = await import('./snapshot-rollback.js');
        await withWorkspaceTransaction(m.workspace, sweep, root);
    } else await sweep();
}
export async function cleanStorage({ auditDir = auditRoot, apply = false, now = Date.now(),
    retentionDays = Number(process.env.COAGENT_RETENTION_DAYS || 30) } = {}) {
    if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new Error('保留期需要为正整数天');
    const root = directory(auditDir);
    const report = { apply, retention_days: retentionDays, stages: [], backups: [], missing_backups: [], audits: [], warnings: [] };
    await staleStages(report, apply, now);
    const runs = path.join(root, 'runs');
    await assertPlainPath(runs, true);
    for (const f of await entries(runs)) if (f.isDirectory() && uuid.test(f.name)) {
        try { await cleanRun(root, f.name, now - retentionDays * DAY, apply, report); }
        catch (err) { if (!missing(err)) report.warnings.push(f.name + '：' + err.message); }
    }
    return report;
}
// A process crash may postpone one day's automatic pass. Manual cleanup always bypasses
// this gate. Do not hold an in-memory mutex or poll the filesystem on each user request.
export async function cleanStorageIfDue(options = {}) {
    const dir = path.join(directory(options.auditDir ?? auditRoot), 'maintenance');
    await assertPlainPath(dir, true);
    await mkdir(dir, { recursive: true });
    const today = new Date(options.now ?? Date.now()).toISOString().slice(0, 10);
    const name = 'storage-' + today + '.json';
    try { await atomicJson(path.join(dir, name), { pid: process.pid, date: today }, true); }
    catch (e) { if (e.code === 'EEXIST') return null; throw e; }
    for (const f of await entries(dir)) if (f.isFile() && /^storage-\d{4}-\d{2}-\d{2}\.json$/.test(f.name) && f.name < name)
        await unlink(path.join(dir, f.name)).catch(e => { if (!missing(e)) throw e; });
    return cleanStorage({ ...options, apply: true });
}
// One sweep at startup and at most once a day in a long-running bridge. stdio stdout is MCP.
const schedules = new Map();
export function startStorageMaintenance(options = {}) {
    const root = directory(options.auditDir ?? auditRoot);
    if (schedules.has(root)) return schedules.get(root);
    let active = false;
    async function run() {
        if (active) return;
        active = true;
        try {
            const result = await cleanStorageIfDue(options);
            if (result?.warnings.length) console.error('Coagent 缓存清理：' + result.warnings.slice(0, 3).join('；'));
        } catch (err) { console.error('Coagent 缓存清理：' + err.message); }
        finally { active = false; }
    }
    const first = setTimeout(run, 1500); first.unref();
    const daily = setInterval(run, DAY); daily.unref();
    const stop = () => { clearTimeout(first); clearInterval(daily); schedules.delete(root); };
    schedules.set(root, stop);
    return stop;
}
