import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { addGrant, authorizeEditRequest } from '../dist/edit-grants.js';

const root = await mkdtemp(path.join(tmpdir(), 'coagent-grant-path-'));
const longPath = path.join(await realpath(root), 'Research Project With Long Name');
const sibling = longPath + ' Extra';
const store = path.join(root, 'grant.json');
await Promise.all([mkdir(path.join(longPath, 'module'), {recursive:true}), mkdir(sibling)]);
after(() => rm(root, { recursive:true, force:true }));
const grant = (workspace, id='one') => ({workspace, id, write_scope:['module/example.txt'], allowed_operations:['modify']});
const req = (workspace, scope='module/example.txt', op='modify') => ({
    workspace, write_scope:[scope], allowed_operations:[op]
});
const authorize = request => authorizeEditRequest(request, {grantsFile:store});
const denied = e => e.code === 'grant_required';

test('8.3 alias and full name identify the same workspace, without broadening file or operation scope',
    {skip:process.platform !== 'win32'}, async t => {
    const {stdout} = await promisify(execFile)(process.env.ComSpec || 'cmd.exe',
        ['/d','/q','/u','/c','for %A in ("%COAGENT_TEST_GRANT_DIR%") do @echo %~sA'],
        {env:{...process.env, COAGENT_TEST_GRANT_DIR:longPath}, encoding:'utf16le', windowsHide:true, windowsVerbatimArguments:true});
    const short = stdout.trim();
    if (short.toLowerCase() === longPath.toLowerCase()) return t.skip('The fixture volume has no 8.3 alias');
    assert.equal(await realpath(short), longPath);
    const entry = await addGrant(grant(short),store);
    assert.equal(entry.workspace,longPath);
    assert.equal(JSON.parse(await readFile(store,'utf8')).grants[0].workspace,longPath);
    for (const legacy of [false,true]) {
        if (legacy) await writeFile(store, JSON.stringify({version:1, grants:[grant(short)]}));
        for (const spelling of [longPath,short]) {
            assert.equal((await authorize(req(spelling))).grant_id, 'one');
            assert.equal((await authorize(req(path.join(spelling,'module'),'example.txt'))).grant_id, 'one');
            await assert.rejects(authorize(req(spelling,'module/other.txt')),denied);
            await assert.rejects(authorize(req(spelling,'module/example.txt','delete')),denied);
        }
        await assert.rejects(authorize(req(sibling)),denied);
    }
});

test('junction and symlink workspaces are rejected before resolving their target', async () => {
    const link = path.join(root, 'redirect');
    await symlink(longPath,link,process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(addGrant(grant(link,'link'), store),e=>e.code==='scope_violation');
    await assert.rejects(authorize(req(link)),denied);
    assert.equal(await realpath(link),longPath);
});
