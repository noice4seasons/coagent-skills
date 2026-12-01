import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadStream } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { assertPlainPath, checkRelative, inTree, protectedPart } from './edit-grants.js';
import { RunError } from './codex-runner.js';
import { atomicJson, auditRoot } from './audit-log.js';

export const sha256Buffer = buf => createHash('sha256').update(buf).digest('hex');
export async function sha256File(file) {
    const hash = createHash('sha256');
    for await (const block of createReadStream(file)) hash.update(block);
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
    const { stdout } = await git('status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all');
    return { is_git: true, head, porcelain: stdout };
}
const violation = message => { throw new RunError('scope_violation', message); };
const conflict = file => { throw new RunError('concurrent_conflict', '文件与前像不符：' + file); };
async function inspect(file) {
    await assertPlainPath(file, true);
    try {
        const info = await lstat(file);
        if (!info.isFile()) violation('需要普通文件：' + file);
        return { hash: await sha256File(file), mode: info.mode & 0o777 };
    } catch (e) { if (e.code === 'ENOENT') return { hash: null }; throw e; }
}
async function requireHash(file, hash) {
    if ((await inspect(file)).hash !== hash) conflict(file);
}
// Unique markers prevent overlapping Bridge processes from both passing the
// final comparison. A process crash leaves no live owner blocking recovery.
async function withWorkspaceTransaction(workspace, action) {
    const dir = path.join(auditRoot, 'transactions');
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
async function writeSynced(file, bytes, mode) {
    const handle = await open(file, 'wx', mode ?? 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
}
async function writeTarget(file, bytes, mode, expected, restoring = false) {
    await assertPlainPath(file, true);
    const temp = path.join(path.dirname(file), '.coagent-' + randomUUID() + '.tmp');
    try {
        await writeSynced(temp, bytes, mode);
        if (mode !== undefined) await chmod(temp, mode);
        await requireHash(file, expected);
        if (restoring && expected === null) {
            // During recovery, publish a deleted file with no-replace semantics.
            try { await link(temp, file); }
            catch (e) { if (e.code === 'EEXIST') conflict(file); throw e; }
        } else {
            await rename(temp, file);
        }
    } finally { await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
}

function targetFor(m, entry, manifestPath) {
    const file = path.resolve(m.workspace, checkRelative(entry.relPath));
    if (!inTree(m.workspace, file) || inTree(m.backupDir, file) || inTree(file, m.backupDir) ||
        inTree(file, manifestPath) || inTree(manifestPath, file)) violation('目标与快照路径冲突：' + file);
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
export async function createSnapshotAndApply({ workspace, changes, manifestPath, backupDir, runId, signal }) {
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
    const m = { version: 1, run_id: runId, workspace, backupDir, git: await captureGitMeta(workspace),
        status: 'prepared', entries: [], created_dirs: [] };
    const seen = new Set();
    // Finish every precondition before allocating backups or writing a manifest.
    for (const change of changes) {
        const { op, tempFile } = change;
        const relPath = checkRelative(change.relPath);
        if (!['create', 'modify', 'delete'].includes(op) || seen.has(relPath.toLowerCase()))
            violation('无效或重复的变更：' + relPath);
        seen.add(relPath.toLowerCase());
        const file = targetFor(m, { relPath }, manifestPath);
        const { hash, mode } = await inspect(file);
        if (Object.hasOwn(change, 'expectedBeforeSha256') && change.expectedBeforeSha256 !== hash) conflict(file);
        if ((op === 'create') !== (hash === null)) conflict(file);
        let intendedSha256 = null;
        if (op !== 'delete') {
            await assertPlainPath(tempFile);
            const info = await lstat(tempFile);
            if (!info.isFile() || info.nlink !== 1) violation('副本需要是独立普通文件：' + relPath);
            intendedSha256 = await sha256File(tempFile);
            if (change.expectedAfterSha256 !== undefined && intendedSha256 !== change.expectedAfterSha256) conflict(tempFile);
        }
        m.entries.push({ relPath, op, beforeSha256: hash, intendedSha256, mode, applied: false,
            backup: hash === null ? null : String(m.entries.length) + '.bin' });
    }
    signal?.throwIfAborted();
    return withWorkspaceTransaction(workspace, () => prepareAndApply(m, changes, manifestPath, signal));
}
async function prepareAndApply(m, changes, manifestPath, signal) {
    const { backupDir } = m;
    for (const entry of m.entries) await requireHash(targetFor(m, entry, manifestPath), entry.beforeSha256);
    await mkdir(backupDir, { recursive: true });
    for (const entry of m.entries) {
        if (entry.backup === null) continue;
        const file = targetFor(m, entry, manifestPath);
        await assertPlainPath(file);
        const bytes = await readFile(file);
        if (sha256Buffer(bytes) !== entry.beforeSha256) conflict(file);
        await writeSynced(path.join(backupDir, entry.backup), bytes);
    }
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await atomicJson(manifestPath, m, true);
    try {
        for (const entry of m.entries) await requireHash(targetFor(m, entry, manifestPath), entry.beforeSha256);
        for (const [i, entry] of m.entries.entries()) {
            signal?.throwIfAborted();
            const file = targetFor(m, entry, manifestPath);
            await requireHash(file, entry.beforeSha256);
            let bytes;
            if (entry.op !== 'delete') {
                await assertPlainPath(changes[i].tempFile);
                bytes = await readFile(changes[i].tempFile);
                if (sha256Buffer(bytes) !== entry.intendedSha256) conflict(changes[i].tempFile);
                await ensureParents(m, file);
            }
            entry.applying = true;
            await atomicJson(manifestPath, m);
            if (entry.op === 'delete') {
                await requireHash(file, entry.beforeSha256);
                await unlink(file);
            } else await writeTarget(file, bytes, entry.mode, entry.beforeSha256);
            entry.afterSha256 = entry.intendedSha256;
            entry.applied = true;
            entry.applying = false;
            await requireHash(file, entry.afterSha256);
            await atomicJson(manifestPath, m);
        }
        m.status = 'applied';
        await atomicJson(manifestPath, m);
        return m;
    } catch (err) {
        try { await restore(manifestPath); }
        catch (recovery) { throw new RunError('rollback_incomplete', err.message + '。恢复记录：' + manifestPath + '。' + recovery.message); }
        throw err;
    }
}
export async function rollbackFromManifest(manifestPath) {
    manifestPath = path.resolve(manifestPath);
    await assertPlainPath(manifestPath);
    const { workspace } = JSON.parse(await readFile(manifestPath, 'utf8'));
    await assertPlainPath(workspace);
    return withWorkspaceTransaction(await realpath(workspace), () => restore(manifestPath));
}
async function restore(manifestPath) {
    await assertPlainPath(manifestPath);
    const m = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (m.version !== 1 || !Array.isArray(m.entries)) throw new Error('无效回滚清单');
    if (m.workspace.split(path.sep).some(protectedPart)) violation('受保护的工作目录');
    if (['rolled_back', 'conflict_preserved'].includes(m.status)) return rollbackSummary(m);
    await assertPlainPath(m.workspace);
    await assertPlainPath(m.backupDir);
    for (const [index, e] of [...m.entries.entries()].reverse()) {
        if ((!e.applied && !e.applying) || ['rolled_back', 'conflict_preserved'].includes(e.rollback_status)) continue;
        const file = targetFor(m, e, manifestPath);
        let current;
        try { current = (await inspect(file)).hash; }
        catch (err) {
            if (err.code !== 'scope_violation' && err.code !== 'ENOTDIR') throw err;
            e.rollback_status = 'conflict_preserved';
            await atomicJson(manifestPath, m);
            continue;
        }
        if ((e.applying || e.rollback_status === 'restoring') && current === e.beforeSha256) {
            e.rollback_status = 'rolled_back';
        } else if (current !== (e.applying ? e.intendedSha256 : e.afterSha256)) {
            e.rollback_status = 'conflict_preserved';
        } else {
            e.rollback_status = 'restoring';
            await atomicJson(manifestPath, m);
            try {
                if (e.beforeSha256 === null) {
                    await requireHash(file, current);
                    await unlink(file);
                } else {
                    if (e.backup !== String(index) + '.bin') throw new Error('备份名称无效');
                    const source = path.join(m.backupDir, e.backup);
                    await assertPlainPath(source);
                    const bytes = await readFile(source);
                    if (sha256Buffer(bytes) !== e.beforeSha256) throw new Error('备份哈希不符：' + e.relPath);
                    await writeTarget(file, bytes, e.mode, current, true);
                }
                e.rollback_status = 'rolled_back';
            } catch (err) {
                if (err.code !== 'concurrent_conflict') throw err;
                e.rollback_status = 'conflict_preserved';
            }
        }
        e.applying = false;
        await atomicJson(manifestPath, m);
    }
    for (const rel of [...m.created_dirs].reverse()) {
        const dir = path.join(m.workspace, checkRelative(rel));
        try { await assertPlainPath(dir); await rmdir(dir); }
        catch (err) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR', 'scope_violation'].includes(err.code)) throw err; }
    }
    m.status = m.entries.some(e => e.rollback_status === 'conflict_preserved') ? 'conflict_preserved' : 'rolled_back';
    await atomicJson(manifestPath, m);
    return rollbackSummary(m);
}
function rollbackSummary(m) {
    const conflicts = m.entries.filter(e => e.rollback_status === 'conflict_preserved').map(e => e.relPath);
    return { status: m.status, rolled_back: m.entries.filter(e => e.rollback_status === 'rolled_back').length, conflicts, entries: m.entries };
}
