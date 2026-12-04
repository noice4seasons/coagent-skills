import path from 'node:path';
import { auditRoot, finishRun, newRun, saveJson } from './audit-log.js';
import { authorizeEditRequest, checkRelative, grantsPath, inTree, scopeMatcher } from './edit-grants.js';
import { applyFileMoves } from './snapshot-rollback.js';
import { backupDirFor } from './storage.js';
import { RunError } from './codex-runner.js';

export async function moveFiles(input, signal, options = {}) {
    if (!input.user_approved || !input.moves?.length) throw new RunError('approval_required', '移动需要已确认的映射清单');
    const req = {workspace:input.workspace, write_scope:input.write_scope, allowed_operations:['move'], allow_network:false};
    const grant = await authorizeEditRequest(req, options);
    const match = scopeMatcher(grant.write_scope);
    const reserved = [auditRoot, options.grantsFile ?? grantsPath(), (options.grantsFile ?? grantsPath()) + '.lock',
        process.env.COAGENT_CACHE_ROOT, process.env.COAGENT_STAGE_ROOT, process.env.COAGENT_BACKUP_ROOT].filter(Boolean).map(p=>path.resolve(p));
    for (const pair of input.moves) for (const name of [pair.from, pair.to]) {
        const rel = checkRelative(name), file = path.join(grant.workspace, rel);
        if (!match(rel) || reserved.some(p => inTree(p,file) || inTree(file,p)))
            throw new RunError('scope_violation', '移动超出授权范围或包含管理文件：' + rel);
    }
    signal?.throwIfAborted();
    const run = await newRun(), manifestPath = path.join(run.folder, 'rollback-manifest.json');
    try {
        await saveJson(path.join(run.folder,'task.json'), {...input,tool:'coagent_move_files'});
        const authorize = async () => {
            const now = await authorizeEditRequest(req,options);
            if (now.grant_id !== grant.grant_id || now.max_file_bytes !== grant.max_file_bytes)
                throw new RunError('grant_required','移动授权已改变');
        };
        await applyFileMoves({workspace:grant.workspace,moves:input.moves,manifestPath,backupDir:backupDirFor(run),
            writeScope:grant.write_scope,maxFileBytes:grant.max_file_bytes,runId:run.run_id,metrics:run.metrics,authorize,signal});
        const result = {status:'completed',run_id:run.run_id,moved_files:input.moves.length,rollback_manifest_path:manifestPath};
        await saveJson(path.join(run.folder,'result.json'),result);
        return result;
    } catch(e) {
        await saveJson(path.join(run.folder,'error.json'),{code:e.code ?? 'move_failed',message:e.message}).catch(()=>{});
        throw Object.assign(e,{audit_dir:run.folder});
    } finally { await finishRun(run); }
}
