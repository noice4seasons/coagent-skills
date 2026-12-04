import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { relativeName } from './isolator.js';
import { assertPlainPath } from './edit-grants.js';
import { sha256File } from './snapshot-rollback.js';
import { locateCodex } from './codex-locator.js';
import { saveJson } from './audit-log.js';
import { RunError } from './codex-runner.js';

const exec = promisify(execFile);
const name = z.string().trim().min(1);
const table = { source: name, output: name, source_sheet: name.optional(), output_sheet: name.optional() };
export const checkSpec = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('row_count'), ...table }),
    z.strictObject({ kind: z.literal('id_set'), ...table, source_column: name, output_column: name.optional() }),
    z.strictObject({ kind: z.literal('id_multiset'), ...table, source_column: name, output_column: name.optional() }),
    z.strictObject({ kind: z.literal('node_test'), file: name })
]);
export const nativeCheckList = z.array(checkSpec).optional().describe('Bridge 独立验收。表格比较原始输入与最终产物；node_test 在隔离副本中复跑指定已有 Node 测试。路径相对输入或产物根目录。');

const worker = fileURLToPath(new URL('./table-check.py', import.meta.url));
async function regular(file, limit, singleLink = false) {
    await assertPlainPath(file);
    const info = await lstat(file,{bigint:true});
    if (!info.isFile() || (singleLink && info.nlink !== 1n) || info.size > limit)
        throw new Error('检查文件类型或大小不符合范围：' + path.basename(file));
    return info;
}

export async function prepareChecks(specs, { stage, build = false, hasInput, hasOutput, grant, sourceHashes }) {
    const plan = [];
    const baselines = new Map();
    for (const spec of nativeCheckList.parse(specs) ?? []) {
        const test = spec.kind === 'node_test';
        const source = relativeName(test ? spec.file : spec.source);
        if (!hasInput(source)) throw new Error('独立检查需要已声明的输入：' + source);
        const file = path.join(stage, build ? 'input' : '', source);
        const limit = grant?.max_file_bytes ?? Infinity;
        if (test) {
            if (!/\.(?:cjs|mjs|js)$/i.test(source)) throw new Error('node_test 需要已有 JavaScript 测试文件');
            const cmd = 'node --test ' + source.split(path.sep).join('/');
            if (grant && (!grant.allowed_operations.includes('run_checks') ||
                (grant.allowed_check_commands && !grant.allowed_check_commands.includes(cmd))))
                throw new RunError('grant_required', '测试需要 run_checks 和对应命令授权：' + cmd);
        } else {
            const output = relativeName(spec.output);
            if (!hasOutput(output)) throw new Error('独立检查产物超出写入清单：' + output);
            if (![source, output].every(p => /\.(?:csv|tsv|xlsx)$/i.test(p))) throw new Error('表格检查需要 CSV、TSV 或 XLSX');
        }
        if (!baselines.has(source)) {
            await regular(file, limit);
            const key = source.split(path.sep).join('/');
            const existing = sourceHashes instanceof Map ? (sourceHashes.get(key) ?? sourceHashes.get(source)) :
                (sourceHashes?.[key] ?? sourceHashes?.[source]);
            baselines.set(source, typeof existing === 'string' ? existing : await sha256File(file));
        }
        plan.push({ spec, source, baseline: baselines.get(source), limit });
    }
    return plan;
}

// Keep project test code inside the read-only, offline Codex sandbox. Only
// the bridge-owned table reader is executed directly by the installed Python.
async function nodeTest(stage, file, signal) {
    const env = {};
    for (const k of ['SystemRoot','WINDIR','SystemDrive','USERPROFILE','LOCALAPPDATA','APPDATA','PATH','TEMP','TMP','PATHEXT','COMSPEC','CODEX_HOME']) {
        if (process.env[k]) env[k] = process.env[k];
    }
    const cli = await locateCodex();
    const args = ['sandbox', '-P', ':read-only', '-C', stage, '-c', 'windows.sandbox="elevated"',
        '--', process.execPath, '--test', '--', file];
    const opts = { cwd: stage, shell: false, env, signal, windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024 };
    try {
        const { stdout } = await exec(cli, args, opts);
        return { passed: true, exit_code: 0, output_tail: stdout.trim().slice(-1000) };
    } catch (err) {
        return { passed: false, exit_code: Number.isInteger(err.code) ? err.code : null,
            output_tail: String(err.stderr || err.stdout || err.message).trim().slice(-1000) };
    }
}

