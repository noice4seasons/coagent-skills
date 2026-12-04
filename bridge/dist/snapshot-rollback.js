import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadStream } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, truncate, unlink } from 'node:fs/promises';
import path from 'node:path';
import { assertPlainPath, checkRelative, inTree, protectedPart, scopeMatcher } from './edit-grants.js';
import { RunError } from './codex-runner.js';
import { atomicJson, auditRoot } from './audit-log.js';

import { withMoveWorker } from './move-no-replace.js';
import { copyAndHash, mapFiles } from './file-io.js';
export { mapFiles };

export const sha256Buffer = buf => createHash('sha256').update(buf).digest('hex');
export async function sha256File(file, { maxBytes = Infinity, signal, onRead } = {}) {
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const block of createReadStream(file, { signal, highWaterMark: 256 * 1024 })) {
        if ((bytes += block.length) > maxBytes) throw new RunError('scope_violation', '超过 max_file_bytes：' + file);
        hash.update(block);
    }
    onRead?.(bytes);
    return hash.digest('hex');
}
const gitExec = promisify(execFile);
export async function captureGitMeta(workspace) {
    const git = (...args) => gitExec('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
        { cwd: workspace, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30000 });
    try {
        if ((await git('rev-parse', '--is-inside-work-tree')).stdout.trim() !== 'true')
            return { is_git: false, head: null, porcelain: '' };
    } catch (e) {
        if (e.code === 'ENOENT' || /not a git repository/i.test(e.stderr ?? ''))
            return { is_git: false, head: null, porcelain: '' };
        throw e;
    }
    const head = await git('rev-parse', '--verify', '--quiet', 'HEAD').then(r => r.stdout.trim())
        .catch(e => { if (e.code === 1) return null; throw e; });
    const untracked = process.env.COAGENT_FULL_GIT_STATUS === '1' ? 'all' : 'normal';
    const { stdout } = await git('status', '--porcelain=v1', '-z', '--untracked-files=' + untracked, '--ignore-submodules=all');
    return { is_git: true, head, porcelain: stdout };
}
const violation = message => { throw new RunError('scope_violation', message); };
const conflict = file => { throw new RunError('concurrent_conflict', '文件与前像不符：' + file); };
async function inspect(file, onRead) {
    await assertPlainPath(file, true);
    try {
        const info = await lstat(file);
        if (!info.isFile()) violation('需要普通文件：' + file);
        return { hash: await sha256File(file, { onRead }), mode: info.mode & 0o777 };
    } catch (e) { if (e.code === 'ENOENT') return { hash: null }; throw e; }
}
async function requireHash(file, hash, onRead) {
    if ((await inspect(file, onRead)).hash !== hash) conflict(file);
}
// Unique markers prevent overlapping Bridge processes from both passing the
// final comparison. A process crash leaves no live owner blocking recovery.
export async function withWorkspaceTransaction(workspace, action, historyRoot = auditRoot) {
    const dir = path.join(historyRoot, 'transactions');
    const own = process.pid + '-' + randomUUID() + '.json';
    await assertPlainPath(dir, true);
    await mkdir(dir, { recursive: true });
    await atomicJson(path.join(dir, own), { workspace, pid: process.pid }, true);
    try {
        for (const name of await readdir(dir)) {
            if (name === own || !name.endsWith('.json')) continue;
            const file = path.join(dir, name);
            let record;
            try { record = JSON.parse(await readFile(file, 'utf8')); }
            catch (err) { if (err.code === 'ENOENT') continue; throw err; }
            if (!inTree(record.workspace, workspace) && !inTree(workspace, record.workspace)) continue;
            try { process.kill(record.pid, 0); }
            catch (err) {
                if (err.code === 'ESRCH') {
                    await unlink(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
                    continue;
                }
                if (err.code !== 'EPERM') throw err;
            }
            throw new RunError('concurrent_conflict', '另一个 Bridge 事务正在写回或恢复该目录');
        }
        return await action();
    } finally { await unlink(path.join(dir, own)); }
}
async function writeTarget(file, source, mode, expected, digest, signal, fromBackup = false, maxBytes = Infinity, freeze, rel, metrics) {
    await assertPlainPath(file, true);
    const temp = path.join(path.dirname(file), '.coagent-' + randomUUID() + '.tmp');
    let copied = false;
    try {
        if (freeze && await freeze.write(rel, digest, temp, mode)) copied = true;
        else {
            const { hash, bytes } = await copyAndHash(source, temp, { mode, signal, maxBytes });
            copied = true;
            if (metrics) metrics.postimage_reread_bytes += bytes;
            if (hash !== digest) {
                if (fromBackup) throw new Error('备份哈希不符：' + source);
                conflict(source);
            }
        }
        if (mode !== undefined) await chmod(temp, mode);
        if (expected === null) {
            await assertPlainPath(path.dirname(file));
            try { await link(temp, file); }
            catch (e) { if (e.code === 'EEXIST') conflict(file); throw e; }
        } else {
            await requireHash(file, expected, n => { if (metrics) metrics.publish_precondition_bytes += n; });
            await rename(temp, file);
        }
    } finally { if (copied) await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
}

function targetFor(m, entry, manifestPath) {
    const file = path.resolve(m.workspace, checkRelative(entry.relPath));
    if (!inTree(m.workspace, file) || [m.backupDir, manifestPath, manifestPath + '.progress.ndjson'].some(
        reserved => inTree(reserved, file) || inTree(file, reserved))) violation('目标与快照路径冲突：' + file);
    return file;
}
async function ensureParents(m, file) {
    const rel = path.relative(m.workspace, path.dirname(file));
    let parent = m.workspace;
    for (const part of rel.split(path.sep).filter(Boolean)) {
        parent = path.join(parent, part);
        await assertPlainPath(parent, true);
        try { await mkdir(parent); m.created_dirs.push(path.relative(m.workspace, parent)); }
        catch (err) { if (err.code !== 'EEXIST' || !(await lstat(parent)).isDirectory()) throw err; }
    }
}
export async function createSnapshotAndApply({ workspace, changes, manifestPath, backupDir, runId, signal, writeScope = [], metrics = {}, maxFileBytes = Infinity, freeze }) {
    await assertPlainPath(workspace);
    workspace = await realpath(workspace);
    if (!(await lstat(workspace)).isDirectory() || workspace.split(path.sep).some(protectedPart))
        violation('workspace 需要为可编辑目录');
    manifestPath = path.resolve(manifestPath);
    backupDir = path.resolve(backupDir);
    for (const location of [manifestPath, backupDir]) {
        if (location.split(path.sep).some(p => p.toLowerCase() === '.git')) violation('快照不能写入 Git 元数据目录');
    }
    await assertPlainPath(manifestPath, true);
    await assertPlainPath(backupDir, true);
    metrics.postimage_reread_bytes ??= 0;
    metrics.publish_precondition_bytes ??= 0;
    if (!changes.length) {
        signal?.throwIfAborted();
        const empty = { version:1, kind:'no_changes', run_id:runId, workspace, backupDir,
            git:{ is_git:null, head:null, porcelain:'', inspected:false }, status:'applied', entries:[], created_dirs:[] };
        await mkdir(path.dirname(manifestPath), { recursive:true });
        await atomicJson(manifestPath, empty, true);
        Object.assign(metrics, { noop:true, backup_ms:0, backup_bytes:0, apply_ms:0 });
        return empty;
    }
    const m = { version: 1, run_id: runId, workspace, backupDir, git: await captureGitMeta(workspace),
        status: 'prepared', entries: [], created_dirs: [] };
    const seen = new Set();
    const sizes = new Map();
    m.entries = await mapFiles(changes, async (change, i) => {
        const { op, tempFile } = change;
        const relPath = checkRelative(change.relPath);
        if (!['create', 'modify', 'delete'].includes(op) || seen.has(relPath.toLowerCase()))
            violation('无效或重复的变更：' + relPath);
        seen.add(relPath.toLowerCase());
        const file = targetFor(m, { relPath }, manifestPath);
        await assertPlainPath(file, true);
        const info = await lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
        if (info && (!info.isFile() || info.size > maxFileBytes)) violation('需要普通文件：' + file);
        if ((op === 'create') !== (info === null)) conflict(file);
        if (op === 'create' && change.expectedBeforeSha256 != null) conflict(file);
        sizes.set(relPath, info?.size ?? 0);
        let intendedSha256 = null;
        if (op !== 'delete') {
            await assertPlainPath(tempFile);
            const info = await lstat(tempFile);
            if (!info.isFile() || info.nlink !== 1 || info.size > maxFileBytes) violation('副本需要是大小符合限制的独立普通文件：' + relPath);
            intendedSha256 = change.expectedAfterSha256 === undefined ? await sha256File(tempFile) : change.expectedAfterSha256;
        }
        return { relPath, op, beforeSha256: change.expectedBeforeSha256 ?? null, intendedSha256, mode: info ? info.mode & 0o777 : undefined, applied: false,
            backup: !info ? null : String(i) + '.bin' };
    }, signal);
    const canPrune = scopeMatcher(writeScope);
    return withWorkspaceTransaction(workspace, () => prepareAndApply(m, changes, manifestPath, signal, canPrune, sizes, metrics, maxFileBytes, freeze));
}
async function removeEmptyDir(dir) {
    try { await assertPlainPath(dir); await rmdir(dir); }
    catch (err) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR', 'scope_violation'].includes(err.code)) throw err; }
}
async function pruneDeletedParents(m, canPrune) {
    const dirs = new Set();
    for (const entry of m.entries) {
        if (entry.op !== 'delete') continue;
        let rel = path.posix.dirname(entry.relPath);
        while (rel !== '.' && !dirs.has(rel) && canPrune(rel)) {
            dirs.add(rel);
            rel = path.posix.dirname(rel);
        }
    }
    for (const rel of [...dirs].sort((a, b) => b.split('/').length - a.split('/').length)) {
        await removeEmptyDir(path.join(m.workspace, rel));
    }
}
const appendProgress = (log, record) => log.appendFile(JSON.stringify(record) + '\n');

async function prepareAndApply(m, changes, manifestPath, signal, canPrune, sizes, metrics, maxFileBytes, freeze) {
    const { backupDir } = m;
    const started = performance.now();
    const made = await mkdir(backupDir, { recursive: true }), owned = [];
    const progressPath = manifestPath + '.progress.ndjson';
    let log;
    metrics.backup_bytes = 0;
    try {
        await mapFiles(m.entries, async (entry, i) => {
            if (entry.backup === null) return;
            const file = targetFor(m, entry, manifestPath), target = path.join(backupDir, entry.backup);
            await assertPlainPath(file);
            const { hash, bytes } = await copyAndHash(file, target, { signal, maxBytes: maxFileBytes });
            owned.push(target);
            if (Object.hasOwn(changes[i], 'expectedBeforeSha256') && changes[i].expectedBeforeSha256 !== hash) conflict(file);
            entry.beforeSha256 = hash;
            metrics.backup_bytes += bytes;
        }, signal, e => sizes.get(e.relPath));
        await mkdir(path.dirname(manifestPath), { recursive: true });
        log = await open(progressPath, 'ax', 0o600);
        await atomicJson(manifestPath, m, true);
    } catch (err) {
        if (log) { await log.close(); await unlink(progressPath); }
        for (const file of owned) await unlink(file);
        if (made) await rmdir(backupDir).catch(e => { if (!['ENOENT','ENOTEMPTY','EEXIST'].includes(e.code)) throw e; });
        throw err;
    } finally { metrics.backup_ms = Math.round(performance.now() - started); }
    const applyStart = performance.now();
    try {
        for (const [i, entry] of m.entries.entries()) {
            signal?.throwIfAborted();
            const file = targetFor(m, entry, manifestPath);
            const firstDir = m.created_dirs.length;
            if (entry.op !== 'delete') {
                await assertPlainPath(changes[i].tempFile);
                await ensureParents(m, file);
            }
            entry.applying = true;
            await appendProgress(log, { phase: 'apply', i, s: 'applying',
                ...(m.created_dirs.length > firstDir && { dirs: m.created_dirs.slice(firstDir) }) });
            try {
                if (entry.op === 'delete') {
                    await requireHash(file, entry.beforeSha256, n => { metrics.publish_precondition_bytes += n; });
                    await unlink(file);
                } else await writeTarget(file, changes[i].tempFile, entry.mode, entry.beforeSha256, entry.intendedSha256, signal, false, maxFileBytes, freeze, entry.relPath, metrics);
            } catch (err) {
                // A rejected comparison or exclusive link did not publish our bytes.
                if (err.code === 'concurrent_conflict') await appendProgress(log, { phase: 'apply', i, s: 'skipped' });
                throw err;
            }
            entry.afterSha256 = entry.intendedSha256;
            entry.applied = true;
            entry.applying = false;
            await appendProgress(log, { phase: 'apply', i, s: 'applied' });
        }
        await pruneDeletedParents(m, canPrune);
        m.status = 'applied';
        await atomicJson(manifestPath, m);
    } catch (err) {
        await log.close();
        try { await restore(manifestPath); }
        catch (recovery) { throw new RunError('rollback_incomplete', err.message + '。恢复记录：' + manifestPath + '。' + recovery.message); }
        throw err;
    } finally { metrics.apply_ms = Math.round(performance.now() - applyStart); }
    await log.close();
    await unlink(progressPath);
    return m;
}
export async function rollbackFromManifest(manifestPath) {
    manifestPath = path.resolve(manifestPath);
    await assertPlainPath(manifestPath);
    const { workspace } = JSON.parse(await readFile(manifestPath, 'utf8'));
    await assertPlainPath(workspace);
    return withWorkspaceTransaction(await realpath(workspace), async () => {
        const m = JSON.parse(await readFile(manifestPath, 'utf8'));
        const expiry = path.join(path.dirname(manifestPath), 'rollback-expired.json');
        const expired = await lstat(expiry).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
        if (expired && m.status !== 'rolled_back') {
            if (m.status === 'expired' && expired.isFile() && expired.nlink === 1) {
                const receipt = JSON.parse(await readFile(expiry, 'utf8'));
                if (receipt.run_id === m.run_id && receipt.previous_status === 'rolled_back')
                    return { status: 'rolled_back', rolled_back: receipt.rolled_back_count ?? null, conflicts: [], entries: [] };
            }
            throw new RunError('rollback_expired', '该清单的回滚期限已过');
        }
        return restore(manifestPath);
    });
}
async function restore(manifestPath) {
    await assertPlainPath(manifestPath);
    const m = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (m.version !== 1 || !Array.isArray(m.entries)) throw new Error('无效回滚清单');
    if (m.workspace.split(path.sep).some(protectedPart)) violation('受保护的工作目录');
    const progressPath = manifestPath + '.progress.ndjson';
    if (['rolled_back', 'conflict_preserved'].includes(m.status)) {
        await unlink(progressPath).catch(err => { if (err.code !== 'ENOENT') throw err; });
        return rollbackSummary(m);
    }
    if (m.kind === 'no_changes' && m.entries.length === 0 && m.created_dirs.length === 0) {
        m.status = 'rolled_back';
        await atomicJson(manifestPath, m);
        return rollbackSummary(m);
    }
    await assertPlainPath(m.workspace);
    if (m.kind !== 'file_moves') await assertPlainPath(m.backupDir);
    await assertPlainPath(progressPath, true);
    const log = await open(progressPath, 'a+', 0o600);
    try {
        const info = await log.stat();
        if (!info.isFile() || info.nlink !== 1) violation('进度日志需要是独立普通文件');
        const bytes = await log.readFile();
        const end = bytes.lastIndexOf(10) + 1;
        for (const line of bytes.toString('utf8', 0, end).split('\n')) {
            if (line) replayProgress(m, JSON.parse(line));
        }
        if (end !== bytes.length) {
            let last;
            try { last = JSON.parse(bytes.toString('utf8', end)); }
            catch (err) { if (!(err instanceof SyntaxError)) throw err; }
            if (last !== undefined) {
                replayProgress(m, last);
                await log.appendFile('\n');
            } else {
                // Windows requires a non-append handle to truncate the torn tail.
                await truncate(progressPath, end);
            }
        }
        if (m.kind === 'file_moves') await withMoveWorker(rename => restoreMoves(m, manifestPath, log, rename));
        else await restoreEntries(m, manifestPath, log);
        m.status = m.entries.some(e => e.rollback_status === 'conflict_preserved') ? 'conflict_preserved' : 'rolled_back';
        await atomicJson(manifestPath, m);
    } finally { await log.close(); }
    await unlink(progressPath);
    return rollbackSummary(m);
}
function replayProgress(m, { phase, i, s, dirs = [], digest }) {
    const e = m.entries[i];
    if (!Number.isInteger(i) || !e) throw new Error('无效进度索引');
    if (phase === 'apply' && ['applying', 'applied', 'skipped'].includes(s)) {
        // An applied manifest already incorporates all apply records.
        if (m.status !== 'prepared') return;
        if (m.kind === 'file_moves' && s === 'applying') {
            if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('移动进度缺少有效摘要');
            e.beforeSha256 = e.intendedSha256 = digest;
        }
        e.applied = s === 'applied';
        e.applying = s === 'applying';
        if (e.applied) e.afterSha256 = e.intendedSha256;
        for (const dir of dirs) {
            if (!(m.kind === 'file_moves' ? e.to : e.relPath).startsWith(checkRelative(dir) + '/')) violation('进度日志目录与目标不符');
            m.created_dirs.push(dir);
        }
    } else if (phase === 'restore' && ['restoring', 'rolled_back', 'conflict_preserved'].includes(s)) {
        e.rollback_status = s;
        if (s !== 'restoring') e.applying = false;
    } else throw new Error('无效进度记录');
}
async function restoreEntries(m, manifestPath, log) {
    for (let index = m.entries.length - 1; index >= 0; index--) {
        const e = m.entries[index];
        if ((!e.applied && !e.applying) || ['rolled_back', 'conflict_preserved'].includes(e.rollback_status)) continue;
        const file = targetFor(m, e, manifestPath);
        let current;
        try { current = (await inspect(file)).hash; }
        catch (err) {
            if (err.code !== 'scope_violation' && err.code !== 'ENOTDIR') throw err;
            e.rollback_status = 'conflict_preserved';
            e.applying = false;
            await appendProgress(log, { phase: 'restore', i: index, s: e.rollback_status });
            continue;
        }
        if ((e.applying || e.rollback_status === 'restoring') && current === e.beforeSha256) {
            e.rollback_status = 'rolled_back';
        } else if (current !== (e.applying ? e.intendedSha256 : e.afterSha256)) {
            e.rollback_status = 'conflict_preserved';
        } else {
            e.rollback_status = 'restoring';
            await appendProgress(log, { phase: 'restore', i: index, s: e.rollback_status });
            try {
                if (e.beforeSha256 === null) {
                    await requireHash(file, current);
                    await unlink(file);
                } else {
                    if (e.backup !== String(index) + '.bin') throw new Error('备份名称无效');
                    const source = path.join(m.backupDir, e.backup);
                    await assertPlainPath(source);
                    if (e.op === 'delete') {
                        const parent = path.dirname(file);
                        await assertPlainPath(parent, true);
                        await mkdir(parent, { recursive: true });
                    }
                    await writeTarget(file, source, e.mode, current, e.beforeSha256, undefined, true);
                }
                e.rollback_status = 'rolled_back';
            } catch (err) {
                if (err.code !== 'concurrent_conflict') throw err;
                e.rollback_status = 'conflict_preserved';
            }
        }
        e.applying = false;
        await appendProgress(log, { phase: 'restore', i: index, s: e.rollback_status });
    }
    for (const rel of [...m.created_dirs].reverse()) {
        await removeEmptyDir(path.join(m.workspace, checkRelative(rel)));
    }
}
function rollbackSummary(m) {
    const conflicts = m.entries.filter(e => e.rollback_status === 'conflict_preserved').map(e => e.relPath);
    return { status: m.status, rolled_back: m.entries.filter(e => e.rollback_status === 'rolled_back').length, conflicts, entries: m.entries };
}
const fileId = info => info && info.isFile() && info.ino !== 0n ? info.dev + '/' + info.ino : null;
async function moveStat(file) {
    await assertPlainPath(file, true);
    return lstat(file, { bigint: true }).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
}
async function closestParent(file) {
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
        const info = await moveStat(dir);
        if (info) {
            if (!info.isDirectory()) violation('目标父路径不是目录：' + dir);
            return info;
        }
        if (dir === path.dirname(dir)) violation('目标卷不可用：' + file);
    }
}
async function assertIdentity(file, id) {
    if (fileId(await moveStat(file)) !== id) conflict(file);
}

// Keep the original identity and digest, and let the OS atomically rename without replacement.
export async function applyFileMoves({ workspace, moves, manifestPath, backupDir, runId, signal,
    writeScope, maxFileBytes, metrics = {}, authorize }) {
    if (!Array.isArray(moves) || !moves.length || !Array.isArray(writeScope) || !writeScope.length ||
        !Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) violation('移动需要文件清单、写范围和单文件大小上限');
    await assertPlainPath(workspace);
    workspace = await realpath(workspace);
    if (!(await lstat(workspace)).isDirectory() || workspace.split(path.sep).some(protectedPart)) violation('无效工作目录');
    const match = scopeMatcher(writeScope), seen = new Set();
    const pairs = moves.map(({ from, to }) => {
        from = checkRelative(from); to = checkRelative(to);
        for (const rel of [from, to]) {
            const key = rel.toLowerCase();
            if (!match(rel) || seen.has(key)) violation('移动范围越界、重叠或重复：' + rel);
            seen.add(key);
        }
        return { from, to };
    });
    for (const key of seen) {
        for (let parent = path.posix.dirname(key); parent !== '.'; parent = path.posix.dirname(parent)) {
            if (seen.has(parent)) violation('文件与目录路径冲突：' + key);
        }
    }
    manifestPath = path.resolve(manifestPath);
    backupDir = path.resolve(backupDir);
    for (const loc of [manifestPath, backupDir]) {
        if (loc.split(path.sep).some(p => p.toLowerCase() === '.git')) violation('不能写入 Git 元数据');
        await assertPlainPath(loc, true);
    }
    const m = { version: 1, kind: 'file_moves', run_id: runId, workspace, backupDir,
        status: 'prepared', entries: [], created_dirs: [] };
    return withWorkspaceTransaction(workspace, async () => {
        if (authorize) await authorize();
        const start = performance.now();
        metrics.backup_bytes = 0;
        metrics.backup_ms = 0;
        const sizeOf = new Map();
        m.entries = await mapFiles(pairs, async ({ from, to }) => {
            const src = targetFor(m, { relPath: from }, manifestPath), dest = targetFor(m, { relPath: to }, manifestPath);
            const info = await moveStat(src);
            const id = fileId(info);
            if (!id || info.nlink !== 1n || info.size > BigInt(maxFileBytes)) violation('源文件不是范围内的独立普通文件：' + from);
            if (await moveStat(dest)) conflict(dest);
            if ((await closestParent(dest)).dev !== info.dev) throw new RunError('move_unsupported', '仅支持同卷移动：' + to);
            sizeOf.set(from, Number(info.size));
            return { op: 'move', relPath: from, to, file_id: id, applied: false };
        }, signal);
        metrics.input_files = metrics.changed_files = m.entries.length;
        metrics.input_bytes = metrics.changed_bytes = [...sizeOf.values()].reduce((a,b) => a+b, 0);
        metrics.prepare_ms = Math.round(performance.now() - start);
        return withMoveWorker(async renameExclusive => {
            const progress = manifestPath + '.progress.ndjson';
            await mkdir(path.dirname(manifestPath), { recursive: true });
            const log = await open(progress, 'ax', 0o600);
            try { await atomicJson(manifestPath, m, true); }
            catch (err) { await log.close(); await unlink(progress); throw err; }
            const applyStart = performance.now();
            try {
                for (const [i,e] of m.entries.entries()) {
                    signal?.throwIfAborted();
                    const src = targetFor(m, e, manifestPath), dest = targetFor(m, { relPath: e.to }, manifestPath);
                    const srcInfo = await moveStat(src);
                    if (fileId(srcInfo) !== e.file_id || srcInfo.nlink !== 1n) conflict(src);
                    // Hash once immediately before the move. Recovery checks this digest again before undoing it.
                    const digest = await sha256File(src, { maxBytes: maxFileBytes, signal });
                    const now = await moveStat(src);
                    if (fileId(now) !== e.file_id || now.nlink !== 1n || now.size !== srcInfo.size ||
                        now.mtimeNs !== srcInfo.mtimeNs || now.ctimeNs !== srcInfo.ctimeNs) conflict(src);
                    e.beforeSha256 = e.intendedSha256 = digest;
                    const n = m.created_dirs.length;
                    await ensureParents(m, dest);
                    await appendProgress(log, { phase:'apply', i, s:'applying', digest, dirs: m.created_dirs.slice(n) });
                    await assertPlainPath(dest, true);
                    await assertIdentity(src, e.file_id);
                    try { await renameExclusive(src, dest); }
                    catch (err) {
                        if (err.syscallRejected) await appendProgress(log, { phase:'apply', i, s:'skipped' });
                        throw err;
                    }
                    const published = await moveStat(dest);
                    if (fileId(published) !== e.file_id || published.size !== now.size || published.mtimeNs !== now.mtimeNs) conflict(dest);
                    e.applied = true; e.applying = false; e.afterSha256 = e.beforeSha256;
                    await appendProgress(log, { phase:'apply', i, s:'applied' });
                }
                m.status = 'applied';
                await atomicJson(manifestPath, m);
            } catch (err) {
                await log.close();
                let recovered;
                try { recovered = await restore(manifestPath); }
                catch (recovery) { throw new RunError('rollback_incomplete', err.message + '。恢复记录：' + manifestPath + '。' + recovery.message); }
                if (recovered.conflicts.length) throw new RunError('rollback_incomplete', err.message + '。已保留冲突：' + manifestPath);
                throw err;
            } finally { metrics.apply_ms = Math.round(performance.now() - applyStart); }
            await log.close();
            await unlink(progress);
            metrics.move_files = m.entries.length;
            return m;
        });
    });
}

async function restoreMoves(m, manifestPath, log, renameExclusive) {
    for (let i = m.entries.length - 1; i >= 0; i--) {
        const e = m.entries[i];
        if ((!e.applied && !e.applying) || ['rolled_back','conflict_preserved'].includes(e.rollback_status)) continue;
        const src = targetFor(m, e, manifestPath), dest = targetFor(m, { relPath: e.to }, manifestPath);
        await appendProgress(log, { phase:'restore', i, s:'restoring' });
        try {
            const a = await moveStat(src), b = await moveStat(dest);
            if (a && fileId(a) !== e.file_id) conflict(src);
            if (b && fileId(b) !== e.file_id) conflict(dest);
            if ((!a && !b) || (a && b)) conflict(dest);
            const existing = b ? dest : src;
            if (await sha256File(existing) !== e.beforeSha256) conflict(existing);
            if (b) {
                await assertPlainPath(path.dirname(src), true);
                await mkdir(path.dirname(src), { recursive: true });
                await assertIdentity(dest, e.file_id);
                await renameExclusive(dest, src);
                await assertIdentity(src, e.file_id);
            }
            e.rollback_status = 'rolled_back';
        } catch (err) {
            if (!['concurrent_conflict','scope_violation','ENOENT','ENOTDIR'].includes(err.code)) throw err;
            e.rollback_status = 'conflict_preserved';
        }
        e.applying = false;
        await appendProgress(log, { phase:'restore', i, s:e.rollback_status });
    }
    for (const rel of [...m.created_dirs].reverse()) await removeEmptyDir(path.join(m.workspace, checkRelative(rel)));
}
