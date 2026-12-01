import { readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newRun, saveJson } from './audit-log.js';
import { argsFor, execute, RunError } from './codex-runner.js';
import { prepareChecks, verifyChecks } from './native-checks.js';
const schema = fileURLToPath(new URL('./schemas/build.schema.json', import.meta.url));
const definition = JSON.parse(readFileSync(schema, 'utf8'));

export function capList(items, limit = 10) {
    return { items: items.slice(0, limit), total: items.length, truncated: items.length > limit };
}

export const checkReportInstruction = '逐项执行 required_checks。通过项写入 passed_required_checks，每条 check 原样填写任务中的检查名，evidence 写明实际操作和可核对的结果。失败项列入 failed_required_checks。无对应项时填 []。';

export function evaluateChecks(response, deferred, errorCode, required = []) {
    const fail = message => { throw new RunError(errorCode, message); };
    if (response.failed_required_checks?.length) fail('必做检查失败：' + response.failed_required_checks.join('、'));
    if (!['completed', 'partial_completed'].includes(response.status)) fail(response.summary || '任务未完成');
    const passed = new Set();
    const expected = new Set(required);
    const evidenceList = response.passed_required_checks ?? [];
    if (!Array.isArray(evidenceList)) fail('必做检查回执须为数组');
    for (const item of evidenceList) {
        if (!item || !expected.has(item.check) || passed.has(item.check) ||
            typeof item.evidence !== 'string' || !item.evidence.trim())
            fail('必做检查回执有未声明、重复或缺少证据的检查：' + (item?.check ?? '未知'));
        passed.add(item.check);
    }
    const missing = [...expected].filter(check => !passed.has(check));
    if (missing.length) fail('缺少必做检查的通过证据：' + missing.join('、'));
    if (response.status === 'completed' && response.deferred_checks_report?.length)
        fail('有延期检查时须返回 partial_completed');
    if (response.status === 'completed') return { status: 'completed', remaining_local_checks: [], requires_local_verification: false };
    const evidence = response.deferred_checks_report;
    if (!deferred?.length || !Array.isArray(evidence) || !evidence.length ||
        !evidence.every(item => item && deferred.includes(item.check) && !expected.has(item.check) &&
            ['status', 'reason', 'local_verification', 'owner'].every(k => typeof item[k] === 'string' && item[k].trim())))
        fail('缺少预先批准的本地检查或逐项核验证据');
    return { status: 'partial_completed', remaining_local_checks: [...new Set(evidence.map(e => e.check))], requires_local_verification: true };
}

export function evaluateBuildReport(response, { allowed, requiredChecks = [], deferredLocalChecks = [] }) {
    const canonical = name => typeof name === 'string' && name.replaceAll('\\', '/');
    const reported = new Set(Array.isArray(response.outputs) ? response.outputs.map(canonical) : []);
    if (!Array.isArray(response.outputs) || response.outputs.length !== allowed.length ||
        reported.size !== allowed.length || !allowed.every(name => reported.has(canonical(name))))
        throw new RunError('output_mismatch', '运行报告与批准的输出清单不一致');
    if (!response.commands_run?.length || !response.checks?.length)
        throw new RunError('build_incomplete', '缺少实际执行命令或检查记录' + (requiredChecks.length ? '，必做检查为 ' + requiredChecks.join('、') : ''));
    return evaluateChecks(response, deferredLocalChecks, 'build_incomplete', requiredChecks);
}

// The public schema accepts older reports. The structured-output transport
// requires every property to be present, so ask the model for empty optional lists.
export async function modelSchema(file, folder) {
    const schema = JSON.parse(await readFile(file, 'utf8'));
    schema.required = Object.keys(schema.properties);
    const output = path.join(folder, 'model-schema.json');
    await saveJson(output, schema);
    return output;
}

