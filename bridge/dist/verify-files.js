import path from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { z } from 'zod';
import { newRun, finishRun, saveJson, timed } from './audit-log.js';
import { assertPlainPath, authorizeEditRequest, checkRelative } from './edit-grants.js';
import { relativeName } from './isolator.js';
import { checkSpec, verifyChecks } from './native-checks.js';
import { RunError } from './codex-runner.js';

export const standaloneChecks = z.array(checkSpec).min(1);

// Check already existing artifacts. No model, edit stage, write-back or rollback data.
// Execute project test code only with its registered command and the read-only sandbox.
export async function verifyFiles(input, signal = new AbortController().signal, options = {}) {
    if (input.user_approved !== true) throw new RunError('approval_required','需要已确认的文件检查范围');
    if (!path.isAbsolute(input.workspace)) throw new Error('workspace 需要绝对路径');
    await assertPlainPath(input.workspace);
    const workspace = await realpath(input.workspace);
    if (!(await stat(workspace)).isDirectory()) throw new Error('workspace 需要是目录');
    const checks = standaloneChecks.parse(input.checks);
    const plan = checks.map(spec => {
        const test = spec.kind === 'node_test';
        const source = relativeName(test ? spec.file : spec.source);
        if (test) {
            checkRelative(source);
            if (!/\.(?:js|mjs|cjs)$/i.test(source)) throw new Error('node_test 需要已有 JavaScript 测试文件');
        } else if (![source,relativeName(spec.output)].every(n=>/\.(?:csv|tsv|xlsx)$/i.test(n)))
            throw new Error('表格核验支持 CSV、TSV 和 XLSX');
        return {spec, source, limit:Infinity};
    });
    const authorizeTest = async source => {
        const file = source.split(path.sep).join('/');
        const grant = await authorizeEditRequest({workspace, write_scope:[file], read_scope:[file],
            allowed_operations:['run_checks'], allowed_check_commands:['node --test ' + file]}, options);
        return grant.max_file_bytes;
    };
    signal.throwIfAborted();
    const run = await newRun();
    try {
        await saveJson(path.join(run.folder,'task.json'),{tool:'coagent_verify_files',workspace,checks});
        run.metrics.check_count = checks.length;
        const {evidencePath,evidence} = await timed(run,'verify_ms',()=>verifyChecks(plan,{
            stage:workspace,workspace,run,signal,liveFiles:true,authorizeTest
        }));
        signal.throwIfAborted();
        const failed = evidence.filter(item=>!item.passed);
        const result = {status:failed.length?'failed':'completed', run_id:run.run_id, total_checks:evidence.length,
            passed_checks:evidence.length-failed.length, failed_checks:failed.length, native_checks_path:evidencePath};
        await saveJson(path.join(run.folder,'result.json'),result);
        return {...result, checks:(failed.length ? failed : evidence).slice(0,10), truncated:(failed.length || evidence.length)>10};
    } catch (e) {
        await saveJson(path.join(run.folder,'error.json'),{code:e.code ?? 'verify_failed',message:e.message}).catch(()=>{});
        throw Object.assign(e,{audit_dir:run.folder});
    } finally { await finishRun(run); }
}
