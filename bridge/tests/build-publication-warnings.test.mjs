import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after,test } from 'node:test';

const root=await realpath(await mkdtemp(path.join(tmpdir(),'coagent-publication-')));
process.env.COAGENT_AUDIT_ROOT=path.join(root,'audit');
process.env.COAGENT_STAGE_ROOT=path.join(root,'stages');
after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
const {build}=await import('../dist/build.js');
const {publish}=await import('../dist/isolator.js');
async function attempt({outputs,blockReceipt=false,cleanupFailure=false,deferred=false}){
    const dir=await mkdtemp(path.join(root,'run-')), workspace=path.join(dir,'project'), dest=path.join(dir,'published');
    await mkdir(workspace);
    const input={workspace,output_dir:dest,request:'fixture',user_approved:true,effort:'low',files:[],
        allowed_outputs:outputs,deferred_local_checks:deferred?['host']:[]};
    const answer=await build(input,new AbortController().signal,{
        locateCodex:async()=>'offline',
        ...(cleanupFailure && {removePublishBuffer:async()=>{throw Error('fixture cleanup error');}}),
        runCodex:async(_cli,args,stage)=>{
            const response=args[args.indexOf('-o')+1];
            if (blockReceipt) await mkdir(path.join(path.dirname(response),'result.json'));
            for(const name of outputs) await writeFile(path.join(stage,'output',name),'data-'+name);
            await writeFile(response,JSON.stringify({status:deferred?'partial_completed':'completed',summary:'ok',
                outputs,commands_run:['fixture'],checks:['ok'],
                ...(deferred && {deferred_checks_report:[{check:'host',status:'deferred',reason:'host only',
                    local_verification:'inspect',owner:'caller'}]})}));
            return randomUUID();
        }
    });
    assert.ok(!answer.isError);
    return {r:JSON.parse(answer.content[0].text),dest};
}
test('failed result receipt after complete publication keeps successful state and full list',async()=>{
    const outputs=Array.from({length:12},(_,i)=>i+'.txt');
    const {r,dest}=await attempt({outputs,blockReceipt:true});
    assert.equal(r.status,'completed'); assert.equal(r.do_not_retry,true);
    assert.equal(r.publication_warnings[0].code,'result_record_failed');
    assert.deepEqual(r.published,outputs.map(n=>path.join(dest,n)));
    for(const n of outputs) assert.equal(await readFile(path.join(dest,n),'utf8'),'data-'+n);
    await assert.rejects(stat(path.join(path.dirname(r.response_path),'error.json')),{code:'ENOENT'});
});
test('buffer cleanup failure keeps partial completion, local checks and published names on disk and in the reply',async()=>{
    const {r,dest}=await attempt({outputs:['a.txt'],cleanupFailure:true,deferred:true});
    assert.equal(r.status,'partial_completed');assert.deepEqual(r.remaining_local_checks,['host']);
    assert.equal(r.do_not_retry,true); assert.deepEqual(r.published,[path.join(dest,'a.txt')]);
    const [w]=r.publication_warnings;assert.equal(w.code,'publish_buffer_cleanup_failed');
    assert.equal(path.dirname(w.path),dest);assert.ok((await stat(w.path)).isDirectory());
    assert.equal(await readFile(r.published[0],'utf8'),'data-a.txt');
    const receipt=JSON.parse(await readFile(path.join(path.dirname(r.response_path),'result.json'),'utf8'));
    assert.equal(receipt.status,r.status);assert.deepEqual(receipt.publication_warnings,r.publication_warnings);
});
test('a commit failure rolls back already linked files even when buffer cleanup also fails',async()=>{
    const dir=await mkdtemp(path.join(root,'fail-')), stage=path.join(dir,'stage'), dest=path.join(dir,'out');
    await mkdir(path.join(stage,'output'),{recursive:true});
    for(const n of ['a','b']) await writeFile(path.join(stage,'output',n),'bytes');
    const warnings=[];
    await assert.rejects(publish(stage,dest,['a','b'],async(s,d)=>{
        if(path.basename(d)==='b') throw Object.assign(Error('fixture commit failure'),{code:'EIO'});
        await link(s,d);
    },undefined,undefined,{warnings,removeBuffer:async()=>{throw Error('fixture cleanup error');}}),/fixture commit failure/);
    assert.deepEqual(warnings,[]);
    for(const n of ['a','b']) await assert.rejects(stat(path.join(dest,n)),{code:'ENOENT'});
});
