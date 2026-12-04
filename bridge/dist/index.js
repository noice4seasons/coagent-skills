import { selectedModel } from './model-preference.js';
import { readFile, realpath, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { argsFor, execute, RunError } from './codex-runner.js';
import { locateCodex } from './codex-locator.js';
import { auditRoot, finishRun, newRun, rememberThread, runSecondReview, saveJson, timed } from './audit-log.js';
import { compactReview, promptFor, tasks } from './prompts.js';
import { build } from './build.js';
import { editWorkspace, previewEditScope } from './edit.js';
import { nativeCheckList } from './native-checks.js';
import { checkPrerequisites } from './check-preflight.js';
import { moveFiles } from './move.js';
import { standaloneChecks, verifyFiles } from './verify-files.js';
import { startStorageMaintenance } from './storage.js';
const server = new McpServer({ name: 'coagent-bridge', version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version });
const shutdown = new AbortController();
const schema = {
    workspace: z.string().min(1).describe('科研工作目录的绝对路径'),
    request: z.string().trim().min(1).describe('目标、范围和用户同意核查的内容，可直接附正文'),
    files: z.array(z.string().min(1)).default([]).describe('工作目录内指定的文件路径；直接审查文本时可留空'),
    user_approved: z.literal(true).describe('用户已明确同意本次 Codex 调用'),
    effort: z.enum(['low', 'medium', 'high', 'xhigh']).default('medium'),
    xhigh_approved: z.literal(true).optional().describe('仅在用户明确同意 xhigh 时填写'),
    user_named_model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).optional().describe('仅在用户当轮明确点名替换模型时填写')
};
const ajv = new Ajv();
for (const kind of Object.keys(tasks)) {
    const schemaPath = fileURLToPath(new URL('./schemas/' + kind + '.schema.json', import.meta.url));
    const validate = ajv.compile(JSON.parse(readFileSync(schemaPath, 'utf8')));
    server.registerTool(tasks[kind].tool, {
        description: tasks[kind].description + '。需用户同意；完整报告位置见 response_path。',
        inputSchema: z.strictObject({ ...schema, ...(kind === 'review' && {
                thread_id: z.string().uuid().optional().describe('仅用于核验上轮问题是否修复')
            }) })
    }, async (input, extra) => {
        const run = await newRun();
        let stage = '验证任务单';
        try {
            const model = selectedModel(input.user_named_model);
            await saveJson(path.join(run.folder, 'task.json'), { ...input, tool: tasks[kind].tool, model, started_at: new Date().toISOString() });
            if (input.effort === 'xhigh' && !input.xhigh_approved)
                throw new Error('xhigh 需要用户明确同意');
            if (!path.isAbsolute(input.workspace))
                throw new Error('workspace 需要绝对路径');
            const workspace = await realpath(input.workspace);
            if (!(await stat(workspace)).isDirectory())
                throw new Error('workspace 需要是目录');
            const files = await Promise.all(input.files.map(async (file) => {
                const source = await realpath(path.resolve(workspace, file));
                const rel = path.relative(workspace, source);
                if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) || !(await stat(source)).isFile())
                    throw new Error('文件须位于工作目录内：' + file);
                return rel;
            }));
            stage = '定位 Codex';
            const exe = await locateCodex();
            const thread = typeof input.thread_id === 'string' ? input.thread_id : undefined;
            const args = argsFor({ workspace, model, effort: input.effort, schema: schemaPath, output: run.response_path, thread });
            await saveJson(path.join(run.folder, 'invocation.json'), { exe, args });
            stage = '执行只读审查';
            run.metrics.prepare_ms = Math.round(performance.now() - run.started);
            run.metrics.input_files = files.length;
            const runCodex = () => timed(run, 'cli_ms', () => execute(exe, args, workspace, promptFor(kind, input.request, files),
                AbortSignal.any([extra.signal, shutdown.signal]), { metrics: run.metrics, model, effort: input.effort }));
            const thread_id = thread ? await runSecondReview(thread, workspace, run.run_id, runCodex) : await runCodex();
            stage = '校验原始输出';
            let response;
            try {
                response = JSON.parse(await readFile(run.response_path, 'utf8'));
            }
            catch (err) {
                throw new RunError('schema_invalid', String(err));
            }
            if (!validate(response))
                throw new RunError('schema_invalid', ajv.errorsText(validate.errors));
            if (!thread_id || (thread && thread_id !== thread))
                throw new Error('Codex 未返回预期的 thread_id');
            if (kind === 'review' && !thread)
                await rememberThread(thread_id, workspace, run.run_id);
            const result = { run_id: run.run_id, thread_id, model, response_path: run.response_path };
            await saveJson(path.join(run.folder, 'result.json'), result);
            return { content: [{ type: 'text', text: JSON.stringify({ ...result, ...compactReview(response) }) }] };
        }
        catch (e) {
            run.metrics.prepare_ms ??= Math.round(performance.now() - run.started);
            const result = { code: e instanceof RunError ? e.code : 'bridge_error', stage,
                message: e instanceof Error ? e.message : String(e), run_id: run.run_id, audit_dir: run.folder,
                response_path: run.response_path };
            await saveJson(path.join(run.folder, 'error.json'), result);
            return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
        } finally { await finishRun(run); }
    });
}
const checkLists = {
    check_prerequisites: checkPrerequisites.describe('在启动模型前检查必做项所需的副本内文件或 Node 包；cwd 相对于输入根目录'),
    native_checks: nativeCheckList,
    required_checks: z.array(z.string().min(1)).optional(),
    deferred_local_checks: z.array(z.string().min(1)).optional()
};
if (process.env.COAGENT_ENABLE_BUILD === '1') {
    server.registerTool('gpt_build_script', {
        description: '经用户同意，在独立目录的输入副本上编写并运行脚本，仅发布白名单中的新文件。',
        inputSchema: z.strictObject({ ...schema, ...checkLists,
            output_dir: z.string().min(1).describe('用户批准的目标目录绝对路径'),
            allowed_outputs: z.array(z.string().min(1)).min(1).describe('用户批准的完整产物清单，相对于输出目录'),
            large_inputs_approved: z.literal(true).optional().describe('用户已同意复制大于 200 MiB 的输入')
        })
    }, (input, extra) => build(input, AbortSignal.any([extra.signal, shutdown.signal])));
}
if (process.env.COAGENT_ENABLE_EDIT === '1' || process.env.COAGENT_ENABLE_BUILD === '1') {
    const scopeFields = {
        read_scope: z.array(z.string().min(1)).default([]),
        write_scope: z.array(z.string().min(1)).min(1),
        stage_files: z.array(z.string().min(1)).optional().describe('可选的现有输入相对路径清单；用于只暂存本次所需文件。省略时沿用声明的完整范围'),
        allowed_operations: z.array(z.enum(['modify', 'create', 'delete', 'move', 'run_checks'])).min(1),
        allowed_check_commands: z.array(z.string().min(1)).optional(),
        allow_network: z.boolean().default(false),
        max_file_bytes: z.number().int().positive().optional()
    };
    server.registerTool('coagent_preview_edit_scope', {
        description: '目录范围不清楚时，按现有编辑授权统计本轮暂存文件数、逻辑字节和路径样例。只读文件元数据，无复制、无模型。正常窄范围编辑无需另行预览。',
        inputSchema: z.strictObject({workspace:schema.workspace, user_approved:z.literal(true), ...scopeFields, native_checks:nativeCheckList})
    }, async (input, extra) => {
        try { return {content:[{type:'text',text:JSON.stringify(await previewEditScope(input, AbortSignal.any([extra.signal,shutdown.signal])))}]}; }
        catch(e) { return {isError:true,content:[{type:'text',text:JSON.stringify({code:e.code ?? 'preview_failed',message:e.message})}]}; }
    });
    server.registerTool('coagent_verify_files', {
        description: '在本机一次核对已存在的表格行数、编号集合或重复次数，也可在只读沙箱复跑已授权 Node 测试。无模型，不改项目文件。',
        inputSchema: z.strictObject({workspace:schema.workspace,user_approved:z.literal(true),checks:standaloneChecks})
    }, async (input, extra) => {
        try {
            const result = await verifyFiles(input, AbortSignal.any([extra.signal,shutdown.signal]));
            return {...(result.failed_checks && {isError:true}),content:[{type:'text',text:JSON.stringify(result)}]};
        } catch(e) { return {isError:true,content:[{type:'text',text:JSON.stringify({code:e.code ?? 'verify_failed',message:e.message,audit_dir:e.audit_dir})}]}; }
    });
    server.registerTool('coagent_move_files', {
        description: '按已确认的源目标映射在同一卷移动普通文件；须有 move 授权。目标不能已存在。直接本机执行，无模型与暂存副本。',
        inputSchema: z.strictObject({
            workspace: schema.workspace, user_approved: z.literal(true), write_scope: z.array(z.string().min(1)).min(1),
            moves: z.array(z.strictObject({from:z.string().min(1),to:z.string().min(1)})).min(1)
        })
    }, async (input, extra) => {
        try { return {content:[{type:'text',text:JSON.stringify(await moveFiles(input, AbortSignal.any([extra.signal, shutdown.signal])))}]}; }
        catch (e) { return {isError:true,content:[{type:'text',text:JSON.stringify({code:e.code ?? 'move_failed',message:e.message,audit_dir:e.audit_dir})}]}; }
    });
    const { files, ...common } = schema;
    server.registerTool('gpt_edit_workspace', {
        description: '在授权范围的临时副本内编辑，校验实际差异与检查结果后备份并写回。使用同一幂等键查询已有任务。',
        inputSchema: z.strictObject({ ...common, ...checkLists, ...scopeFields,
            thread_id: z.string().uuid().optional(),
            idempotency_key: z.string().min(1).optional()
        })
    }, async (input, extra) => {
        try {
            const result = await editWorkspace(input, AbortSignal.any([extra.signal, shutdown.signal]));
            return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        } catch (err) {
            return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: err.code ?? 'edit_failed',
                message: err.message, audit_dir: err.audit_dir, rollback_manifest_path: err.rollback_manifest_path }) }] };
        }
    });
}
process.stdin.once('end', () => shutdown.abort());
process.once('SIGTERM', () => { shutdown.abort(); void server.close(); });
await server.connect(new StdioServerTransport());
if (process.env.COAGENT_CACHE_ROOT) startStorageMaintenance({auditDir: auditRoot});
