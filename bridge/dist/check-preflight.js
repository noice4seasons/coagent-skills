import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { z } from 'zod';
import { checkRelative, assertPlainPath } from './edit-grants.js';
import { RunError } from './codex-runner.js';

// Dependencies are explicit per check. A project can have npm dependencies yet
// run a particular test using only built-ins; its package.json alone proves little.
export const checkPrerequisites = z.array(z.strictObject({
    check: z.string().min(1),
    cwd: z.string().min(1).optional(),
    files: z.array(z.string().min(1)).optional(),
    node_packages: z.array(z.string().regex(/^(?:@[a-zA-Z0-9_-][\w.-]*\/)?[a-zA-Z0-9_-][\w.-]*$/)).optional()
})).optional();

export async function preflightChecks(input, root) {
    root = path.resolve(root);
    for (const entry of checkPrerequisites.parse(input.check_prerequisites) ?? []) {
        if (!input.required_checks?.includes(entry.check))
            throw new RunError('check_preflight_failed', '依赖声明须对应本轮必做项：' + entry.check);
        const cwd = entry.cwd && entry.cwd !== '.' ? path.join(root, checkRelative(entry.cwd)) : root;
        for (const file of entry.files ?? []) {
            const name = path.join(cwd, checkRelative(file));
            await assertPlainPath(name, true);
            if (!(await lstat(name).catch(e => { if (e.code !== 'ENOENT') throw e; }))?.isFile())
                throw new RunError('check_preflight_failed', '隔离副本缺少 ' + entry.check + ' 所需文件：' + file);
        }
        for (const pkg of entry.node_packages ?? []) {
            let present = false;
            for (let here = cwd; ; here = path.dirname(here)) {
                const name = path.join(here, 'node_modules', pkg, 'package.json');
                await assertPlainPath(name, true);
                if ((await lstat(name).catch(e => { if (e.code !== 'ENOENT') throw e; }))?.isFile()) { present = true; break; }
                if (here === root) break;
            }
            if (!present) throw new RunError('check_preflight_failed', '启动模型前已发现隔离副本缺少 ' + entry.check +
                ' 所需依赖 ' + pkg + '；请改用可运行的独立检查，或事先将此项列为宿主机验收。');
        }
    }
}