function capBuildResponse(result, response) {
    const compact = { ...result, response: { ...response }, truncated: false };
    for (const [field, list] of Object.entries({ published: result.published, remaining_local_checks: result.remaining_local_checks, ...response })) {
        if (!Array.isArray(list)) continue;
        const cap = capList(list);
        (Object.hasOwn(result, field) ? compact : compact.response)[field] = cap.items;
        compact['total_' + field] = cap.total;
        compact.truncated ||= cap.truncated;
    }
    return compact;
}
export async function build(input, signal) {
    const run = await newRun();
    let stage = '验证输入与白名单', staging_dir;
    try {
        const [{ selectedModel }, { locateCodex }, { allocateStage, checkDestinations, copyInputs, names, publish }, { Ajv }] =
            await Promise.all([import('./model-preference.js'), import('./codex-locator.js'), import('./isolator.js'), import('ajv')]);
        const ajv = new Ajv();
        const validate = ajv.compile(definition);
        const model = selectedModel(input.user_named_model);
        await saveJson(path.join(run.folder, 'task.json'), { ...input, tool: 'gpt_build_script', model, started_at: new Date().toISOString() });
        if (input.effort === 'xhigh' && !input.xhigh_approved)
            throw new Error('xhigh 需要用户明确同意');
        if (![input.workspace, input.output_dir].every(p => path.isAbsolute(p)))
            throw new Error('输入与输出目录需要绝对路径');
        const workspace = await realpath(input.workspace);
        if (!(await stat(workspace)).isDirectory())
            throw new Error('workspace 需要是目录');
        const output = path.resolve(input.output_dir);
        const files = names(input.files), allowed = names(input.allowed_outputs);
        await checkDestinations(output, allowed);
        stage = '准备独立临时目录与输入副本';
        staging_dir = await allocateStage(workspace, output);
        await copyInputs(workspace, staging_dir, files, !!input.large_inputs_approved);
        const plan = await prepareChecks(input.native_checks, { build: true, stage: staging_dir,
            hasInput: name => files.includes(name), hasOutput: name => allowed.includes(name) });
        const args = argsFor({ workspace: staging_dir, model, effort: input.effort, schema: await modelSchema(schema, run.folder), output: run.response_path, isolatedBuild: true });
        const exe = await locateCodex();
        await saveJson(path.join(run.folder, 'invocation.json'), { exe, args, staging_dir });
        const prompt = ['只在当前独立任务目录工作。输入副本在 input/；逐字保留原始值。只在用户要求时转换或清洗。',
            '编写并运行脚本，核对产物。发布清单内的每个产物都放在 output/ 下。脚本也列入清单时才发布。',
            'outputs 只列相对于 output/ 的文件名。报告真实执行命令及验证结果；执行失败或缺少输入时返回 incomplete。',
            checkReportInstruction,
            '仅已列入 deferred_local_checks 的本地核验可延期，报告原因、操作与负责人并返回 partial_completed。无待办时填 []。',
            JSON.stringify({ request: input.request, input_files: files, allowed_outputs: allowed, required_checks: input.required_checks ?? [],
                native_checks: input.native_checks ?? [], deferred_local_checks: input.deferred_local_checks ?? [] })].join('\n');
        stage = '在隔离目录运行脚本';
        const thread_id = await execute(exe, args, staging_dir, prompt, signal);
        stage = '校验脚本运行报告';
        let response;
        try {
            response = JSON.parse(await readFile(run.response_path, 'utf8'));
        }
        catch (err) {
            throw new RunError('schema_invalid', String(err));
        }
        if (!validate(response))
            throw new RunError('schema_invalid', ajv.errorsText(validate.errors));
        const decision = evaluateBuildReport(response, { allowed, requiredChecks: input.required_checks, deferredLocalChecks: input.deferred_local_checks });
        stage = 'Bridge 独立验收';
        const verified = await verifyChecks(plan, { stage: staging_dir, workspace, run, signal, build: true });
        stage = '发布白名单新文件';
        signal.throwIfAborted();
        const published = await publish(staging_dir, output, allowed, undefined, verified.hashes);
        const result = { ...decision, run_id: run.run_id, response_path: run.response_path, staging_dir, thread_id, model, published };
        if (verified.evidencePath) result.native_checks_path = verified.evidencePath;
        await saveJson(path.join(run.folder, 'result.json'), result);
        let cleanup_warning;
        try {
            const temp = await realpath(tmpdir());
            if (path.dirname(staging_dir) !== temp || !path.basename(staging_dir).startsWith('coagent-build-') ||
                path.relative(staging_dir, await realpath(staging_dir)) !== '')
                throw new Error('临时目录路径已改变');
            await rm(staging_dir, { recursive: true, maxRetries: 3, retryDelay: 200 });
        }
        catch (err) {
            cleanup_warning = '已发布，临时目录待清理：' + staging_dir + '。' + String(err);
            await saveJson(path.join(run.folder, 'cleanup-warning.json'), { cleanup_warning }).catch(() => { });
        }
        return { content: [{ type: 'text', text: JSON.stringify({ ...capBuildResponse(result, response), staging_cleaned: !cleanup_warning, cleanup_warning }) }] };
    }
    catch (e) {
        const result = { code: e instanceof RunError ? e.code : 'build_error', stage, message: e instanceof Error ? e.message : String(e),
            staging_dir, run_id: run.run_id, audit_dir: run.folder, response_path: run.response_path };
        await saveJson(path.join(run.folder, 'error.json'), result);
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
    }
}
