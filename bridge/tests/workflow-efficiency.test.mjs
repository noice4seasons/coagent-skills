import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, readFile, lstat, rm, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
const root = await mkdtemp(path.join(tmpdir(),'coagent-efficiency-test-'));
process.env.COAGENT_STAGE_ROOT=path.join(root,'stage');
process.env.COAGENT_AUDIT_ROOT=path.join(root,'history');
process.env.COAGENT_BACKUP_ROOT=path.join(root,'backups');
process.env.COAGENT_CACHE_ROOT=path.join(root,'managed-cache');
const {build,evaluateChecks}=await import('../dist/build.js');
const {preflightChecks}=await import('../dist/check-preflight.js');
const {moveFiles}=await import('../dist/move.js');
const {addGrant}=await import('../dist/edit-grants.js');
const {execute}=await import('../dist/codex-runner.js');
const {names}=await import('../dist/isolator.js');
const workspace=path.join(root,'project');
before(async()=>{await mkdir(workspace);await writeFile(path.join(workspace,'input.txt'),'source');});
after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
const signal=()=>new AbortController().signal;
const deferred={check:'desktop',status:'deferred',reason:'host only',local_verification:'open file',owner:'Neon'};
test('status is derived from evidence; failed, unapproved and unevidenced checks stay blocked',()=>{
    const base={status:'completed',deferred_checks_report:[deferred],passed_required_checks:[{check:'unit',evidence:'ran 2 checks'}]};
    assert.deepEqual(evaluateChecks(base,['desktop'],'bad',['unit']),{status:'partial_completed',remaining_local_checks:['desktop'],requires_local_verification:true});
    for(const response of [{...base,failed_required_checks:['unit']},{...base,passed_required_checks:[]},
        {...base,deferred_checks_report:[{...deferred,owner:' '}]},{...base,deferred_checks_report:[{...deferred,check:'other'}]}])
        assert.throws(()=>evaluateChecks(response,['desktop'],'bad',['unit']));
});
test('file and directory conflicts are detected in either order without a quadratic scan',()=>{
    for (const items of [['a','A/b'],['x/Y','x'],['D','d']]) assert.throws(()=>names(items));
    assert.equal(names(Array.from({length:12000},(_,i)=>'path/'+i+'.txt')).length,12000);
});
test('an unavailable declared test dependency fails before model execution and cleans its isolated input',async()=>{
    const input={workspace,output_dir:path.join(root,'published'),files:['input.txt'],allowed_outputs:['x.txt'],
        request:'test',effort:'low',user_approved:true,required_checks:['unit'],check_prerequisites:[{check:'unit',node_packages:['zod']}]};
    let called=0;
    const reply=await build(input,signal(),{locateCodex:async()=>{called++;throw Error('should not run')}});
    const error=JSON.parse(reply.content[0].text);
    assert.equal(error.code,'check_preflight_failed');assert.equal(called,0);
    assert.equal(error.staging_cleaned,true);await assert.rejects(lstat(error.staging_dir),{code:'ENOENT'});
    assert.ok((await readFile(path.join(error.audit_dir,'metrics.json'),'utf8')).includes('total_ms'));
    await preflightChecks({required_checks:['unit'],check_prerequisites:[{check:'unit',files:['input.txt']}]},workspace);
});
test('successful publication and cancellation both release the build lease',async()=>{
    for(const cancel of [false,true]){
        const output_dir=path.join(root,randomUUID()), controller=new AbortController();
        const reply=await build({workspace,output_dir,files:['input.txt'],allowed_outputs:['x.txt'],request:'fixture',effort:'low',user_approved:true},controller.signal,{
            locateCodex:async()=>'offline',runCodex:async(_exe,args,stage,_prompt,signal)=>{
                if(cancel){controller.abort();signal.throwIfAborted();}
                await writeFile(path.join(stage,'output','x.txt'),'ok');
                await writeFile(args[args.indexOf('-o')+1],JSON.stringify({status:'completed',summary:'ok',outputs:['x.txt'],commands_run:['fixture'],checks:['fixture']}));
                return randomUUID();
            }});
        const receipt=JSON.parse(reply.content[0].text);
        assert.equal(!!reply.isError,cancel,JSON.stringify(receipt)); assert.ok(receipt.staging_cleaned);
        await assert.rejects(lstat(receipt.staging_dir),{code:'ENOENT'});
        if(!cancel)assert.equal(await readFile(path.join(output_dir,'x.txt'),'utf8'),'ok');
    }
});
test('deterministic move tool requires move grant on both endpoints; success needs no model or snapshot bytes',async()=>{
    const file=path.join(workspace,'before.txt'), target=path.join(workspace,'after.txt');
    await writeFile(file,'contents');const grantsFile=path.join(root,'grants.json');
    const input={workspace,write_scope:['before.txt','after.txt'],user_approved:true,moves:[{from:'before.txt',to:'after.txt'}]};
    await assert.rejects(moveFiles(input,signal(),{grantsFile}),e=>e.code==='grant_required');
    await addGrant({id:'move',workspace,write_scope:input.write_scope,allowed_operations:['move']},grantsFile);
    await assert.rejects(moveFiles({...input,moves:[{from:'before.txt',to:'other.txt'}]},signal(),{grantsFile}));
    const r=await moveFiles(input,signal(),{grantsFile});
    assert.equal(r.moved_files,1);assert.equal(await readFile(target,'utf8'),'contents');
    await assert.rejects(lstat(file),{code:'ENOENT'});
});
test('CLI scratch is isolated from global TEMP, removed after a successful child',async()=>{
    const probe=path.join(root,'probe.json');
    const code="require('fs').writeFileSync(process.argv[1],JSON.stringify({tmp:process.env.TEMP})); console.log(JSON.stringify({type:'thread.started',thread_id:'ok'}))";
    assert.equal(await execute(process.execPath,['-e',code,probe],workspace,'',signal()),'ok');
    const scratch=JSON.parse(await readFile(probe,'utf8')).tmp;
    assert.equal(await realpath(path.dirname(scratch)),await realpath(process.env.COAGENT_STAGE_ROOT));
    await assert.rejects(lstat(scratch),{code:'ENOENT'});
});
