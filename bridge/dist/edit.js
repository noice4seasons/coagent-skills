import { lstat, mkdir, readFile, readdir, rmdir } from 'node:fs/promises';
import { beginStage, finishStage, backupDirFor } from './storage.js';
import { preflightChecks } from './check-preflight.js';
import { copyAndHash, postimageStore } from './file-io.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { argsFor, execute, RunError } from './codex-runner.js';
import { auditRoot, claimIdempotency, completeIdempotency, finishRun, newRun, timed, readIdempotency, rememberEditThread,
    runEditContinuation, saveJson, uuid } from './audit-log.js';
import { assertPlainPath, authorizeEditRequest, checkRelative, grantsPath, inTree, protectedPart, scopeMatcher } from './edit-grants.js';
import { createSnapshotAndApply, mapFiles, sha256Buffer, sha256File } from './snapshot-rollback.js';
import { capList, checkReportInstruction, evaluateChecks, modelSchema } from './build.js';
import { nativeCheckList, prepareChecks, verifyChecks } from './native-checks.js';
import { collectScopeFiles, scopeKey, stageSelection } from './edit-scope.js';
export { collectScopeFiles } from './edit-scope.js';

const schema = fileURLToPath(new URL('./schemas/edit.schema.json', import.meta.url));
const skip = name => protectedPart(name) || /^(?:node_modules|target)$/i.test(name);
const violation = message => { throw new RunError('scope_violation', message); };
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// The model can create files anywhere in its copy. Always inspect the complete stage.
async function scan(root, { maxFileBytes, sizes, signal }) {
    await assertPlainPath(root);
    const files = [];
    async function walk(prefix) {
        signal?.throwIfAborted();
        const parent = path.join(root, prefix);
        await assertPlainPath(parent);
        for (const name of await readdir(parent)) {
            const rel = prefix ? prefix + '/' + name : name;
            if (skip(name)) violation('副本中出现受保护目录或文件：' + rel);
            const full = path.join(root, rel);
            checkRelative(rel);
            const info = await lstat(full);
            if (info.isSymbolicLink()) violation('范围内出现符号链接或 Junction：' + rel);
            if (info.isDirectory()) {
                await walk(rel);
            } else {
                if (!info.isFile() || info.nlink !== 1) violation('需要独立普通文件：' + rel);
                if (info.size > maxFileBytes) violation('超过 max_file_bytes：' + rel);
                sizes?.set(rel, info.size);
                files.push(rel);
            }
        }
    }
    await walk('');
    return files.sort(cmp);
}

