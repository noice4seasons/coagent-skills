import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
const executionLimits = { idleMs: 15 * 60_000, maxMs: 45 * 60_000 };
const progressEvents = new Set([
    'thread.started', 'turn.started', 'item.started', 'item.updated', 'item.completed', 'turn.completed',
]);
export class RunError extends Error {
    code;
    unfinished;
    constructor(code, message, unfinished = false) {
        super(message);
        this.code = code;
        this.unfinished = unfinished;
    }
}
export function argsFor(o) {
    const sandbox = process.env.COAGENT_WINDOWS_SANDBOX ?? 'elevated';
    if (sandbox !== 'elevated' && sandbox !== 'unelevated')
        throw new Error('COAGENT_WINDOWS_SANDBOX 只接受 elevated 或 unelevated');
    const args = ['exec', '--ignore-user-config', '--ignore-rules', '--disable', 'apps', '--disable', 'plugins',
        '-s', o.isolatedBuild ? 'workspace-write' : 'read-only', '-C', o.workspace,
        '-c', 'approval_policy="never"', '-c', 'windows.sandbox=' + JSON.stringify(sandbox),
        '-c', 'model_reasoning_effort=' + JSON.stringify(o.effort)];
    if (o.isolatedBuild)
        args.push('-c', 'sandbox_workspace_write.writable_roots=[]', '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '-c', 'sandbox_workspace_write.network_access=' + (o.allowNetwork === true));
    if (o.thread)
        args.push('resume');
    args.push('--skip-git-repo-check', '-m', o.model, '--json', '--output-schema', o.schema, '-o', o.output);
    if (o.thread)
        args.push(o.thread);
    return [...args, '-'];
}
export function classify(message) {
    if (/rate.limit|usage.limit|quota|too many requests|\b429\b/i.test(message))
        return 'rate_limited';
    if (/connect|network|dns|ECONNRESET|ETIMEDOUT|error sending request|socket|\b50[234]\b/i.test(message))
        return 'network_error';
    if (/invalid.{0,20}schema|response_format/i.test(message))
        return 'schema_invalid';
    return 'execution_error';
}
async function killTree(pid) {
    if (process.platform === 'win32') {
        await promisify(execFile)('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    }
    else {
        process.kill(-pid, 'SIGKILL');
    }
}
export async function execute(exe, args, cwd, prompt, signal, limits = executionLimits) {
    if (!process.env.COAGENT_CACHE_ROOT) return executeChild(exe, args, cwd, prompt, signal, limits);
    signal.throwIfAborted();
    const { beginStage, finishStage } = await import('./storage.js');
    const lease = await beginStage('scratch', [cwd]);
    try { return await executeChild(exe, args, cwd, prompt, signal, limits, lease.path); }
    finally { await finishStage(lease).catch(e => console.error('Coagent scratch cleanup:', e.message)); }
}
function executeChild(exe, args, cwd, prompt, signal, limits, scratch) {
    if (signal.aborted)
        throw new RunError('cancelled', '启动前已取消', true);
    // The standalone CLI uses its native sandbox helpers. Desktop IPC and
    // registered-Core flags refer to the parent app session, not this child.
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8',
        ...(scratch && { TEMP:scratch, TMP:scratch, TMPDIR:scratch }) };
    for (const key of Object.keys(env)) {
        if (/^CODEX_/i.test(key) && key.toUpperCase() !== 'CODEX_HOME')
            delete env[key];
    }
    const child = spawn(exe, args, { cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32' });
    const { metrics, model, effort, idleMs = executionLimits.idleMs, maxMs = executionLimits.maxMs } = limits;
    if (metrics) child.once('spawn', () => {
        if (model !== undefined) metrics.codex_model = model;
        if (effort !== undefined) metrics.codex_effort = effort;
    });
    let thread, eventError = '', stderr = '', stage = '启动 Codex';
    let completed = false;
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-12000); });
    return new Promise((resolve, reject) => {
        let stopped;
        let cleanup;
        const started = performance.now();
        let lastProgress = started;
        let lastEvent = '启动后尚无事件';
        const stop = (code, message) => {
            if (stopped || !child.pid)
                return;
            stopped = new RunError(code, message);
            cleanup = killTree(child.pid).catch(err => {
                stopped = new RunError('cleanup_error', stopped.message + '；清理进程树失败：' + err.message);
                child.kill('SIGKILL');
            });
        };
        const expire = reason => {
            const now = performance.now();
            const secondsSince = time => Math.round((now - time) / 1000);
            stop('timeout', reason + '。已运行 ' + secondsSince(started) + ' 秒，距上次进展 '
                + secondsSince(lastProgress) + ' 秒。最后事件：' + lastEvent);
        };
        const maxTimer = setTimeout(() => expire('达到单次执行总时限'), maxMs);
        const idleTimer = setTimeout(() => expire('等待 Codex 进展超时'), idleMs);
        const lines = createInterface({ input: child.stdout });
        lines.on('line', line => {
            let event;
            try { event = JSON.parse(line); }
            catch { return; }
            if (!event || stopped) return;
            if (progressEvents.has(event.type)) {
                lastProgress = performance.now();
                lastEvent = event.type;
                idleTimer.refresh();
            }
            if (event.type === 'thread.started') {
                thread = event.thread_id;
                stage = '执行 Codex 任务';
            }
            if (event.type === 'turn.completed') {
                completed = true;
                // One CLI invocation submits one turn, including resume. Copy the CLI counters
                // as reported. cached_input_tokens is already included in input_tokens.
                if (metrics && event.usage) {
                    const usage = {};
                    for (const key of ['input_tokens', 'cached_input_tokens', 'output_tokens']) {
                        const value = event.usage[key];
                        if (Number.isSafeInteger(value) && value >= 0) usage[key] = value;
                    }
                    if (Object.keys(usage).length) metrics.codex_usage = usage;
                }
            }
            if (event.type === 'turn.failed' || event.type === 'error') eventError = JSON.stringify(event);
        });
        const abort = () => stop('cancelled', stage + '已取消');
        signal.addEventListener('abort', abort, { once: true });
        child.on('error', reject);
        child.stdin.on('error', err => { stderr += '\n' + err.message; });
        child.once('close', async (code) => {
            clearTimeout(idleTimer);
            clearTimeout(maxTimer);
            signal.removeEventListener('abort', abort);
            await cleanup;
            if (stopped)
                return reject(new RunError(stopped.code, stopped.message, !completed && stopped.code !== 'cleanup_error'));
            if (code !== 0 || eventError && !completed) {
                const message = eventError || stderr.trim() || 'Codex exit ' + code;
                return reject(new RunError(classify(message), stage + '：' + message, !completed));
            }
            resolve(thread);
        });
        child.stdin.end(prompt, 'utf8');
    });
}
