import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const base = await realpath(tmpdir());
const root = await mkdtemp(path.join(base, 'coagent-workspace-test-'));
const originalAudit = process.env.COAGENT_AUDIT_ROOT;
const originalGrants = process.env.COAGENT_EDIT_GRANTS_PATH;
process.env.COAGENT_AUDIT_ROOT = path.join(root, 'audit');
process.env.COAGENT_EDIT_GRANTS_PATH = path.join(root, 'default-grants.json');
after(async () => {
    if (originalAudit === undefined) delete process.env.COAGENT_AUDIT_ROOT;
    else process.env.COAGENT_AUDIT_ROOT = originalAudit;
    if (originalGrants === undefined) delete process.env.COAGENT_EDIT_GRANTS_PATH;
    else process.env.COAGENT_EDIT_GRANTS_PATH = originalGrants;
    assert.equal(path.dirname(await realpath(root)), base);
    assert.ok(path.basename(root).startsWith('coagent-workspace-test-'));
    await rm(root, { recursive: true, maxRetries: 3, retryDelay: 100 });
});
const { addGrant, authorizeEditRequest, matchesScope, grantsPath, loadGrants, revokeGrant } = await import('../dist/edit-grants.js');
const { editWorkspace, capEditResult, evaluateEditReport } = await import('../dist/edit.js');
const { captureGitMeta, createSnapshotAndApply, rollbackFromManifest, sha256Buffer } = await import('../dist/snapshot-rollback.js');
const { argsFor, classify, RunError } = await import('../dist/codex-runner.js');
const { auditRoot, claimIdempotency, completeIdempotency, readIdempotency } = await import('../dist/audit-log.js');
const { capList, evaluateBuildReport } = await import('../dist/build.js');
const exec = promisify(execFile);
const json = file => readFile(file, 'utf8').then(JSON.parse);
const errCode = code => e => e instanceof RunError && e.code === code;
const report = () => ({ status: 'completed', summary: '已核对副本', commands_run: ['node --version'],
    checks: ['检查通过'], intended_changes: [] });
const missing = async file => assert.rejects(lstat(file), { code: 'ENOENT' });
const evidence = { check: 'powerpoint_visual_render', status: 'deferred', reason: '隔离机未安装 PowerPoint',
    local_verification: '用 PowerPoint 打开并逐页比较渲染结果', owner: '演示文稿作者' };
const passedUnit = { check: 'unit', evidence: 'node --test: 1 passed, 0 failed' };

