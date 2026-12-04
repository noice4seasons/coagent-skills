import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import io from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec=promisify(execFile), base=await io.realpath(process.env.COAGENT_TEST_TEMP || tmpdir());
const root=await io.mkdtemp(path.join(base,'coagent-postimage-test-'));
process.env.COAGENT_AUDIT_ROOT=path.join(root,'audit');
process.env.COAGENT_STAGE_ROOT=path.join(root,'stages');
process.env.COAGENT_BACKUP_ROOT=path.join(root,'backups');
delete process.env.COAGENT_CACHE_ROOT;
const originalOpen=io.open.bind(io), originalStream=fs.createReadStream.bind(fs);
let reads=[];
io.open=(file,flags,...rest)=>{if(flags==='r' && path.basename(String(file))==='bench.dat') reads.push('open');return originalOpen(file,flags,...rest);};
fs.createReadStream=(file,...rest)=>{if(path.basename(String(file))==='bench.dat') reads.push('stream');return originalStream(file,...rest);};
syncBuiltinESMExports();
after(async()=>{
    io.open=originalOpen;fs.createReadStream=originalStream;syncBuiltinESMExports();
    assert.equal(path.dirname(await io.realpath(root)),base);assert.ok(path.basename(root).startsWith('coagent-postimage-test-'));
    await io.rm(root,{recursive:true,maxRetries:3});
});
const { createSnapshotAndApply, rollbackFromManifest, sha256Buffer }=await import('../dist/snapshot-rollback.js');
const { postimageStore }=await import('../dist/file-io.js');
const { editWorkspace, computeStageDiff }=await import('../dist/edit.js');
const { addGrant }=await import('../dist/edit-grants.js');
const { prepareChecks, verifyChecks }=await import('../dist/native-checks.js');
const missing=f=>assert.rejects(io.stat(f),{code:'ENOENT'});
const readJson=async f=>JSON.parse(await io.readFile(f,'utf8'));
const MiB=1024*1024;
async function fixture() {
    const dir=await io.mkdtemp(path.join(root,'case-')), workspace=path.join(dir,'workspace');
    await io.mkdir(workspace);
    const options={workspace,manifestPath:path.join(dir,'rollback-manifest.json'),backupDir:path.join(dir,'payload'),runId:randomUUID(),metrics:{}};
    const grantsFile=path.join(dir,'grants.json');
    const req={workspace,write_scope:['**'],allowed_operations:['modify','create','run_checks'],user_approved:true,
        user_named_model:'offline',request:'test'};
    await addGrant({...req,id:'test'},grantsFile);
    const submit=(mutate, inputs={}, freezePostimages=true)=>editWorkspace({...req,...inputs},undefined,{grantsFile,freezePostimages,
        locateCodex:async()=>'offline',runCodex:async(_exe,args,stage)=>{
            await mutate(stage);
            await io.writeFile(args[args.indexOf('-o')+1],JSON.stringify({status:'completed',summary:'ok',commands_run:[],checks:[],intended_changes:[]}));
            return randomUUID();
        }});
    return {dir,options,submit,file:rel=>path.join(workspace,rel)};
}
test('无变更保留幂等回滚路径，提交不创建事务目录、进度和备份',async()=>{
    const {options}=await fixture();
    const m=await createSnapshotAndApply({...options,changes:[]});
    assert.equal(m.git.inspected,false); assert.equal(m.kind,'no_changes'); assert.equal(options.metrics.noop,true);
    await missing(path.join(process.env.COAGENT_AUDIT_ROOT,'transactions')); await missing(options.backupDir);
    await missing(options.manifestPath+'.progress.ndjson');
    assert.equal((await rollbackFromManifest(options.manifestPath)).rolled_back,0);
    assert.equal((await rollbackFromManifest(options.manifestPath)).status,'rolled_back');
});
test('同一份4 MiB数据的离线A/B计数：普通修改5次读降至4次，复核和回滚保持',async t=>{
    for(const enabled of [false,true]) {
        const {file,submit}=await fixture(), size=4*MiB;
        const old=Buffer.alloc(size,1), next=Buffer.alloc(size,2);
        await io.writeFile(file('bench.dat'),old); reads=[];
        const result=await submit(stage=>io.writeFile(path.join(stage,'bench.dat'),next),{},enabled);
        const metrics=await readJson(path.join(result.audit_dir,'metrics.json'));
        const byteReads=metrics.input_bytes+metrics.diff_bytes+metrics.backup_bytes+metrics.publish_precondition_bytes+metrics.postimage_reread_bytes;
        assert.equal(reads.length,enabled?4:5);assert.equal(byteReads,reads.length*size);
        assert.equal(metrics.frozen_memory_files,Number(enabled));assert.equal(metrics.postimage_avoided_read_bytes,enabled?size:0);
        assert.deepEqual(await io.readFile(file('bench.dat')),next);
        t.diagnostic(JSON.stringify({cache:enabled,full_reads:reads.length,logical_bytes:byteReads,total_ms:metrics.total_ms}));
        await rollbackFromManifest(result.rollback_manifest_path);
        assert.deepEqual(await io.readFile(file('bench.dat')),old);
    }
});
test('仅保留真实变更；明确新建或尺寸变化可使用剩余总预算，超限和只读路径回退',async()=>{
    const {dir}=await fixture(), stage=path.join(dir,'stage');await io.mkdir(stage);
    const bodies={a:'1234',b:'BBBB',c:'123456',d:'1234567',e:'z',f:'123456'};
    for(const [n,v] of Object.entries(bodies))await io.writeFile(path.join(stage,n),v);
    const before=new Map([['a',sha256Buffer('1234')],['b',sha256Buffer('xxxx')],['d',sha256Buffer('0000000')],['f',sha256Buffer('old')]]);
    const beforeSizes=new Map([['a',4],['b',4],['d',7],['f',3]]);
    const metrics={}, signal=new AbortController().signal;
    const freeze=postimageStore({allow:n=>n!=='e',maxFileBytes:20,signal,metrics,smallLimit:4,memoryLimit:12});
    const diff=await computeStageDiff(stage,before,{beforeSizes,freeze,metrics,signal,maxFileBytes:20});
    assert.deepEqual(diff.modified,['b','d','f']);assert.deepEqual(diff.created,['c','e']);
    assert.ok(metrics.frozen_memory_files>=1 && metrics.frozen_memory_files<5);
    assert.ok(metrics.frozen_memory_bytes<=12);assert.equal(metrics.diff_bytes,28);
    const probe=path.join(dir,'frozen');
    assert.equal(await freeze.write('a',before.get('a'),probe),false);
    assert.equal(await freeze.write('d',sha256Buffer(bodies.d),probe),false);
    assert.equal(await freeze.write('e',sha256Buffer(bodies.e),probe),false);
    await missing(probe);
});
test('独立表格验收和写回绑定同一后像；stage 后续改写不能改变发布内容、正常回滚',async()=>{
    const {dir,file,options}=await fixture(), stage=path.join(dir,'stage');await io.mkdir(stage);
    const src='id\n1\n2\n', old='id\n4\n5\n', done='id\n2\n1\n';
    await io.writeFile(file('source.csv'),src);await io.writeFile(file('out.csv'),old);
    await io.writeFile(path.join(stage,'source.csv'),src);await io.writeFile(path.join(stage,'out.csv'),done);
    const signal=new AbortController().signal,metrics={};
    const before=new Map([['source.csv',sha256Buffer(src)],['out.csv',sha256Buffer(old)]]);
    const plan=await prepareChecks([{kind:'id_set',source:'source.csv',output:'out.csv',source_column:'id'}],
        {stage,hasInput:()=>true,hasOutput:()=>true,sourceHashes:before});
    const verified=await verifyChecks(plan,{stage,workspace:options.workspace,run:{folder:dir},signal});
    const freeze=postimageStore({allow:n=>n==='out.csv',maxFileBytes:1024,metrics,signal});
    const diff=await computeStageDiff(stage,before,{freeze,metrics,signal,verifiedOutputs:verified.hashes});
    assert.equal(diff.changes[0].expectedAfterSha256,verified.hashes.get('out.csv'));
    await io.writeFile(path.join(stage,'out.csv'),'id\n8\n9\n');
    await createSnapshotAndApply({...options,changes:diff.changes,freeze,metrics});
    assert.equal(await io.readFile(file('out.csv'),'utf8'),done);
    await rollbackFromManifest(options.manifestPath);assert.equal(await io.readFile(file('out.csv'),'utf8'),old);
});
test('超出同尺寸缓存阈值的已验收表格复用验收 SHA，发布时重新读取并核对',async()=>{
    const {file,submit}=await fixture(), count=4800, row='x'.repeat(1024);
    const source='id\n'+'s\n'.repeat(count), old='id\n'+(row+'a\n').repeat(count), next='id\n'+(row+'b\n').repeat(count);
    await io.writeFile(file('source.csv'),source);await io.writeFile(file('output.csv'),old);
    const res=await submit(stage=>io.writeFile(path.join(stage,'output.csv'),next),
        {write_scope:['output.csv'],read_scope:['source.csv'],native_checks:[{kind:'row_count',source:'source.csv',output:'output.csv'}]});
    const m=await readJson(path.join(res.audit_dir,'metrics.json'));
    assert.equal(m.verified_diff_files,1);assert.equal(m.verified_diff_bytes,Buffer.byteLength(next));
    assert.equal(m.diff_bytes,Buffer.byteLength(source));assert.equal(m.postimage_reread_bytes,Buffer.byteLength(next));
    assert.equal(m.frozen_memory_files,0);assert.equal(await io.readFile(file('output.csv'),'utf8'),next);
});
test('冻结发布在目标父目录产生文件，保留 Windows 自定义目录访问权限', {skip:process.platform!=='win32'},async()=>{
    const {file,submit}=await fixture();await io.mkdir(file('acl'));
    await exec('icacls',[file('acl'),'/inheritance:d'],{windowsHide:true});
    await io.writeFile(file('acl/reference'),'ref',{mode:0o600});
    const res=await submit(stage=>io.writeFile(path.join(stage,'acl','out'),'new'),{write_scope:['acl/out'],read_scope:['acl/reference']});
    const env={...process.env,ACL_REFERENCE:file('acl/reference'),ACL_NEW:file('acl/out')};
    const script='$s=[System.Security.AccessControl.AccessControlSections]"Owner,Group,Access";' +
        'if([IO.File]::GetAccessControl($env:ACL_REFERENCE).GetSecurityDescriptorSddlForm($s) -ne ' +
        '[IO.File]::GetAccessControl($env:ACL_NEW).GetSecurityDescriptorSddlForm($s)){exit 1}';
    await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{env,windowsHide:true});
    assert.equal((await readJson(path.join(res.audit_dir,'metrics.json'))).frozen_memory_files,1);
    await rollbackFromManifest(res.rollback_manifest_path);await missing(file('acl/out'));
});
test('冻结内存只影响 stage；工作区外部写入仍拒绝整批，不残留发布文件',async()=>{
    const {file,submit}=await fixture();await io.writeFile(file('a'),'old');
    let failure;
    await assert.rejects(submit(async stage=>{await io.writeFile(path.join(stage,'a'),'new');await io.writeFile(file('a'),'external');}),
        e=>{failure=e;return e.code==='concurrent_conflict';});
    assert.equal(await io.readFile(file('a'),'utf8'),'external');
    assert.deepEqual(await io.readdir(path.dirname(file('a'))),['a']);await missing(failure.rollback_manifest_path);
});
test('晚绑定表格在验收后被替换，最终流式核对拒绝写回',async()=>{
    const {dir,file,options}=await fixture(),stage=path.join(dir,'stage');await io.mkdir(stage);
    const old='id\n0\n',ok='id\n1\n',other='id\n2\n';
    for(const [target,bytes] of [[file('out.csv'),old],[file('source.csv'),ok],[path.join(stage,'out.csv'),ok],[path.join(stage,'source.csv'),ok]])await io.writeFile(target,bytes);
    const before=new Map([['out.csv',sha256Buffer(old)],['source.csv',sha256Buffer(ok)]]);
    const signal=new AbortController().signal,metrics={};
    const plan=await prepareChecks([{kind:'id_set',source:'source.csv',output:'out.csv',source_column:'id'}],
        {stage,hasInput:()=>true,hasOutput:()=>true,sourceHashes:before});
    const checked=await verifyChecks(plan,{stage,workspace:options.workspace,run:{folder:dir},signal});
    const diff=await computeStageDiff(stage,before,{metrics,signal,verifiedOutputs:checked.hashes});
    await io.writeFile(path.join(stage,'out.csv'),other);
    await assert.rejects(createSnapshotAndApply({...options,changes:diff.changes}),{code:'concurrent_conflict'});
    assert.equal(metrics.verified_diff_files,1);
    assert.equal(await io.readFile(file('out.csv'),'utf8'),old);
    assert.deepEqual((await io.readdir(options.workspace)).sort(),['out.csv','source.csv']);
});
test('真实 node_test 使用完整的晚期 stage 核对，未启用内存或表格摘要快径', {skip:process.platform!=='win32'},async()=>{
    const {file,submit}=await fixture();
    await io.writeFile(file('check.cjs'),"require('node:assert/strict').equal(require('node:fs').readFileSync('out','utf8'),'new')");
    await io.writeFile(file('out'),'old');
    const res=await submit(stage=>io.writeFile(path.join(stage,'out'),'new'),{read_scope:['check.cjs'],write_scope:['out'],
        allowed_check_commands:['node --test check.cjs'],native_checks:[{kind:'node_test',file:'check.cjs'}]});
    const m=await readJson(path.join(res.audit_dir,'metrics.json'));
    assert.equal(m.frozen_memory_files,0);assert.equal(m.verified_diff_files,0);assert.equal(m.postimage_reread_bytes,3);
    assert.equal((await readJson(res.native_checks_path))[0].exit_code,0);
});
