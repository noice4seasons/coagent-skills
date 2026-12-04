import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const root = await mkdtemp(path.join(tmpdir(),'coagent-local-verify-test-'));
process.env.COAGENT_AUDIT_ROOT = path.join(root,'history');
process.env.COAGENT_STAGE_ROOT = path.join(root,'unused-stage');
process.env.COAGENT_EDIT_GRANTS_PATH = path.join(root,'grants.json');
const workspace = path.join(root,'project');
const {verifyFiles} = await import('../dist/verify-files.js');
const {addGrant} = await import('../dist/edit-grants.js');
const submit = (checks, opts={}) => verifyFiles({workspace, user_approved:true, checks, ...opts});
before(async()=>{
    await mkdir(workspace);
    await writeFile(path.join(workspace,'original.csv'),'id,value\nA,1\nB,2\nA,3\n');
    await writeFile(path.join(workspace,'output.csv'),'id,value\nB,2\nA,3\nB,1\n');
});
after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
test('one local call distinguishes identical sets from different frequencies and retains ordered evidence',async()=>{
    const pair = {source:'original.csv',output:'output.csv'};
    const r=await submit([{...pair,kind:'row_count'}, {...pair,kind:'id_set',source_column:'id'},
        {...pair,kind:'id_multiset',source_column:'id'}]);
    assert.equal(r.status,'failed');assert.equal(r.passed_checks,2);assert.equal(r.failed_checks,1);
    assert.equal(r.checks[0].count_mismatch_count,2);
    const evidence=JSON.parse(await readFile(r.native_checks_path,'utf8'));
    assert.deepEqual(evidence.map(x=>x.passed),[true,true,false]);
    assert.match(evidence[0].source_sha256,/^[a-f0-9]{64}$/);
    const files=await readdir(path.dirname(r.native_checks_path));
    assert.ok(!files.includes('invocation.json'));assert.ok(files.includes('metrics.json'));
    await assert.rejects(readdir(process.env.COAGENT_STAGE_ROOT),{code:'ENOENT'});
    await writeFile(path.join(workspace,'output.csv'),'id,value\nB,2\nA,3\nA,1\n');
    const ok=await submit([{...pair,kind:'id_multiset',source_column:'id'}]);
    assert.equal(ok.status,'completed');assert.equal(ok.checks[0].passed,true);
});
test('requires declared relative filenames and approval, and records a missing file',async()=>{
    await assert.rejects(submit([{kind:'row_count',source:'../outside.csv',output:'output.csv'}]));
    await assert.rejects(submit([{kind:'row_count',source:'original.csv',output:'output.csv'}],{user_approved:false}),e=>e.code==='approval_required');
    const no=await submit([{kind:'row_count',source:'no.csv',output:'output.csv'}]);
    assert.equal(no.status,'failed');assert.match(no.checks[0].error,/ENOENT/);
});
test('only a registered test command runs, using the offline read-only sandbox',async()=>{
    await writeFile(path.join(workspace,'sanity.cjs'),"require('node:test').test('fixture',()=>require('node:assert/strict').equal(1,1));");
    const check=[{kind:'node_test',file:'sanity.cjs'}];
    const denied=await submit(check);assert.equal(denied.status,'failed');assert.match(denied.checks[0].error,/授权/);
    await addGrant({workspace,id:'scoped',write_scope:['sanity.cjs'],allowed_operations:['run_checks'],
        allowed_check_commands:['node --test sanity.cjs']});
    const ok=await submit(check);assert.equal(ok.status,'completed',JSON.stringify(ok.checks));
    assert.equal(ok.checks[0].exit_code,0);assert.match(ok.checks[0].test_sha256_before,/^[a-f0-9]{64}$/);
    assert.deepEqual((await readdir(workspace)).sort(),['original.csv','output.csv','sanity.cjs']);
});
test('build reuses the digest of copied input bytes and detects changes before publishing the verified output', async () => {
    const {build}=await import('../dist/build.js');
    for (const changeSource of [false,true]) {
        const testRoot=await mkdtemp(path.join(root,'build-'));
        const ws=path.join(testRoot,'source'),out=path.join(testRoot,'publish');
        await mkdir(ws);await writeFile(path.join(ws,'raw.csv'),'id\n01\n02\n');
        const input={workspace:ws,output_dir:out,request:'offline validation',user_approved:true,
            files:['raw.csv'],allowed_outputs:['verified.csv'],effort:'low',
            native_checks:[{kind:'id_multiset',source:'raw.csv',output:'verified.csv',source_column:'id'}]};
        const answer=await build(input,new AbortController().signal,{locateCodex:async()=>'offline',
            runCodex:async(_exe,args,stage)=>{
                const data=await readFile(path.join(stage,'input','raw.csv'));
                await writeFile(path.join(stage,'output','verified.csv'),data);
                if(changeSource) await writeFile(path.join(ws,'raw.csv'),'id\n01\n03\n');
                await writeFile(args[args.indexOf('-o')+1],JSON.stringify({status:'completed',summary:'ok',
                    commands_run:['fixture'],checks:['fixture'],outputs:['verified.csv']}));
                return randomUUID();
            }});
        const r=JSON.parse(answer.content[0].text);
        assert.equal(!!answer.isError,changeSource);
        const metrics=JSON.parse(await readFile(path.join(path.dirname(r.response_path),'metrics.json'),'utf8'));
        assert.equal(metrics.input_hashes_during_copy,1);
        if(changeSource){assert.equal(r.code,'native_check_failed');await assert.rejects(readFile(path.join(out,'verified.csv')),{code:'ENOENT'});}
        else assert.equal(await readFile(path.join(out,'verified.csv'),'utf8'),'id\n01\n02\n');
    }
});
