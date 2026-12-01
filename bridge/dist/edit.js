import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { argsFor, execute, RunError } from './codex-runner.js';
import { auditRoot, claimIdempotency, completeIdempotency, newRun, readIdempotency, rememberEditThread,
    runEditContinuation, saveJson, uuid } from './audit-log.js';
import { assertPlainPath, authorizeEditRequest, checkRelative, grantsPath, inTree, protectedPart, scopeMatcher } from './edit-grants.js';
import { createSnapshotAndApply, sha256Buffer, sha256File } from './snapshot-rollback.js';
import { capList, checkReportInstruction, evaluateChecks, modelSchema } from './build.js';
import { nativeCheckList, prepareChecks, verifyChecks } from './native-checks.js';

const schema = fileURLToPath(new URL('./schemas/edit.schema.json', import.meta.url));
const skip = name => protectedPart(name) || /^(?:node_modules|target)$/i.test(name);
const violation = message => { throw new RunError('scope_violation', message); };
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;

async function scan(root, { match, strict, maxFileBytes, excluded = [] }) {
    await assertPlainPath(root);
    const files = [];
    async function walk(prefix) {
        const parent = path.join(root, prefix);
        await assertPlainPath(parent);
        for (const name of await readdir(parent)) {
            const rel = prefix ? prefix + '/' + name : name;
            if (skip(name)) {
                if (strict) violation('副本中出现受保护目录或文件：' + rel);
                continue;
            }
            const full = path.join(root, rel);
            if (excluded.some(item => inTree(item, full))) continue;
            checkRelative(rel);
            const selected = strict || match(rel), descend = strict || match.mayDescend(rel);
            if (!selected && !descend) continue;
            const info = await lstat(full);
            if (info.isSymbolicLink()) violation('范围内出现符号链接或 Junction：' + rel);
            if (info.isDirectory()) {
                if (descend) await walk(rel);
            } else if (selected) {
                if (!info.isFile() || (strict && info.nlink !== 1)) violation('需要独立普通文件：' + rel);
                if (info.size > maxFileBytes) violation('超过 max_file_bytes：' + rel);
                files.push(rel);
            }
        }
    }
    await walk('');
    return files.sort(cmp);
}