async function fixture(write_scope = ['**'], allowed_operations = ['modify', 'create', 'delete', 'run_checks'], extra = {}) {
    const dir = await mkdtemp(path.join(root, 'case-'));
    const workspace = path.join(dir, 'workspace');
    await mkdir(workspace);
    const grantsFile = path.join(dir, 'grants.json');
    const entry = { id: 'test', workspace, write_scope, allowed_operations, ...extra };
    await addGrant(entry, grantsFile);
    const input = { workspace, write_scope, allowed_operations, read_scope: [], request: '修改副本', effort: 'medium',
        user_approved: true, user_named_model: 'gpt-6.2-sol' };
    const file = rel => path.join(workspace, rel);
    const submit = (edit, options = {}, response = report()) => editWorkspace({ ...input, ...options }, undefined, {
        grantsFile, locateCodex: async () => 'offline-codex', runCodex: async (_exe, args, stage, prompt, signal) => {
            assert.ok(args.includes('workspace-write'));
            assert.equal(args[args.indexOf('-C') + 1], stage);
            assert.ok(prompt.includes(input.request));
            signal.throwIfAborted();
            await edit(stage, args);
            await writeFile(args[args.indexOf('-o') + 1], JSON.stringify(response));
            return options.thread_id ?? randomUUID();
        }
    });
    return { dir, workspace, grantsFile, entry, file, input, submit };
}
test('授权按工作目录、操作、命令、网络及精确通配符包含关系收窄', async () => {
    const f = await fixture(['src/**/*.js', 'docs/'], ['modify', 'run_checks'], { allowed_check_commands: ['node --test'], max_file_bytes: 4096 });
    await assert.rejects(authorizeEditRequest(f.input, { grantsFile: path.join(f.dir, 'absent') }),
        e => errCode('grant_required')(e) && e.message.includes('grant-edit.mjs add'));
    const auth = extra => authorizeEditRequest({ ...f.input, ...extra }, { grantsFile: f.grantsFile });
    for (const extra of [{ allow_network: true }, { allowed_operations: ['delete'] }, { allowed_check_commands: ['other'] },
        { max_file_bytes: 4097 }, { write_scope: [] }, { write_scope: ['src/**'] }, { write_scope: ['doc*/'] },
        { write_scope: ['docs/../outside'] }, { write_scope: ['docs/.git/config'] }, { write_scope: ['docs/.coagent/data'] },
        { write_scope: ['docs/backups/x'] }, { write_scope: ['C:\\etc'] }, { write_scope: ['docs/file:ads'] }])
        await assert.rejects(auth(extra), errCode('grant_required'));
    assert.equal((await auth({ write_scope: ['sRc/lib/*.js', 'docs/paper'] })).allow_network, false);
    await mkdir(f.file('src'));
    assert.equal((await auth({ workspace: f.file('src'), write_scope: ['*.js'] })).workspace, await realpath(f.file('src')));
    await assert.rejects(auth({ workspace: f.file('src'), write_scope: ['docs/'] }), errCode('grant_required'));
    assert.equal(matchesScope('SRC\\main.js', ['src/**/*.js']), true);
    assert.equal(matchesScope('src/nested/a.js', ['src/*.js']), false);
    assert.equal(matchesScope('docs-old/note', ['docs/']), false);
    assert.equal(matchesScope('a.b', ['a.b']), true);
    assert.equal(matchesScope('axb', ['a.b']), false);
    await assert.rejects(f.submit(() => assert.fail(), { effort: 'xhigh' }), errCode('approval_required'));
});
test('CLI 授权添加、列出、撤销及默认路径覆盖', async () => {
    const f = await fixture();
    const cli = fileURLToPath(new URL('../scripts/grant-edit.mjs', import.meta.url));
    const run = async (...args) => JSON.parse((await exec(process.execPath, [cli, ...args], { windowsHide: true })).stdout);
    assert.equal(grantsPath(), process.env.COAGENT_EDIT_GRANTS_PATH);
    assert.equal(auditRoot, process.env.COAGENT_AUDIT_ROOT);
    const note = '  原文 保留  ';
    await run('add', '--workspace', f.workspace, '--scope', 'src/,README', '--ops', 'modify,create', '--network', '--id', 'roundtrip', '--note', note);
    const [entry] = (await run('list')).grants;
    assert.equal(entry.note, note);
    assert.equal(entry.allow_network, true);
    assert.deepEqual(entry.write_scope, ['src/', 'README']);
    assert.equal((await run('revoke', 'roundtrip')).id, entry.id);
    assert.deepEqual((await loadGrants()).grants, []);
    await assert.rejects(revokeGrant('unknown'));
});
test('隔离参数保留原只读行为，只有布尔 true 开通构建网络', () => {
    const args = { workspace: root, model: 'm', effort: 'medium', schema: 's', output: 'o' };
    const before = argsFor(args);
    assert.ok(before.includes('read-only'));
    assert.ok(!before.some(a => a.includes('network_access')));
    for (const setting of [undefined, false, 'true', true])
        assert.ok(argsFor({ ...args, isolatedBuild: true, allowNetwork: setting }).includes('sandbox_workspace_write.network_access=' + (setting === true)));
    assert.equal(classify('HTTP 429'), 'rate_limited');
});
test('越界、受保护路径及未授权操作在真实目录写入前拒绝', async () => {
    const f = await fixture(['ok.txt'], ['modify']);
    await writeFile(f.file('ok.txt'), 'original');
    await writeFile(f.file('read.txt'), 'reference');
    for (const rel of ['read.txt', 'not-staged.txt', '.git/config', '.coagent/state', 'backups/copy']) {
        await assert.rejects(f.submit(async stage => {
            await writeFile(path.join(stage, 'ok.txt'), 'changed');
            const bad = path.join(stage, rel);
            await mkdir(path.dirname(bad), { recursive: true });
            await writeFile(bad, 'changed');
        }, { read_scope: ['read.txt'] }), errCode('scope_violation'));
        assert.deepEqual((await readdir(f.workspace)).sort(), ['ok.txt', 'read.txt']);
        assert.equal(await readFile(f.file('ok.txt'), 'utf8'), 'original');
        assert.equal(await readFile(f.file('read.txt'), 'utf8'), 'reference');
    }
    await assert.rejects(f.submit(stage => unlink(path.join(stage, 'ok.txt'))), errCode('scope_violation'));
});
test('工作区和副本中的 Junction/符号链接在遍历前拒绝', async () => {
    const f = await fixture();
    const elsewhere = path.join(f.dir, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, 'data'), 'safe');
    const makeLink = target => symlink(elsewhere, target, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(f.submit(stage => makeLink(path.join(stage, 'linked'))), errCode('scope_violation'));
    await makeLink(f.file('linked'));
    await assert.rejects(authorizeEditRequest({ ...f.input, workspace: f.file('linked') }, { grantsFile: f.grantsFile }), errCode('grant_required'));
    await assert.rejects(f.submit(() => assert.fail()), errCode('scope_violation'));
    assert.equal(await readFile(path.join(elsewhere, 'data'), 'utf8'), 'safe');
});
test('脏 Git 工作树保持索引原始字节，回滚恢复修改前的未暂存内容', async () => {
    const f = await fixture(['paper.txt'], ['modify']);
    const git = (...args) => exec('git', ['-c', 'user.name=Bridge Test', '-c', 'user.email=test@example.invalid',
        '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], {
        cwd: f.workspace, windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(f.dir, 'no-global-config') } });
    await git('init', '-q');
    for (const name of ['paper.txt', 'staged.txt']) await writeFile(f.file(name), 'commit\n');
    await git('add', '--', 'paper.txt', 'staged.txt');
    await git('commit', '-qm', 'baseline');
    for (const name of ['paper.txt', 'staged.txt']) await writeFile(f.file(name), 'index\n');
    await git('add', '--', 'paper.txt', 'staged.txt');
    const original = Buffer.from('dirty\r\n  \0');
    await writeFile(f.file('paper.txt'), original);
    await writeFile(f.file('untracked'), 'user file');
    const index = await readFile(f.file('.git/index'));
    const meta = await captureGitMeta(f.workspace);
    assert.ok(meta.is_git && meta.porcelain.includes('MM paper.txt') && meta.porcelain.includes('?? untracked'));
    const verifyOther = async () => {
        assert.deepEqual(await readFile(f.file('.git/index')), index);
        assert.equal(await readFile(f.file('staged.txt'), 'utf8'), 'index\n');
        assert.equal(await readFile(f.file('untracked'), 'utf8'), 'user file');
    };
    const result = await f.submit(async stage => {
        assert.deepEqual(await readdir(stage), ['paper.txt']);
        await writeFile(path.join(stage, 'paper.txt'), 'edited');
    });
    await verifyOther();
    const manifest = await json(result.rollback_manifest_path);
    assert.deepEqual(manifest.git, meta);
    assert.equal(manifest.status, 'applied');
    assert.equal(await readFile(f.file('paper.txt'), 'utf8'), 'edited');
    assert.equal((await rollbackFromManifest(result.rollback_manifest_path)).status, 'rolled_back');
    assert.deepEqual(await readFile(f.file('paper.txt')), original);
    await verifyOther();
});
test('非 Git 工程逐字节恢复 PPTX、Python 脚本并删除新文件', async () => {
    const f = await fixture();
    const pptx = Buffer.from([0x50, 0x4b, 0, 0xff, 0x0d, 0x0a]);
    const py = Buffer.from('\ufeff# 原始  \r\n');
    await writeFile(f.file('talk.pptx'), pptx);
    await writeFile(f.file('talk.py'), py);
    const result = await f.submit(async stage => {
        await writeFile(path.join(stage, 'talk.pptx'), Buffer.from([0, 1, 2]));
        await unlink(path.join(stage, 'talk.py'));
        await mkdir(path.join(stage, 'new'));
        await writeFile(path.join(stage, 'new/fig'), 'figure');
    });
    const manifest = await json(result.rollback_manifest_path);
    assert.equal(manifest.git.is_git, false);
    assert.ok(manifest.entries.every(e => e.applied));
    assert.deepEqual(await readFile(f.file('talk.pptx')), Buffer.from([0, 1, 2]));
    await missing(f.file('talk.py'));
    assert.equal(await readFile(f.file('new/fig'), 'utf8'), 'figure');
    assert.equal((await rollbackFromManifest(result.rollback_manifest_path)).rolled_back, 3);
    await rollbackFromManifest(result.rollback_manifest_path);
    assert.deepEqual(await readFile(f.file('talk.pptx')), pptx);
    assert.deepEqual(await readFile(f.file('talk.py')), py);
    await missing(f.file('new'));
});
test('整批前置哈希检查拒绝并发修改和并发新建', async () => {
    const f = await fixture();
    await writeFile(f.file('a'), 'original');
    await writeFile(f.file('z'), 'original');
    let failure;
    await assert.rejects(f.submit(async stage => {
        await writeFile(path.join(stage, 'a'), 'first item');
        await writeFile(path.join(stage, 'z'), 'last item');
        await writeFile(f.file('z'), 'user during execution');
    }), e => { failure = e; return errCode('concurrent_conflict')(e); });
    await missing(failure.rollback_manifest_path);
    await missing(path.join(failure.audit_dir, 'backups'));
    assert.equal(await readFile(f.file('a'), 'utf8'), 'original');
    assert.equal(await readFile(f.file('z'), 'utf8'), 'user during execution');
    await assert.rejects(f.submit(async stage => {
        await writeFile(path.join(stage, 'new'), 'staged new');
        await writeFile(f.file('new'), 'user new');
    }), errCode('concurrent_conflict'));
    assert.equal(await readFile(f.file('new'), 'utf8'), 'user new');
});
test('回滚保留落盘后手改的文件，同时恢复其他文件', async () => {
    const f = await fixture();
    await writeFile(f.file('a'), 'old');
    const result = await f.submit(async stage => {
        await writeFile(path.join(stage, 'a'), 'edited');
        await writeFile(path.join(stage, 'z'), 'new');
    });
    await writeFile(f.file('a'), 'user after apply');
    const rollback = await rollbackFromManifest(result.rollback_manifest_path);
    assert.deepEqual(rollback.conflicts, ['a']);
    assert.equal(rollback.status, 'conflict_preserved');
    assert.equal((await json(result.rollback_manifest_path)).entries[0].rollback_status, 'conflict_preserved');
    assert.equal(await readFile(f.file('a'), 'utf8'), 'user after apply');
    await missing(f.file('z'));
});
test('快照备份失败时不写工作区；恢复中断窗口根据持久化意图核实实际字节', async () => {
    const f = await fixture();
    const backupDir = path.join(f.dir, 'saved'), manifestPath = path.join(f.dir, 'manifest.json'), tempFile = path.join(f.dir, 'staged');
    await writeFile(f.file('a'), 'old');
    await writeFile(tempFile, 'edited');
    const args = { workspace: f.workspace, backupDir, manifestPath, runId: 'case',
        changes: [{ relPath: 'a', op: 'modify', tempFile, expectedBeforeSha256: sha256Buffer('old') }] };
    await mkdir(backupDir);
    await writeFile(path.join(backupDir, '0.bin'), 'existing backup');
    await assert.rejects(createSnapshotAndApply(args), { code: 'EEXIST' });
    assert.equal(await readFile(f.file('a'), 'utf8'), 'old');
    await missing(manifestPath);
    await unlink(path.join(backupDir, '0.bin'));
    const applied = await createSnapshotAndApply(args);
    applied.status = 'prepared';
    Object.assign(applied.entries[0], { applying: true, applied: false });
    delete applied.entries[0].afterSha256;
    await writeFile(manifestPath, JSON.stringify(applied));
    assert.equal((await rollbackFromManifest(manifestPath)).rolled_back, 1);
    assert.equal(await readFile(f.file('a'), 'utf8'), 'old');
});
test('已声明 PowerPoint 本地核验可延期；失败或缺证据的编辑不落盘', async () => {
    const f = await fixture();
    await writeFile(f.file('a'), 'initial');
    const partial = { ...report(), status: 'partial_completed', passed_required_checks: [passedUnit], deferred_checks_report: [evidence] };
    const options = { required_checks: ['unit'], deferred_local_checks: [evidence.check] };
    const edit = stage => writeFile(path.join(stage, 'a'), 'partial');
    for (const [response, input] of [[{ ...report(), status: 'failed' }, options],
        [{ ...report(), failed_required_checks: ['unit'] }, options], [partial, {}],
        [{ ...partial, deferred_checks_report: [{ ...evidence, reason: ' ' }] }, options],
        [{ ...partial, deferred_checks_report: [{ ...evidence, local_verification: '' }] }, options]]) {
        await assert.rejects(f.submit(edit, input, response), errCode('edit_failed'));
        assert.equal(await readFile(f.file('a'), 'utf8'), 'initial');
    }
    const result = await f.submit(edit, options, partial);
    assert.equal(result.status, 'partial_completed');
    assert.equal(result.requires_local_verification, true);
    assert.deepEqual(result.remaining_local_checks, [evidence.check]);
    assert.equal(await readFile(f.file('a'), 'utf8'), 'partial');
    assert.deepEqual((await json(path.join(result.audit_dir, 'result.json'))).response, partial);
});
test('构建发布判定校验清单、命令、必做检查和延期白名单', () => {
    const base = { ...report(), outputs: ['dist\\out'], passed_required_checks: [passedUnit] };
    const options = { allowed: ['dist/out'], requiredChecks: ['unit'], deferredLocalChecks: [evidence.check] };
    assert.equal(evaluateBuildReport(base, options).status, 'completed');
    for (const outputs of [[], ['other'], [...base.outputs, ...base.outputs]])
        assert.throws(() => evaluateBuildReport({ ...base, outputs }, options), errCode('output_mismatch'));
    const partial = { ...base, status: 'partial_completed', deferred_checks_report: [evidence] };
    assert.deepEqual(evaluateBuildReport(partial, options).remaining_local_checks, [evidence.check]);
    for (const response of [{ ...base, commands_run: [] }, { ...base, checks: [] }, { ...base, status: 'incomplete' },
        { ...base, failed_required_checks: ['unit'] }, { ...partial, deferred_checks_report: [] },
        { ...partial, deferred_checks_report: [{ ...evidence, check: 'undeclared' }] }])
        assert.throws(() => evaluateBuildReport(response, options), errCode('build_incomplete'));
    assert.throws(() => evaluateBuildReport(partial, { allowed: options.allowed }), errCode('build_incomplete'));
    assert.throws(() => evaluateEditReport({ ...report(), intended_changes: 'wrong' }), errCode('edit_failed'));
});
test('幂等键并发占用只产生一个所有者；提交中可查询，完成后重放原回执', async () => {
    const f = await fixture();
    const key = randomUUID();
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const start = new Promise(resolve => { entered = resolve; });
    let calls = 0;
    const pending = f.submit(async stage => {
        calls++;
        entered();
        await gate;
        await writeFile(path.join(stage, 'a'), 'first');
    }, { idempotency_key: key });
    await Promise.race([start, pending]);
    try {
        const busy = await f.submit(() => assert.fail(), { idempotency_key: key });
        assert.equal(busy.status, 'in_progress');
        assert.ok(busy.rollback_manifest_path.endsWith('rollback-manifest.json'));
        await assert.rejects(f.submit(() => assert.fail(), { idempotency_key: key, required_checks: ['unit'] }),
            errCode('idempotency_conflict'));
    } finally { release(); }
    const first = await pending;
    await writeFile(f.file('a'), 'user later');
    assert.deepEqual(await f.submit(() => assert.fail(), { idempotency_key: key }), first);
    assert.equal(await readFile(f.file('a'), 'utf8'), 'user later');
    assert.equal(calls, 1);
    const other = 'folder/../' + randomUUID();
    const claims = await Promise.all([claimIdempotency(other, 'first'), claimIdempotency(other, 'second')]);
    assert.equal(claims.filter(r => r.claimed).length, 1);
    const owner = await readIdempotency(other);
    await assert.rejects(completeIdempotency(other, { run_id: 'another', status: 'completed' }), errCode('idempotency_conflict'));
    assert.ok(await lstat(path.join(auditRoot, 'idempotency', sha256Buffer(other) + '.json')));
    assert.equal(owner.status, 'in_progress');
});
test('续轮绑定原工作目录和权限，最多两次续办', async () => {
    const f = await fixture(['**'], ['create', 'modify'], { allow_network: true });
    const first = await f.submit(stage => writeFile(path.join(stage, 'a'), '0'));
    const options = { thread_id: first.thread_id };
    for (const change of [{ allow_network: true }, { write_scope: ['a'] }, { read_scope: ['extra'] }])
        await assert.rejects(f.submit(() => assert.fail(), { ...options, ...change }), errCode('thread_scope_mismatch'));
    const other = await fixture(['**'], ['create', 'modify'], { allow_network: true });
    await assert.rejects(other.submit(() => assert.fail(), options), errCode('thread_scope_mismatch'));
    for (const value of ['1', '2']) await f.submit(stage => writeFile(path.join(stage, 'a'), value), options);
    await assert.rejects(f.submit(() => assert.fail(), options), errCode('thread_limit'));
    assert.equal(await readFile(f.file('a'), 'utf8'), '2');
});
test('按 10 项截断回执，审计文件保留实际 15 项，忽略模型自报的变更', async () => {
    const list = Array.from({ length: 15 }, (_, i) => 'file-' + String(i).padStart(2, '0'));
    assert.deepEqual(capList(list), { items: list.slice(0, 10), total: 15, truncated: true });
    const limited = capEditResult({ changed_files: list, commands_run: list, checks: list });
    assert.equal(limited.truncated, true);
    const f = await fixture();
    const result = await f.submit(async stage => {
        for (const name of list) await writeFile(path.join(stage, name), name);
    }, {}, { ...report(), commands_run: list, checks: list, intended_changes: ['invented'] });
    for (const field of ['changed_files', 'commands_run', 'checks']) {
        assert.equal(result['total_' + field], 15);
        assert.deepEqual(result[field], list.slice(0, 10));
        assert.deepEqual((await json(path.join(result.audit_dir, 'result.json')))[field], list);
    }
    assert.equal(result.truncated, true);
    assert.equal((await json(result.response_path)).intended_changes[0], 'invented');
});
test('只授予 move 时只接受字节匹配的源目标配对；超大输入与产物拒绝', async () => {
    const f = await fixture(['**'], ['move'], { max_file_bytes: 8 });
    await writeFile(f.file('old'), '1234');
    await assert.rejects(f.submit(stage => writeFile(path.join(stage, 'new'), '1234')), errCode('scope_violation'));
    await assert.rejects(f.submit(stage => writeFile(path.join(stage, 'old'), '123456789')), errCode('scope_violation'));
    const result = await f.submit(stage => rename(path.join(stage, 'old'), path.join(stage, 'new')));
    await rollbackFromManifest(result.rollback_manifest_path);
    assert.equal(await readFile(f.file('old'), 'utf8'), '1234');
    await missing(f.file('new'));
    await writeFile(f.file('old'), 'oversized');
    await assert.rejects(f.submit(() => assert.fail()), errCode('scope_violation'));
});


