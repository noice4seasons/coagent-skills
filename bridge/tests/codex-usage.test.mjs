import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execute } from '../dist/codex-runner.js';

const root = await mkdtemp(path.join(tmpdir(), 'coagent-usage-test-'));
const previousAudit = process.env.COAGENT_AUDIT_ROOT;
const previousCache = process.env.COAGENT_CACHE_ROOT;
process.env.COAGENT_AUDIT_ROOT = root;
delete process.env.COAGENT_CACHE_ROOT;
const { newRun, finishRun } = await import('../dist/audit-log.js');
after(async () => {
    if (previousAudit === undefined) delete process.env.COAGENT_AUDIT_ROOT;
    else process.env.COAGENT_AUDIT_ROOT = previousAudit;
    if (previousCache !== undefined) process.env.COAGENT_CACHE_ROOT = previousCache;
    await rm(root, { recursive: true, force: true });
});

const start = { type: 'thread.started', thread_id: 'fixture-thread' };
const completed = usage => ({ type: 'turn.completed', usage });
function simulated(events, options, end = '') {
    const script = 'for (const e of JSON.parse(process.argv[1])) console.log(JSON.stringify(e));' + end;
    return execute(process.execPath, ['-e', script, JSON.stringify(events)], root, '', new AbortController().signal, options);
}

test('completed turn preserves the CLI counters, dispatched model and effort in metrics.json only', async () => {
    const run = await newRun();
    const usage = { input_tokens: 210, cached_input_tokens: 180, output_tokens: 9 };
    const event = completed({ ...usage, sensitive_unrecognized_field: 'do not persist' });
    assert.equal(await simulated([start, event, event], { metrics: run.metrics, model: 'gpt-6.2-sol', effort: 'medium' }), start.thread_id);
    await finishRun(run);
    const stored = JSON.parse(await readFile(path.join(run.folder, 'metrics.json'), 'utf8'));
    assert.deepEqual(stored.codex_usage, usage); // the repeated event was not added again
    assert.equal(stored.codex_model, 'gpt-6.2-sol');
    assert.equal(stored.codex_effort, 'medium');
    assert.doesNotMatch(JSON.stringify(stored), /sensitive_unrecognized_field|do not persist|turn.completed/);
});

test('missing usage, invalid counters and other event types do not invent usage', async () => {
    const metrics = {};
    const bad = { input_tokens: -1, output_tokens: 0.5, cached_input_tokens: '4' };
    assert.equal(await simulated([start, { type: 'item.completed', usage: { input_tokens: 123 } }, completed(undefined),
        completed(bad), completed({ output_tokens: Number.MAX_SAFE_INTEGER + 1 })], { metrics }), start.thread_id);
    assert.ok(!Object.hasOwn(metrics, 'codex_usage'));
    await simulated([start, completed({ input_tokens: null, cached_input_tokens: 0, output_tokens: 2 })], { metrics });
    assert.deepEqual(metrics.codex_usage, { cached_input_tokens: 0, output_tokens: 2 });
});

test('failed calls preserve observed usage only, without changing errors or the legacy return value', async () => {
    const noUsage = {};
    await assert.rejects(simulated([start, { type: 'turn.failed', error: { message: 'network error' } }], { metrics: noUsage }),
        err => err.code === 'network_error' && err.unfinished);
    assert.ok(!Object.hasOwn(noUsage, 'codex_usage'));
    const seen = {};
    await assert.rejects(simulated([start, completed({ output_tokens: 3 })], { metrics: seen }, 'process.exitCode=1;'),
        err => err.code === 'execution_error' && !err.unfinished);
    assert.deepEqual(seen.codex_usage, { output_tokens: 3 });
    assert.equal(await simulated([start], { idleMs: 2000, maxMs: 4000 }), start.thread_id);
});

test('an incomplete turn can time out with the original limits and has no invented usage', async () => {
    const metrics = {};
    await assert.rejects(simulated([start], { idleMs: 500, maxMs: 2000, metrics }, 'setInterval(()=>{},1000);'),
        err => err.code === 'timeout' && err.unfinished);
    assert.ok(!Object.hasOwn(metrics, 'codex_usage'));
});
