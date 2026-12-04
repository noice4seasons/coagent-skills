import { link, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { RunError } from './codex-runner.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export const auditRoot = process.env.COAGENT_AUDIT_ROOT ? path.resolve(process.env.COAGENT_AUDIT_ROOT) :
    fileURLToPath(new URL('../../../history/', import.meta.url));
export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const saveJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
export async function newRun() {
    const run_id = randomUUID();
    const folder = path.join(auditRoot, 'runs', run_id);
    await mkdir(folder, { recursive: true });
    return { run_id, folder, response_path: path.join(folder, 'response.json'), metrics: {}, started: performance.now() };
}
export async function timed(run, key, fn) {
    const start = performance.now();
    try { return await fn(); }
    finally { run.metrics[key] = Math.round(performance.now() - start); }
}
export async function finishRun(run) {
    run.metrics.total_ms = Math.round(performance.now() - run.started);
    // A diagnostics failure must not turn a successful publication into a retry.
    await saveJson(path.join(run.folder, 'metrics.json'), run.metrics).catch(e => console.error('Coagent metrics:', e.message));
}
export async function rememberThread(id, workspace, run_id) {
    if (!uuid.test(id))
        throw new Error('Codex 返回无效 thread_id');
    const dir = path.join(auditRoot, 'threads');
    await mkdir(dir, { recursive: true });
    await saveJson(path.join(dir, id + '.json'), { workspace, run_id });
}
export async function runSecondReview(id, workspace, run_id, execute) {
    if (!uuid.test(id))
        throw new Error('复审需要明确的 thread_id');
    const base = path.join(auditRoot, 'threads', id);
    const previous = await readFile(base + '.json', 'utf8').catch(() => {
        throw new Error('找不到本 Bridge 发起的首轮方案审查');
    });
    if (path.relative(JSON.parse(previous).workspace, workspace))
        throw new Error('工作目录与首轮审查不符');
    try {
        await saveJson(base + '.round2.json', { run_id });
    }
    catch (err) {
        if (err.code === 'EEXIST')
            throw new Error('已发起第二轮复审，请交由用户决定');
        throw err;
    }
    // Only the exclusive creator reaches this block. Successful and ambiguous turns keep their slot.
    try {
        return await execute();
    }
    catch (err) {
        if (err instanceof RunError && err.unfinished && ['network_error', 'rate_limited', 'cancelled', 'timeout'].includes(err.code))
            await unlink(base + '.round2.json');
        throw err;
    }
}


// Readers see a complete document, including during competing claims or a restart.
export async function atomicJson(file, data, exclusive = false) {
    const temp = file + '.' + randomUUID() + '.tmp';
    const handle = await open(temp, 'wx', 0o600);
    try {
        try { await handle.writeFile(JSON.stringify(data, null, 2) + '\n'); await handle.sync(); }
        finally { await handle.close(); }
        if (exclusive) await link(temp, file);
        else await rename(temp, file);
    } finally { await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
}

function editThreadBase(id) {
    if (!uuid.test(id)) throw new RunError('thread_invalid', '无效的编辑 thread_id');
    return path.join(auditRoot, 'edit-threads', id.toLowerCase());
}
export async function rememberEditThread(id, { workspace, scope_hash, run_id }) {
    const base = editThreadBase(id);
    await mkdir(path.dirname(base), { recursive: true });
    await atomicJson(base + '.json', { workspace, scope_hash, run_id }, true);
}
export async function runEditContinuation(id, { workspace, scope_hash, run_id }, execute) {
    const base = editThreadBase(id);
    const previous = await readFile(base + '.json', 'utf8').then(JSON.parse).catch(e => {
        if (e.code === 'ENOENT') throw new RunError('thread_invalid', '找不到首轮编辑记录');
        throw e;
    });
    if (path.relative(previous.workspace, workspace) || previous.scope_hash !== scope_hash)
        throw new RunError('thread_scope_mismatch', '编辑续轮需要相同的工作目录与授权范围');
    const busy = base + '.lock';
    const handle = await open(busy, 'wx').catch(e => {
        if (e.code === 'EEXIST') throw new RunError('thread_busy', '编辑线程有未结束的调用');
        throw e;
    });
    try {
        for (let round = 1; round <= 2; round++) {
            try { await atomicJson(base + '.continuation-' + round + '.json', { run_id }, true); }
            catch (err) { if (err.code === 'EEXIST') continue; throw err; }
            return await execute();
        }
        throw new RunError('thread_limit', '编辑线程已用完两轮自动续办');
    } finally { await handle.close(); await unlink(busy); }
}

function idempotencyFile(key) {
    if (typeof key !== 'string' || !key.trim()) throw new RunError('invalid_key', '幂等键不能为空');
    return path.join(auditRoot, 'idempotency', createHash('sha256').update(key).digest('hex') + '.json');
}
export async function readIdempotency(key) {
    try { return JSON.parse(await readFile(idempotencyFile(key), 'utf8')); }
    catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}
export async function claimIdempotency(key, run_id, request_fingerprint) {
    const file = idempotencyFile(key);
    await mkdir(path.dirname(file), { recursive: true });
    const record = { status: 'in_progress', run_id, request_fingerprint, audit_dir: path.join(auditRoot, 'runs', run_id),
        rollback_manifest_path: path.join(auditRoot, 'runs', run_id, 'rollback-manifest.json') };
    try { await atomicJson(file, record, true); return { claimed: true, ...record }; }
    catch (err) {
        if (err.code !== 'EEXIST') throw err;
        return { claimed: false, ...await readIdempotency(key) };
    }
}
export async function completeIdempotency(key, record) {
    const file = idempotencyFile(key);
    const current = await readIdempotency(key);
    if (!current || current.run_id !== record.run_id) throw new RunError('idempotency_conflict', '幂等键已由其他运行占用');
    if (current.status !== 'in_progress') return current;
    const result = { ...current, ...record };
    await atomicJson(file, result);
    return result;
}
