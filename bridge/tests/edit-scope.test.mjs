import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
const parent = await realpath(await mkdtemp(path.join(tmpdir(),'coagent-scope-input-')));
process.env.COAGENT_AUDIT_ROOT = path.join(parent,'audit');
after(() => rm(parent,{force:true, recursive:true}));
const { collectScopeFiles, previewEditScope, editWorkspace } = await import('../dist/edit.js');
const { addGrant } = await import('../dist/edit-grants.js');
const report = {status:'completed', summary:'ok', checks:[],commands_run:[],intended_changes:[]};
async function fixture() {
    const dir = await mkdtemp(path.join(parent,'case-')), root=path.join(dir,'source'), grantsFile=path.join(dir,'grants.json');
    await mkdir(path.join(root,'sample','deep'),{recursive:true});
    const make = async (rel,t='data') => {const p=path.join(root,rel); await mkdir(path.dirname(p),{recursive:true});await writeFile(p,t);};
    const ops=['create','modify','delete','run_checks'];
    await addGrant({workspace:root,id:'f',write_scope:['sample/'],allowed_operations:ops},grantsFile);
    const req={workspace:root,write_scope:['sample/'],allowed_operations:ops,read_scope:['ref/'],request:'edit', user_approved:true, user_named_model:'fixture'};
    const submit=(input,modify)=>editWorkspace({...req,...input},undefined,{grantsFile,locateCodex:async()=>'offline',
        runCodex:async(_cmd,args,stage) => { await modify(stage); await writeFile(args[args.indexOf('-o')+1],JSON.stringify(report)); return randomUUID(); }});
    return {root, grantsFile, make, req, submit};
}
test('exact files use direct lookups, static prefixes avoid unrelated directories and wildcard semantics are retained', async()=>{
    const f=await fixture(); await f.make('sample/deep/Alpha.js'); await f.make('sample/deep/other.md'); await f.make('sample/top.js');
    await f.make('unrelated/deeper/keep.txt'); await f.make('sample/node_modules/a.js');
    const stats={}; assert.deepEqual(await collectScopeFiles(f.root,['sample/deep/Alpha.js'],{stats}),['sample/deep/Alpha.js']);
    assert.equal(stats.directories_listed,0);
    assert.deepEqual(await collectScopeFiles(f.root,['SAMPLE/deep/alpha.JS']),['sample/deep/Alpha.js']);
    assert.deepEqual(await collectScopeFiles(f.root,['sample/**/*.js','sample/deep/'],{stats}),
        ['sample/deep/Alpha.js','sample/deep/other.md','sample/top.js']);
    assert.equal(stats.directories_listed,2);
    assert.deepEqual(await collectScopeFiles(f.root,['sample/*.js']),['sample/top.js']);
    assert.deepEqual(await collectScopeFiles(f.root,['sample/deep']),[]);
});
test('preview shares edit selection, auto-includes native sources and existing exact targets without invoking a model', async()=>{
    const f=await fixture(); await f.make('sample/current.txt'); await f.make('sample/deep/omit.txt');
    await f.make('ref/input.txt','input'); await f.make('ref/test.js','test');
    const req={...f.req,stage_files:['ref/input.txt'],native_checks:[{kind:'node_test',file:'ref/test.js'}],write_scope:['sample/','sample/current.txt']};
    const got=await previewEditScope(req,undefined,{grantsFile:f.grantsFile});
    assert.deepEqual(got.sample_files,['ref/input.txt','ref/test.js','sample/current.txt']);
    assert.equal(got.file_count,3);assert.equal(got.total_bytes,13);assert.equal(got.largest_file_bytes,5);
    assert.equal(got.directories_listed,0); assert.equal(got.mode,'stage_files');
    const full=await previewEditScope(f.req,undefined,{grantsFile:f.grantsFile});assert.equal(full.file_count,4);
    await assert.rejects(previewEditScope({...req,stage_files:['unrelated/secret.txt']},undefined,{grantsFile:f.grantsFile}),/超出/);
    await assert.rejects(previewEditScope({...req,stage_files:['ref/absent']},undefined,{grantsFile:f.grantsFile}),/缺失/);
    await assert.rejects(previewEditScope({...req,stage_files:['ref/*']},undefined,{grantsFile:f.grantsFile}),/无效/);
    await assert.rejects(previewEditScope({...req,write_scope:['**']},undefined,{grantsFile:f.grantsFile}),/授权/);
});
test('sparse edits preserve unstaged originals and reject collisions; changing inputs changes idempotency', async()=>{
    const f=await fixture(); await f.make('sample/include.txt'); await f.make('sample/keep.txt'); await f.make('ref/extra.txt');
    const opts={stage_files:['sample/include.txt'],idempotency_key:randomUUID()};
    await f.submit(opts,async stage=>{
        assert.deepEqual(await readdir(path.join(stage,'sample')),['include.txt']);
        await writeFile(path.join(stage,'sample/include.txt'),'changed');
    });
    assert.equal(await readFile(path.join(f.root,'sample/keep.txt'),'utf8'),'data');
    await f.submit(opts,()=>assert.fail('same request was resubmitted'));
    await assert.rejects(f.submit({...opts,stage_files:['sample/include.txt','ref/extra.txt']},()=>assert.fail()),e=>e.code==='idempotency_conflict');
    await assert.rejects(f.submit({stage_files:['sample/include.txt']},stage=>writeFile(path.join(stage,'sample/keep.txt'),'overwritten')),
        e=>e.code==='concurrent_conflict');
    assert.equal(await readFile(path.join(f.root,'sample/keep.txt'),'utf8'),'data');
});
test('selected junctions are never followed; exact other files never enumerate the junction',async()=>{
    const f=await fixture();await f.make('sample/keep.txt');
    const ext=await mkdtemp(path.join(parent,'outside-')); await writeFile(path.join(ext,'secret.txt'),'private');
    await symlink(ext,path.join(f.root,'sample/link'),process.platform==='win32'?'junction':'dir');
    const stats={}; const files=await collectScopeFiles(f.root,['sample/keep.txt'],{stats});
    assert.equal(files.length,1);assert.equal(stats.directories_listed,0);
    await assert.rejects(collectScopeFiles(f.root,['sample/link/secret.txt']),/符号链接|Junction/);
    await assert.rejects(collectScopeFiles(f.root,['sample/link/*.txt']),/符号链接|Junction/);
});