export async function verifyChecks(plan, { stage, workspace, run, signal, build = false, liveFiles = false, authorizeTest }) {
    if (!plan.length) return {};
    if (liveFiles && (build || stage !== workspace)) throw new Error('独立本地复核需要同一工作目录');
    const evidence = new Array(plan.length);
    const observed = new Map();
    const hashes = new Map();
    const groups = new Map();
    for (const [index, item] of plan.entries()) {
        const { spec, source } = item;
        const key = spec.kind === 'node_test' ? index : JSON.stringify([source, relativeName(spec.output)]);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ ...item, index });
    }
    for (const group of groups.values()) {
        const { spec, source, baseline, limit } = group[0];
        signal.throwIfAborted();
        let results;
        try {
            if (spec.kind === 'node_test') {
                const file = path.join(stage, build ? 'input' : '', source);
                const fileLimit = liveFiles ? await authorizeTest(source) : limit;
                const before = await regular(file, fileLimit, true);
                const testHash = await sha256File(file, {signal,maxBytes:fileLimit});
                if (!liveFiles && testHash !== baseline) throw new Error('已有测试文件在本轮被改写，请提供原始测试');
                const executed = await nodeTest(stage, path.relative(stage, file), signal);
                if (liveFiles) {
                    const after = await regular(file,fileLimit,true);
                    if (['dev','ino','size','mtimeNs','ctimeNs'].some(key=>before[key] !== after[key]))
                        throw new Error('执行期间测试文件发生变化，请在保存完成后重新核对');
                }
                results = [{ ...executed, test_sha256_before:testHash }];
            } else {
                const src = path.join(workspace, source);
                const outName = relativeName(spec.output);
                const out = path.join(stage, build ? 'output' : '', outName);
                await regular(src, limit);
                await regular(out, limit, !liveFiles);
                const python = process.env.COAGENT_PYTHON;
                if (!python || !path.isAbsolute(python)) throw new Error('请将 COAGENT_PYTHON 指向本机 Python 绝对路径');
                const invocation = exec(python, ['-I', '-X', 'utf8', worker, src, out, '-'],
                    { signal, windowsHide: true, timeout: 120000, maxBuffer: group.length * 1024 * 1024 });
                // The child can exit before reading stdin. execFile reports its actual error.
                invocation.child.stdin.on('error', () => {});
                invocation.child.stdin.end(JSON.stringify(group.map(x => x.spec)));
                results = JSON.parse((await invocation).stdout);
                if (!Array.isArray(results) || results.length !== group.length) throw new Error('表格检查回执数量不匹配');
                for (const result of results) {
                    if (result.error) continue;
                    if (!liveFiles && result.source_sha256 !== baseline) throw new Error('原始输入已变更，需基于新版本重新核验');
                    if (liveFiles) {
                        for (const [file, digest] of [[src,result.source_sha256],[out,result.output_sha256]]) {
                            const key = process.platform === 'win32' ? file.toLowerCase() : file;
                            if (!/^[a-f0-9]{64}$/.test(digest ?? '') || (observed.has(key) && observed.get(key) !== digest))
                                throw new Error('本批核查间文件版本发生变化：' + file);
                            observed.set(key,digest);
                        }
                    }
                    if (hashes.has(outName) && hashes.get(outName) !== result.output_sha256) throw new Error('核验期间产物发生变更');
                    hashes.set(outName, result.output_sha256);
                }
            }
        } catch (err) {
            signal.throwIfAborted();
            results = group.map(() => ({ passed: false, error: String(err.stderr || err.message).trim().slice(-1200) }));
        }
        group.forEach(({ spec: check, index }, i) => { evidence[index] = { ...check, ...results[i] }; });
    }
    const evidencePath = path.join(run.folder, 'native-checks.json');
    await saveJson(evidencePath, evidence);
    if (liveFiles) return { evidencePath, evidence };
    const bad = evidence.find(item => !item.passed);
    if (bad) {
        const detail = bad.error ?? (bad.kind === 'node_test' ? '退出码 ' + bad.exit_code + ' ' + bad.output_tail :
            '输入 ' + bad.input_rows + ' 行，输出 ' + bad.output_rows + ' 行' +
            (bad.kind === 'id_set' ? '，缺失 ' + JSON.stringify(bad.missing) + '，新增 ' + JSON.stringify(bad.added) :
                bad.kind === 'id_multiset' ? '，次数不一致的编号数 ' + bad.count_mismatch_count : ''));
        throw new RunError('native_check_failed', bad.kind + '：' + detail + '。完整回执：' + evidencePath);
    }
    return { evidencePath, hashes };
}