export function collectScopeFiles(workspace, patterns, { maxFileBytes = Infinity, excluded } = {}) {
    return scan(workspace, { match: scopeMatcher(patterns), strict: false, maxFileBytes, excluded });
}
export async function computeStageDiff(stage, stageBeforeHashes, { maxFileBytes = Infinity } = {}) {
    const before = stageBeforeHashes instanceof Map ? stageBeforeHashes : new Map(Object.entries(stageBeforeHashes));
    const after = new Map();
    for (const rel of await scan(stage, { strict: true, maxFileBytes })) {
        const full = path.join(stage, rel);
        await assertPlainPath(full);
        after.set(rel, await sha256File(full));
    }
    const changes = [], created = [], modified = [], deleted = [];
    for (const relPath of [...new Set([...before.keys(), ...after.keys()])].sort(cmp)) {
        const old = before.get(relPath) ?? null, now = after.get(relPath) ?? null;
        if (old === now) continue;
        const op = old === null ? 'create' : now === null ? 'delete' : 'modify';
        ({ create: created, modify: modified, delete: deleted })[op].push(relPath);
        changes.push({ relPath, op, expectedBeforeSha256: old, expectedAfterSha256: now,
            ...(now !== null && { tempFile: path.join(stage, relPath) }) });
    }
    return { created, modified, deleted, changes };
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
async function removeStage(root, base) {
    if (path.dirname(root) !== base || !path.basename(root).startsWith('coagent-edit-') ||
        path.relative(root, await realpath(root))) throw new Error('临时目录路径已改变：' + root);
    await rm(root, { recursive: true, maxRetries: 3, retryDelay: 100 });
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
    const base = await realpath(tmpdir());
    if (inTree(workspace, base) || inTree(workspace, auditRoot) || inTree(auditRoot, workspace))
        violation('系统临时区、审计区与编辑工作区需要独立');
    const grantFile = path.resolve(deps.grantsFile ?? grantsPath());
    const excluded = [auditRoot, grantFile, grantFile + '.lock'];
    if (excluded.some(p => inTree(p, workspace))) violation('工作目录与 Bridge 状态路径冲突');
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
    let root, applied = false;
    try {
        await saveJson(path.join(run.folder, 'task.json'), { ...input, grant, tool: 'gpt_edit_workspace' });
        root = await mkdtemp(path.join(base, 'coagent-edit-'));
        const stage = path.join(root, 'stage');
        await mkdir(stage);
        const before = new Map();
        const patterns = [...grant.read_scope, ...grant.write_scope];
        for (const rel of await collectScopeFiles(workspace, patterns, { maxFileBytes: grant.max_file_bytes, excluded })) {
            signal.throwIfAborted();
            const source = path.join(workspace, rel), dest = path.join(stage, rel);
            await assertPlainPath(source);
            const bytes = await readFile(source);
            if (bytes.length > grant.max_file_bytes) violation('超过 max_file_bytes：' + rel);
            await mkdir(path.dirname(dest), { recursive: true });
            await writeFile(dest, bytes, { flag: 'wx' });
            before.set(rel, sha256Buffer(bytes));
        }
        await saveJson(path.join(run.folder, 'stage-before.json'), Object.fromEntries(before));
        const writeMatch = scopeMatcher(grant.write_scope);
        const plan = await prepareChecks(input.native_checks, { stage, grant,
            hasInput: name => before.has(name.split(path.sep).join('/')),
            hasOutput: name => writeMatch(name.split(path.sep).join('/')) });
        const model = input.user_named_model ?? (await import('./model-preference.js')).selectedModel();
        const exe = await (deps.locateCodex ?? (await import('./codex-locator.js')).locateCodex)();
        const args = argsFor({ workspace: stage, isolatedBuild: true, allowNetwork: grant.allow_network, model,
            effort: input.effort ?? 'medium', schema: await modelSchema(schema, run.folder), output: run.response_path, thread: input.thread_id });
        const prompt = ['仅在当前 stage 工作目录的副本中操作。read_scope 只读，写入须符合 write_scope 与 allowed_operations。',
            '只有获得 run_checks 才可执行检查。给定 allowed_check_commands 时只执行清单内的检查命令。逐项报告实际命令和结果。',
            checkReportInstruction,
            '必做检查失败时返回 failed。仅事前声明的本地检查可延期，说明原因、核验操作和负责人。空列表填 []。',
            JSON.stringify({ request: input.request, read_scope: grant.read_scope, write_scope: grant.write_scope,
                allowed_operations: grant.allowed_operations, allowed_check_commands: grant.allowed_check_commands,
                required_checks: input.required_checks ?? [], native_checks: input.native_checks ?? [],
                deferred_local_checks: input.deferred_local_checks ?? [] })].join('\n');
        await saveJson(path.join(run.folder, 'invocation.json'), { exe, args, stage });
        const context = { workspace, scope_hash: scopeHash(grant), run_id: run.run_id };
        const invoke = () => (deps.runCodex ?? execute)(exe, args, stage, prompt, signal);
        signal.throwIfAborted();
        const thread_id = input.thread_id ? await runEditContinuation(input.thread_id, context, invoke) : await invoke();
        if (!uuid.test(thread_id) || (input.thread_id && thread_id !== input.thread_id)) throw new RunError('thread_invalid', 'Codex 未返回预期的 thread_id');
        const diff = await computeStageDiff(stage, before, { maxFileBytes: grant.max_file_bytes });
        validateDiff(diff.changes, grant, excluded);
        let report;
        try { report = JSON.parse(await readFile(run.response_path, 'utf8')); }
        catch (err) { throw new RunError('edit_failed', '读取编辑报告失败：' + err.message); }
        const decision = evaluateEditReport(report, { requiredChecks: input.required_checks, deferredLocalChecks: input.deferred_local_checks });
        async function confirmGrant() {
            const current = await authorizeEditRequest(input, { grantsFile: deps.grantsFile });
            if (scopeHash(current) !== context.scope_hash)
                throw new RunError('grant_required', '执行期间编辑授权已改变，请重新核对 grant-edit.mjs list');
        }
        if (plan.length) await confirmGrant();
        const verified = await verifyChecks(plan, { stage, workspace, run, signal });
        for (const [name, digest] of verified.hashes ?? []) {
            const rel = name.split(path.sep).join('/');
            const change = diff.changes.find(c => c.relPath === rel);
            if (digest !== (change ? change.expectedAfterSha256 : before.get(rel)))
                throw new RunError('concurrent_conflict', '产物在差异检查与独立验收之间发生变化：' + rel);
        }
        await confirmGrant();
        if (!input.thread_id) await rememberEditThread(thread_id, context);
        signal.throwIfAborted();
        await createSnapshotAndApply({ workspace, changes: diff.changes, runId: run.run_id, manifestPath: rollback_manifest_path,
            backupDir: path.join(run.folder, 'backups'), signal });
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
        const failure = { run_id: run.run_id, code: err.code ?? 'edit_failed', message: err.message, rollback_manifest_path, audit_dir: run.folder };
        await saveJson(path.join(run.folder, 'error.json'), failure).catch(() => {});
        if (key !== undefined && !applied) await completeIdempotency(key, { ...failure, status: 'failed' });
        throw Object.assign(err, { audit_dir: run.folder, rollback_manifest_path });
    } finally {
        if (root) await removeStage(root, base).catch(err =>
            saveJson(path.join(run.folder, 'cleanup-warning.json'), { root, message: err.message }).catch(() => {}));
    }
}