test('必做的 node --test 实际返回非零时，编辑报告和构建报告均拒收', async () => {
    const f = await fixture(['a'], ['modify', 'run_checks']);
    await writeFile(f.file('a'), 'before');
    await writeFile(f.file('quality.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('required', () => assert.equal(1, 2));\n");
    const response = report();
    await assert.rejects(f.submit(async stage => {
        await writeFile(path.join(stage, 'a'), 'after');
        const command = ['--test', 'quality.test.mjs'];
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT; // Start an independent test runner inside the fixture.
        await assert.rejects(exec(process.execPath, command, { cwd: stage, env, windowsHide: true }), e => {
            assert.equal(e.code, 1);
            assert.match(e.stdout, /required/);
            response.commands_run = ['node ' + command.join(' ')];
            response.checks = [e.stdout];
            response.failed_required_checks = ['unit'];
            return true;
        });
    }, { read_scope: ['quality.test.mjs'], required_checks: ['unit'] }, response), errCode('edit_failed'));
    assert.equal(await readFile(f.file('a'), 'utf8'), 'before');
    assert.throws(() => evaluateBuildReport({ ...response, outputs: ['a'] }, { allowed: ['a'], requiredChecks: ['unit'] }), errCode('build_incomplete'));
});

test('移动到已有文件时备份并还原源和原目标', async () => {
    const f = await fixture(['source', 'destination'], ['move']);
    await writeFile(f.file('source'), 'source bytes');
    await writeFile(f.file('destination'), 'destination bytes');
    const result = await f.submit(stage => rename(path.join(stage, 'source'), path.join(stage, 'destination')));
    await missing(f.file('source'));
    assert.equal(await readFile(f.file('destination'), 'utf8'), 'source bytes');
    const manifest = await json(result.rollback_manifest_path);
    assert.ok(manifest.entries.every(entry => entry.applied && entry.backup !== null));
    await rollbackFromManifest(result.rollback_manifest_path);
    assert.equal(await readFile(f.file('source'), 'utf8'), 'source bytes');
    assert.equal(await readFile(f.file('destination'), 'utf8'), 'destination bytes');
});


test('独立 Bridge 写回竞争同一前像时保留单一版本', async () => {
    const f = await fixture();
    await writeFile(f.file('doc'), 'original');
    const source = new URL('../dist/snapshot-rollback.js', import.meta.url).href;
    const invoke = async name => {
        const tempFile = path.join(f.dir, name + '.stage');
        await writeFile(tempFile, name);
        const args = { workspace: f.workspace, manifestPath: path.join(f.dir, name + '.json'), backupDir: path.join(f.dir, name),
            runId: name, changes: [{ relPath: 'doc', op: 'modify', tempFile, expectedBeforeSha256: sha256Buffer('original') }] };
        const program = "const {createSnapshotAndApply} = await import(process.argv[1]);\n" +
            "try { await createSnapshotAndApply(JSON.parse(process.argv[2])); console.log('applied'); } " +
            "catch(e) { if(e.code !== 'concurrent_conflict') throw e; console.log(e.code); }";
        const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', program, source, JSON.stringify(args)], { windowsHide: true });
        return { status: stdout.trim(), name };
    };
    const attempts = await Promise.all([invoke('first'), invoke('second')]);
    const wins = attempts.filter(r => r.status === 'applied');
    assert.ok(wins.length <= 1);
    assert.ok(attempts.some(r => r.status === 'concurrent_conflict'));
    assert.equal(await readFile(f.file('doc'), 'utf8'), wins[0]?.name ?? 'original');
    if (wins.length) await rollbackFromManifest(path.join(f.dir, wins[0].name + '.json'));
    else assert.equal((await invoke('retry')).status, 'applied');
});

test('模型运行期间撤销授权，副本变更停止写回', async () => {
    const f = await fixture(['doc'], ['modify']);
    await writeFile(f.file('doc'), 'before');
    await assert.rejects(f.submit(async stage => {
        await writeFile(path.join(stage, 'doc'), 'updated');
        await revokeGrant(f.entry.id, f.grantsFile);
    }), errCode('grant_required'));
    assert.equal(await readFile(f.file('doc'), 'utf8'), 'before');
});

test('逐项验收必做检查，缺项时构建拒收，编辑保留原件', async () => {
    const f = await fixture();
    await writeFile(f.file('doc'), 'original');
    const required = ['unit', 'row_count'];
    const validated = { ...report(), passed_required_checks: [passedUnit] };
    const build = response => evaluateBuildReport({ ...response, outputs: ['out'] }, { allowed: ['out'], requiredChecks: required });
    const change = stage => writeFile(path.join(stage, 'doc'), 'new');
    await assert.rejects(f.submit(change, { required_checks: required }, validated), /row_count/);
    assert.equal(await readFile(f.file('doc'), 'utf8'), 'original');
    assert.throws(() => build(validated), /row_count/);
    const row = { check: 'row_count', evidence: '输入与输出各 218 行' };
    for (const bad of [[passedUnit, passedUnit], [passedUnit, { ...row, evidence: ' ' }], [passedUnit, { ...row, check: 'other' }]])
        assert.throws(() => build({ ...validated, passed_required_checks: bad }), errCode('build_incomplete'));
    const complete = { ...validated, passed_required_checks: [row, passedUnit] };
    assert.equal(build(complete).status, 'completed');
    assert.equal((await f.submit(change, { required_checks: required }, complete)).status, 'completed');
    assert.equal(await readFile(f.file('doc'), 'utf8'), 'new');
});

test('重放始终复核授权和任务指纹，兼容有原始任务单的旧回执', async () => {
    const f = await fixture(), other = await fixture();
    const key = randomUUID();
    const options = { idempotency_key: key, write_scope: ['a', 'b'] };
    const first = await f.submit(stage => writeFile(path.join(stage, 'a'), 'first'), options);
    const neverRun = () => assert.fail('不可重复执行');
    for (const changes of [{ request: '另一项任务' }, { write_scope: ['a'] }, { effort: 'high' },
        { thread_id: randomUUID() }, { required_checks: ['unit'] }, { user_named_model: 'other' }])
        await assert.rejects(f.submit(neverRun, { ...options, ...changes }), errCode('idempotency_conflict'));
    await assert.rejects(other.submit(neverRun, options), errCode('idempotency_conflict'));
    const file = path.join(auditRoot, 'idempotency', sha256Buffer(key) + '.json');
    const legacy = await json(file);
    delete legacy.request_fingerprint;
    await writeFile(file, JSON.stringify(legacy));
    assert.deepEqual(await f.submit(neverRun, { ...options, write_scope: ['b', 'a'] }), first);
    await assert.rejects(f.submit(neverRun, { ...options, request: '改变需求' }), errCode('idempotency_conflict'));
    await unlink(path.join(first.audit_dir, 'task.json'));
    await assert.rejects(f.submit(neverRun, options), errCode('idempotency_conflict'));
    await revokeGrant(f.entry.id, f.grantsFile);
    await assert.rejects(f.submit(neverRun, options), errCode('grant_required'));
});

test('只读回执保留阻塞项、完整计数及截断标志，原始报告保持完整', async () => {
    const { compactReview } = await import('../dist/prompts.js');
    const finding = { severity: 'nitpick', category: 'logic', issue: 'x', consequence: 'y', minimal_fix: 'z', locations: ['p1'] };
    const small = { verdict: 'solid', executive_summary: 'ok', checked_scope: ['p1'], unchecked_scope: [], strengths: [], findings: [finding] };
    assert.deepEqual(compactReview(small).response, small);
    assert.equal(compactReview(small).truncated, false);
    const blocker = { ...finding, severity: 'blocker', issue: '长'.repeat(500), locations: ['p1', 'p2', 'p3', 'p4'] };
    const full = { ...small, findings: [...Array(10).fill(finding), blocker] };
    const result = compactReview(full);
    assert.equal(result.truncated, true);
    assert.equal(result.total_findings, 11);
    assert.equal(result.response.findings.length, 10);
    assert.equal(result.response.findings[0].severity, 'blocker');
    assert.equal(result.response.findings[0].locations.length, 3);
    assert.ok(result.response.findings[0].issue.endsWith('…'));
    assert.equal(full.findings[10].issue.length, 500);
    assert.equal(full.findings[10].locations.length, 4);
});

test('命令行未传 scope 时提示用法且不创建授权', async () => {
    const f = await fixture();
    const cli = fileURLToPath(new URL('../scripts/grant-edit.mjs', import.meta.url));
    const options = { env: { ...process.env, COAGENT_EDIT_GRANTS_PATH: f.grantsFile }, windowsHide: true };
    const before = await readFile(f.grantsFile, 'utf8');
    await assert.rejects(exec(process.execPath, [cli, 'add', '--workspace', f.workspace], options),
        err => err.code === 1 && err.stderr.includes('--scope'));
    assert.equal(await readFile(f.grantsFile, 'utf8'), before);
});

test('editWorkspace 将目录清理限制在本次写授权内', async () => {
    const f = await fixture(['docs/**', 'narrow/file'], ['delete']);
    for (const dir of ['docs/sub', 'narrow']) {
        await mkdir(f.file(dir), { recursive: true });
        await writeFile(f.file(dir + '/file'), dir);
    }
    const result = await f.submit(async stage => {
        await unlink(path.join(stage, 'docs/sub/file'));
        await unlink(path.join(stage, 'narrow/file'));
    });
    await missing(f.file('docs/sub'));
    assert.deepEqual(await readdir(f.file('narrow')), []);
    await rollbackFromManifest(result.rollback_manifest_path);
    assert.equal(await readFile(f.file('docs/sub/file'), 'utf8'), 'docs/sub');
});

async function snapshotFixture() {
    const dir = await mkdtemp(path.join(root, 'snapshot-'));
    const workspace = path.join(dir, 'workspace');
    await mkdir(workspace);
    const options = { workspace, manifestPath: path.join(dir, 'manifest.json'), backupDir: path.join(dir, 'saved'), runId: 'snapshot' };
    return { dir, options, file: rel => path.join(workspace, rel), progress: options.manifestPath + '.progress.ndjson' };
}

test('216 项混合写回与回滚逐项核对字节、顺序和清单字段', async () => {
    const { dir, options, file, progress } = await snapshotFixture();
    const changes = [];
    for (let i = 0; i < 216; i++) {
        const op = ['create', 'modify', 'delete'][i % 3], relPath = 'file-' + i;
        const old = 'before-' + i, now = 'after-' + i, tempFile = path.join(dir, 'stage-' + i);
        if (op !== 'create') await writeFile(file(relPath), old);
        if (op !== 'delete') await writeFile(tempFile, now);
        changes.push({ op, relPath, tempFile, expectedBeforeSha256: op === 'create' ? null : sha256Buffer(old),
            expectedAfterSha256: op === 'delete' ? null : sha256Buffer(now) });
    }
    const applied = await createSnapshotAndApply({ ...options, changes });
    const m = await json(options.manifestPath);
    assert.deepEqual(m, JSON.parse(JSON.stringify(applied)));
    assert.equal(m.version, 1);
    assert.equal(m.status, 'applied');
    assert.equal(m.run_id, options.runId);
    assert.equal(m.workspace, await realpath(options.workspace));
    assert.equal(m.backupDir, options.backupDir);
    assert.equal(typeof m.git.is_git, 'boolean');
    assert.deepEqual(m.created_dirs, []);
    assert.equal(m.entries.length, changes.length);
    for (const [i, c] of changes.entries()) {
        const e = m.entries[i];
        assert.equal(e.relPath, c.relPath);
        assert.equal(e.op, c.op);
        assert.equal(e.beforeSha256, c.expectedBeforeSha256);
        assert.equal(e.intendedSha256, c.expectedAfterSha256);
        assert.equal(e.afterSha256, c.expectedAfterSha256);
        assert.equal(e.applying, false);
        assert.equal(e.applied, true);
        assert.equal(e.backup, c.op === 'create' ? null : i + '.bin');
        if (e.backup) assert.equal(await readFile(path.join(m.backupDir, e.backup), 'utf8'), 'before-' + i);
        if (c.op === 'delete') await missing(file(c.relPath));
        else assert.equal(await readFile(file(c.relPath), 'utf8'), 'after-' + i);
    }
    await missing(progress);
    const restored = await rollbackFromManifest(options.manifestPath);
    assert.equal(restored.rolled_back, changes.length);
    assert.equal(restored.status, 'rolled_back');
    const final = await json(options.manifestPath);
    assert.equal(final.status, restored.status);
    assert.ok(final.entries.every(e => e.rollback_status === 'rolled_back'));
    for (const [i, c] of changes.entries()) {
        if (c.op === 'create') await missing(file(c.relPath));
        else assert.equal(await readFile(file(c.relPath), 'utf8'), 'before-' + i);
    }
    await missing(progress);
});

test('回放已写回和写回中记录，忽略截断尾行，恢复中再次中断仍可续办', async () => {
    const { dir, options, file, progress } = await snapshotFixture();
    const tempFile = path.join(dir, 'stage');
    await writeFile(tempFile, 'new');
    const changes = ['a', 'b', 'c'].map(relPath => ({ op: 'modify', relPath, tempFile }));
    for (const { relPath } of changes) await writeFile(file(relPath), 'old');
    const m = await createSnapshotAndApply({ ...options, changes });
    m.status = 'prepared';
    for (const e of m.entries) {
        e.applied = false;
        delete e.applying;
        delete e.afterSha256;
    }
    await writeFile(options.manifestPath, JSON.stringify(m));
    await writeFile(progress, '{"phase":"apply","i":0,"s":"applying"}\n{"phase":"apply","i":0,"s":"applied"}\n' +
        '{"phase":"apply","i":1,"s":"applying"}\n{"phase":"apply","i":2,"s":"applying"}\n{"phase":"apply","i":2,');
    await writeFile(file('c'), 'old'); // Intent logged before publishing the target.
    const backup = path.join(options.backupDir, '0.bin');
    await writeFile(backup, 'corrupt');
    await assert.rejects(rollbackFromManifest(options.manifestPath), /备份哈希/);
    assert.equal((await json(options.manifestPath)).status, 'prepared');
    assert.equal(await readFile(file('b'), 'utf8'), 'old');
    const records = (await readFile(progress, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
    assert.ok(records.some(r => r.phase === 'restore' && r.i === 1 && r.s === 'rolled_back'));
    await writeFile(file('b'), 'user edit after restore');
    await writeFile(backup, 'old');
    assert.equal((await rollbackFromManifest(options.manifestPath)).rolled_back, 3);
    assert.equal(await readFile(file('a'), 'utf8'), 'old');
    assert.equal(await readFile(file('b'), 'utf8'), 'user edit after restore');
    await missing(progress);
});

test('旧版 v1 无日志时根据 applying 意图恢复并保留冲突', async () => {
    const { dir, options, file, progress } = await snapshotFixture();
    const tempFile = path.join(dir, 'stage');
    await writeFile(tempFile, 'new');
    await writeFile(file('a'), 'old');
    const m = await createSnapshotAndApply({ ...options, changes: [
        { op: 'modify', relPath: 'a', tempFile }, { op: 'create', relPath: 'b', tempFile }] });
    m.status = 'prepared';
    Object.assign(m.entries[0], { applying: true, applied: false });
    delete m.entries[0].afterSha256;
    await writeFile(options.manifestPath, JSON.stringify(m));
    await missing(progress);
    await writeFile(file('b'), 'user edit');
    const restored = await rollbackFromManifest(options.manifestPath);
    assert.equal(restored.rolled_back, 1);
    assert.deepEqual(restored.conflicts, ['b']);
    assert.equal(await readFile(file('a'), 'utf8'), 'old');
    assert.equal(await readFile(file('b'), 'utf8'), 'user edit');
    await missing(progress);
});

test('跨目录移动后清理空目录、遵守授权边界并在回滚时重建', async () => {
    const { dir, options, file, progress } = await snapshotFixture();
    const sources = ['docs/sub/deep/move', 'docs/sub/deep/second', 'docs/nonempty/delete', 'single/delete'];
    for (const rel of sources) {
        await mkdir(path.dirname(file(rel)), { recursive: true });
        await writeFile(file(rel), rel);
    }
    await writeFile(file('docs/nonempty/keep'), 'keep');
    const tempFile = path.join(dir, 'stage');
    await writeFile(tempFile, sources[0]);
    const changes = sources.map(relPath => ({ relPath, op: 'delete' }));
    changes.push({ relPath: 'new/dest', op: 'create', tempFile });
    await createSnapshotAndApply({ ...options, changes, writeScope: ['docs/', 'single/delete', 'new/dest'] });
    await missing(file('docs/sub'));
    assert.deepEqual(await readdir(file('docs/nonempty')), ['keep']);
    assert.deepEqual(await readdir(file('single')), []);
    assert.equal(await readFile(file('new/dest'), 'utf8'), sources[0]);
    assert.equal((await rollbackFromManifest(options.manifestPath)).rolled_back, changes.length);
    for (const rel of sources) assert.equal(await readFile(file(rel), 'utf8'), rel);
    await missing(file('new'));
    await missing(progress);

    const empty = await snapshotFixture();
    await mkdir(empty.file('only'));
    await writeFile(empty.file('only/file'), 'data');
    await createSnapshotAndApply({ ...empty.options, changes: [{ relPath: 'only/file', op: 'delete' }], writeScope: ['**'] });
    assert.deepEqual(await readdir(empty.options.workspace), []);
    await rollbackFromManifest(empty.options.manifestPath);
    assert.equal(await readFile(empty.file('only/file'), 'utf8'), 'data');
});