function editExclusions(workspace, grantsFile) {
    if (inTree(workspace, auditRoot) || inTree(auditRoot, workspace)) violation('审计区与编辑工作区需要独立');
    const grantFile = path.resolve(grantsFile ?? grantsPath());
    const paths = [auditRoot, grantFile, grantFile + '.lock', process.env.COAGENT_CACHE_ROOT,
        process.env.COAGENT_STAGE_ROOT, process.env.COAGENT_BACKUP_ROOT].filter(Boolean).map(p => path.resolve(p));
    if (paths.some(p => inTree(p, workspace))) violation('工作目录与 Bridge 状态路径冲突');
    return paths;
}
async function enumerate(input, grant, excluded, signal) {
    const { patterns, required, mode } = stageSelection(input, grant);
    const sizes = new Map(), stats = {};
    const files = await collectScopeFiles(grant.workspace, patterns, { maxFileBytes: grant.max_file_bytes,
        excluded, required, sizes, stats, signal });
    return { files, sizes, mode, stats };
}
export async function previewEditScope(input, signal = new AbortController().signal, deps = {}) {
    const grant = await authorizeEditRequest(input, { grantsFile: deps.grantsFile });
    const excluded = editExclusions(grant.workspace, deps.grantsFile);
    const { files, sizes, mode, stats } = await enumerate(input, grant, excluded, signal);
    let total_bytes = 0, largest_file_bytes = 0;
    for (const bytes of sizes.values()) { total_bytes += bytes; largest_file_bytes = Math.max(largest_file_bytes,bytes); }
    return { mode, file_count: files.length, total_bytes, largest_file_bytes, directories_listed: stats.directories_listed,
        sample_files: files.slice(0,10), truncated: files.length > 10 };
}
export async function computeStageDiff(stage, stageBeforeHashes, { maxFileBytes = Infinity, signal, beforeSizes, freeze, verifiedOutputs, metrics = {} } = {}) {
    const before = stageBeforeHashes instanceof Map ? stageBeforeHashes : new Map(Object.entries(stageBeforeHashes));
    const sizes = new Map();
    const files = await scan(stage, { strict: true, maxFileBytes, sizes, signal });
    metrics.diff_files = files.length; metrics.diff_bytes = 0;
    metrics.verified_diff_files = 0; metrics.verified_diff_bytes = 0;
    const after = new Map(await mapFiles(files, async rel => {
        const full = path.join(stage, rel);
        await assertPlainPath(full);
        const size = sizes.get(rel);
        const knownChange = !before.has(rel) || (beforeSizes?.has(rel) && beforeSizes.get(rel) !== size);
        const fixed = await freeze?.capture(rel, full, size, before.get(rel), knownChange);
        if (fixed !== undefined) { metrics.diff_bytes += size; return [rel, fixed]; }
        // Only reuse an exact spelling. A case-sensitive directory can contain distinct aliases.
        const verified = verifiedOutputs?.get(rel);
        if (verified !== undefined) {
            metrics.verified_diff_files++; metrics.verified_diff_bytes += size;
            return [rel, verified];
        }
        return [rel, await sha256File(full, { maxBytes: maxFileBytes, signal, onRead:n => { metrics.diff_bytes += n; } })];
    }, signal, rel => sizes.get(rel)));
    const changes = [], created = [], modified = [], deleted = [];
    for (const relPath of [...new Set([...before.keys(), ...after.keys()])].sort(cmp)) {
        const old = before.get(relPath) ?? null, now = after.get(relPath) ?? null;
        if (old === now) continue;
        const op = old === null ? 'create' : now === null ? 'delete' : 'modify';
        ({ create: created, modify: modified, delete: deleted })[op].push(relPath);
        changes.push({ relPath, op, expectedBeforeSha256: old, expectedAfterSha256: now,
            ...(now !== null && { tempFile: path.join(stage, relPath) }) });
    }
    return { created, modified, deleted, changes, sizes };
}
function validateDiff(changes, grant, excluded) {
    const match = scopeMatcher(grant.write_scope);
    const allowed = new Set(grant.allowed_operations);
    const moved = new Set();
    if (allowed.has('move')) {
        // A deleted source may land at a new or previously occupied destination.
        const sources = new Map();
        for (const c of changes.filter(c => c.op === 'delete')) {
            if (!sources.has(c.expectedBeforeSha256)) sources.set(c.expectedBeforeSha256, []);
            sources.get(c.expectedBeforeSha256).push(c);
        }
        for (const c of changes.filter(c => c.op !== 'delete')) {
            const source = sources.get(c.expectedAfterSha256)?.pop();
            if (source) { moved.add(source); moved.add(c); }
        }
    }
    for (const c of changes) {
        const target = path.join(grant.workspace, c.relPath);
        if (!match(c.relPath) || excluded.some(p => inTree(p, target) || inTree(target, p)) ||
            (!allowed.has(c.op) && !moved.has(c))) violation('未授权的 ' + c.op + '：' + c.relPath);
    }
}
export function evaluateEditReport(report, { requiredChecks = [], deferredLocalChecks = [] } = {}) {
    const fail = detail => { throw new RunError('edit_failed', detail); };
    const fields = ['status', 'summary', 'commands_run', 'checks', 'intended_changes', 'deferred_checks_report', 'failed_required_checks', 'passed_required_checks'];
    const strings = a => Array.isArray(a) && a.every(v => typeof v === 'string');
    if (!report || Object.keys(report).some(k => !fields.includes(k)) || typeof report.summary !== 'string' ||
        !['commands_run', 'checks', 'intended_changes'].every(k => strings(report[k])) ||
        ('failed_required_checks' in report && !strings(report.failed_required_checks))) fail('编辑报告不符合 Schema');
    if ('deferred_checks_report' in report) {
        const keys = ['check', 'status', 'reason', 'local_verification', 'owner'];
        if (!Array.isArray(report.deferred_checks_report) || !report.deferred_checks_report.every(e => e &&
            Object.keys(e).every(k => keys.includes(k)) && keys.every(k => typeof e[k] === 'string' && e[k].length)))
            fail('延期证据不符合 Schema');
    }
    return evaluateChecks(report, deferredLocalChecks, 'edit_failed', requiredChecks);
}
export function capEditResult(result) {
    const { changed_files = [], commands_run = [], checks = [], ...summary } = result;
    summary.truncated = false;
    for (const [field, list] of Object.entries({ changed_files, commands_run, checks })) {
        const cap = capList(list);
        summary[field] = cap.items;
        summary['total_' + field] = cap.total;
        summary.truncated ||= cap.truncated;
    }
    return summary;
}
function scopeHash(grant) {
    const sorted = list => [...new Set(list)].sort(cmp);
    const scopes = list => sorted(list.map(p => p.replaceAll('\\', '/').toLowerCase()));
    return sha256Buffer(JSON.stringify({ ...grant, read_scope: scopes(grant.read_scope), write_scope: scopes(grant.write_scope),
        allowed_operations: sorted(grant.allowed_operations), allowed_check_commands: grant.allowed_check_commands && sorted(grant.allowed_check_commands) }));
}
function requestFingerprint(input, grant) {
    const checks = list => [...new Set(list ?? [])].sort(cmp);
    return sha256Buffer(JSON.stringify({
        scope: scopeHash(grant),
        request: input.request,
        model: input.user_named_model ?? null,
        effort: input.effort ?? 'medium',
        thread_id: input.thread_id ?? null,
        ...(input.stage_files !== undefined && { stage_files: checks(input.stage_files.map(p => scopeKey(checkRelative(p)))) }),
        ...(input.check_prerequisites?.length && { check_prerequisites: input.check_prerequisites }),
        ...(input.native_checks?.length && { native_checks: nativeCheckList.parse(input.native_checks) }),
        required_checks: checks(input.required_checks),
        deferred_local_checks: checks(input.deferred_local_checks)
    }));
}
async function replay(record, fingerprint) {
    let prior = record.request_fingerprint;
    if (!prior && uuid.test(record.run_id)) {
        // Older receipts have the original task and resolved grant in their audit directory.
        try {
            const task = JSON.parse(await readFile(path.join(auditRoot, 'runs', record.run_id, 'task.json'), 'utf8'));
            prior = requestFingerprint(task, task.grant);
        } catch {
            throw new RunError('idempotency_conflict', '旧回执的原任务无法核对，请先查看运行记录：' + record.run_id);
        }
    }
    if (prior !== fingerprint)
        throw new RunError('idempotency_conflict', '此幂等键已绑定其他任务或授权范围；新任务需要独立的键。');
    if (record.status === 'in_progress') return { ...record, message: '该键已有运行，请检查 rollback_manifest_path 与审计目录。' };
    if (record.status === 'failed') throw Object.assign(new RunError(record.code, record.message), {
        audit_dir: record.audit_dir, rollback_manifest_path: record.rollback_manifest_path
    });
    return record.result;
}
export async function editWorkspace(input, signal = new AbortController().signal, deps = {}) {
    const key = input.idempotency_key;
    const grant = await authorizeEditRequest(input, { grantsFile: deps.grantsFile });
    if (input.effort === 'xhigh' && input.xhigh_approved !== true) throw new RunError('approval_required', 'xhigh 需要用户明确同意');
    const fingerprint = key === undefined ? undefined : requestFingerprint(input, grant);
    if (key !== undefined) {
        const existing = await readIdempotency(key);
        if (existing) return replay(existing, fingerprint);
    }
    const { workspace } = grant;
    const excluded = editExclusions(workspace, deps.grantsFile);
    await assertPlainPath(auditRoot, true);
    signal.throwIfAborted();
    const run = await newRun();
    const rollback_manifest_path = path.join(run.folder, 'rollback-manifest.json');
    if (key !== undefined) {
        const claim = await claimIdempotency(key, run.run_id, fingerprint);
        if (!claim.claimed) {
            await rmdir(run.folder);
            return replay(claim, fingerprint);
        }
    }
    const metrics = run.metrics;
    const started = performance.now();
    let lease, applied = false;
    try {
        await saveJson(path.join(run.folder, 'task.json'), { ...input, grant, tool: 'gpt_edit_workspace' });
        lease = await beginStage('edit', [workspace, auditRoot]);
        const stage = path.join(lease.path, 'stage');
        await mkdir(stage);
        const { files, sizes, stats } = await enumerate(input, grant, excluded, signal);
        metrics.directories_listed = stats.directories_listed;
        metrics.input_files = files.length;
        metrics.input_bytes = 0;
        const before = new Map(await mapFiles(files, async rel => {
            const source = path.join(workspace, rel), dest = path.join(stage, rel);
            await assertPlainPath(source);
            await mkdir(path.dirname(dest), { recursive: true });
            const copied = await copyAndHash(source, dest, { maxBytes: grant.max_file_bytes, signal });
            metrics.input_bytes += copied.bytes;
            sizes.set(rel, copied.bytes);
            return [rel, copied.hash];
        }, signal, rel => sizes.get(rel)));
        await saveJson(path.join(run.folder, 'stage-before.json'), Object.fromEntries(before));
        const writeMatch = scopeMatcher(grant.write_scope);
        let nativeNames;
        const originalName = name => {
            const rel = name.split(path.sep).join('/');
            if (before.has(rel)) return rel;
            nativeNames ??= new Map([...before.keys()].map(k => [scopeKey(k),k]));
            return nativeNames.get(scopeKey(rel));
        };
        const plan = await prepareChecks(input.native_checks, { stage, grant, sourceHashes: before,
            hasInput: name => originalName(name) !== undefined,
            hasOutput: name => writeMatch(name.split(path.sep).join('/')) });
        await preflightChecks(input, stage);
        const model = input.user_named_model ?? (await import('./model-preference.js')).selectedModel();
        const exe = await (deps.locateCodex ?? (await import('./codex-locator.js')).locateCodex)();
        const args = argsFor({ workspace: stage, isolatedBuild: true, allowNetwork: grant.allow_network, model,
            effort: input.effort ?? 'medium', schema: await modelSchema(schema, run.folder), output: run.response_path, thread: input.thread_id });
        const prompt = ['仅在当前 stage 工作目录的副本中操作。read_scope 只读，写入须符合 write_scope 与 allowed_operations。',
            '只有获得 run_checks 才可执行检查。给定 allowed_check_commands 时只执行清单内的检查命令。逐项报告实际命令和结果。',
            checkReportInstruction,
            '必做检查失败时返回 failed。仅事前声明的本地检查可延期，说明原因、核验操作和负责人。空列表填 []。',
            JSON.stringify({ request: input.request, read_scope: grant.read_scope, write_scope: grant.write_scope,
                ...(input.stage_files !== undefined && { stage_files: input.stage_files }),
                allowed_operations: grant.allowed_operations, allowed_check_commands: grant.allowed_check_commands,
                required_checks: input.required_checks ?? [], native_checks: input.native_checks ?? [],
                deferred_local_checks: input.deferred_local_checks ?? [] })].join('\n');
        await saveJson(path.join(run.folder, 'invocation.json'), { exe, args, stage });
        const context = { workspace, scope_hash: scopeHash(grant), run_id: run.run_id };
        const invoke = () => (deps.runCodex ?? execute)(exe, args, stage, prompt, signal, { metrics, model, effort: input.effort ?? 'medium' });
        signal.throwIfAborted();
        metrics.prepare_ms = Math.round(performance.now() - started);
        const thread_id = await timed(run, 'cli_ms', () => input.thread_id ? runEditContinuation(input.thread_id, context, invoke) : invoke());
        if (!uuid.test(thread_id) || (input.thread_id && thread_id !== input.thread_id)) throw new RunError('thread_invalid', 'Codex 未返回预期的 thread_id');
        let report;
        try { report = JSON.parse(await readFile(run.response_path, 'utf8')); }
        catch (err) { throw new RunError('edit_failed', '读取编辑报告失败：' + err.message); }
        const decision = evaluateEditReport(report, { requiredChecks: input.required_checks, deferredLocalChecks: input.deferred_local_checks });
        Object.assign(metrics, { frozen_memory_files: 0, frozen_memory_bytes: 0, postimage_avoided_read_bytes: 0,
            postimage_reread_bytes: 0, publish_precondition_bytes: 0 });
        // Table checks return the exact SHA they validated. Arbitrary Node tests can inspect
        // multiple stage files without returning those hashes, so preserve their late stage recheck.
        const hasNodeTest = plan.some(x => x.spec.kind === 'node_test');
        const tablesOnly = plan.length > 0 && !hasNodeTest;
        const verify = async () => {
            if (plan.length) await confirmGrant();
            return timed(run, 'verify_ms', () => verifyChecks(plan, { stage, workspace, run, signal }));
        };
        let verified = tablesOnly ? await verify() : undefined;
        const verifiedOutputs = verified?.hashes && new Map([...verified.hashes].map(([name, digest]) => [name.split(path.sep).join('/'), digest]));
        const freeze = deps.freezePostimages === false || hasNodeTest ? undefined :
            postimageStore({ allow: writeMatch, maxFileBytes: grant.max_file_bytes, signal, metrics });
        const diff = await timed(run, 'diff_ms', () => computeStageDiff(stage, before, { maxFileBytes: grant.max_file_bytes,
            signal, beforeSizes: sizes, freeze, verifiedOutputs, metrics }));
        validateDiff(diff.changes, grant, excluded);
        metrics.changed_files = diff.changes.length;
        metrics.changed_bytes = diff.changes.reduce((n, c) => n + (c.op === 'delete' ? sizes.get(c.relPath) : diff.sizes.get(c.relPath)), 0);
        async function confirmGrant() {
            const current = await authorizeEditRequest(input, { grantsFile: deps.grantsFile });
            if (scopeHash(current) !== context.scope_hash)
                throw new RunError('grant_required', '执行期间编辑授权已改变，请重新核对 grant-edit.mjs list');
        }
        verified ??= await verify();
        const changed = verified.hashes?.size ? new Map(diff.changes.map(c => [scopeKey(c.relPath),c])) : null;
        for (const [name, digest] of verified.hashes ?? []) {
            const rel = name.split(path.sep).join('/');
            const change = changed.get(scopeKey(rel));
            if (digest !== (change ? change.expectedAfterSha256 : before.get(originalName(rel))))
                throw new RunError('concurrent_conflict', '产物在差异检查与独立验收之间发生变化：' + rel);
        }
        await confirmGrant();
        if (!input.thread_id) await rememberEditThread(thread_id, context);
        signal.throwIfAborted();
        await createSnapshotAndApply({ workspace, changes: diff.changes, runId: run.run_id, manifestPath: rollback_manifest_path,
            backupDir: backupDirFor(run), signal, writeScope: grant.write_scope, metrics, maxFileBytes: grant.max_file_bytes, freeze });
        applied = true;
        const result = { ...decision, summary: report.summary, run_id: run.run_id, model, thread_id,
            changed_files: diff.changes.map(c => c.relPath), commands_run: report.commands_run, checks: report.checks,
            rollback_manifest_path, audit_dir: run.folder, response_path: run.response_path };
        if (verified.evidencePath) result.native_checks_path = verified.evidencePath;
        await saveJson(path.join(run.folder, 'result.json'), { ...result, response: report, created: diff.created, modified: diff.modified, deleted: diff.deleted });
        const compact = capEditResult(result);
        if (key !== undefined) await completeIdempotency(key, { status: decision.status, run_id: run.run_id, result: compact });
        return compact;
    } catch (err) {
        metrics.prepare_ms ??= Math.round(performance.now() - started);
        const failure = { run_id: run.run_id, code: err.code ?? 'edit_failed', message: err.message, rollback_manifest_path, audit_dir: run.folder };
        await saveJson(path.join(run.folder, 'error.json'), failure).catch(() => {});
        if (key !== undefined && !applied) await completeIdempotency(key, { ...failure, status: 'failed' });
        throw Object.assign(err, { audit_dir: run.folder, rollback_manifest_path });
    } finally {
        if (lease) await finishStage(lease).catch(err =>
            saveJson(path.join(run.folder, 'cleanup-warning.json'), { root: lease.path, message: err.message }).catch(() => {}));
        await finishRun(run);
    }
}
