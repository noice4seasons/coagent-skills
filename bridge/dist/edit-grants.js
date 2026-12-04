import { lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunError } from './codex-runner.js';

export const operations = ['modify', 'create', 'delete', 'move', 'run_checks'];
export const grantsPath = () => path.resolve(process.env.COAGENT_EDIT_GRANTS_PATH ||
    (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Coagent', 'edit-grants.json') :
    fileURLToPath(new URL('../../../edit-grants.json', import.meta.url))));
export const inTree = (root, target) => {
    const rel = path.relative(root, target);
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
};
export const protectedPart = part => /^(?:\.git|\.coagent|\.?backups?|\.coagent-(?:backup|publish).*)$/i.test(part);
const invalid = message => { throw new RunError('scope_violation', message); };
const slash = value => value.replaceAll('\\', '/');

export function checkRelative(value, pattern = false) {
    if (typeof value !== 'string') invalid('路径需要字符串');
    const name = slash(value);
    const parts = (pattern ? name.replace(/\/$/, '') : name).split('/');
    for (const part of parts) {
        if (!part || part === '.' || part === '..' || /[. ]$|[<>:"|?\x00-\x1f]/.test(part) ||
            /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(part) ||
            /~[0-9]+(?:\.|$)/.test(part) || protectedPart(part) || (!pattern && part.includes('*')))
            invalid('无效或受保护的路径：' + value);
    }
    return name;
}

export async function assertPlainPath(fullPath, missingAllowed = false) {
    if (!path.isAbsolute(fullPath) || slash(fullPath).split('/').includes('..'))
        invalid('需要没有父目录跳转的绝对路径：' + fullPath);
    const full = path.resolve(fullPath);
    let cursor = path.parse(full).root;
    for (const part of path.relative(cursor, full).split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, part);
        try {
            if ((await lstat(cursor)).isSymbolicLink()) invalid('路径含符号链接或 Junction：' + cursor);
        } catch (err) {
            if (missingAllowed && err.code === 'ENOENT') return;
            throw err;
        }
    }
}

// One automaton serves both matching and language inclusion. A request containing
// a wildcard must be covered for every possible filename, including future files.
const ANY = Symbol('any'), COMPONENT = Symbol('non-separator');
function compile(patterns) {
    const graph = [[]];
    const ends = new Set(), literals = new Set(['/']);
    const node = () => graph.push([]) - 1;
    const edge = (a, symbol, b) => graph[a].push([symbol, b]);
    for (const raw of patterns) {
        let pattern = checkRelative(raw, true).toLowerCase();
        if (pattern.endsWith('/')) pattern += '**';
        let current = node();
        edge(0, null, current);
        for (let i = 0; i < pattern.length; i++) {
            const next = node(), ch = pattern[i];
            if (ch !== '*') {
                literals.add(ch);
                edge(current, ch, next);
            } else if (pattern.startsWith('**/', i) && (i === 0 || pattern[i - 1] === '/')) {
                const segment = node();
                edge(current, null, next);
                edge(current, COMPONENT, segment);
                edge(segment, COMPONENT, segment);
                edge(segment, '/', current);
                i += 2;
            } else {
                const deep = pattern[i + 1] === '*';
                edge(current, deep ? ANY : COMPONENT, current);
                edge(current, null, next);
                if (deep) i++;
            }
            current = next;
        }
        ends.add(current);
    }
    const closure = states => {
        const seen = new Set(states);
        for (const s of seen) for (const [sym, to] of graph[s]) if (sym === null) seen.add(to);
        return [...seen].sort((a, b) => a - b);
    };
    return {
        start: closure([0]), literals, accepts: states => states.some(s => ends.has(s)),
        step(states, ch) {
            const next = [];
            for (const s of states) for (const [sym, to] of graph[s])
                if (sym === ch || sym === ANY || (sym === COMPONENT && ch !== '/')) next.push(to);
            return closure(next);
        }
    };
}
export function scopeMatcher(patterns) {
    const machine = compile(patterns);
    const statesFor = name => {
        let states = machine.start;
        for (let i = 0; i < name.length && states.length; i++) states = machine.step(states, name[i]);
        return states;
    };
    const match = relPath => machine.accepts(statesFor(checkRelative(relPath).toLowerCase()));
    match.mayDescend = dir => statesFor(checkRelative(dir).toLowerCase() + '/').length > 0;
    return match;
}
export function matchesScope(relPath, patterns) {
    return scopeMatcher(patterns)(relPath);
}
function covers(requested, granted) {
    const a = compile(requested), b = compile(granted);
    const alphabet = new Set([...a.literals, ...b.literals, Symbol('other')]);
    const queue = [[a.start, b.start]];
    const seen = new Set();
    for (let i = 0; i < queue.length; i++) {
        const [left, right] = queue[i];
        if (a.accepts(left) && !b.accepts(right)) return false;
        for (const ch of alphabet) {
            const l = a.step(left, ch);
            if (!l.length) continue;
            const r = b.step(right, ch), key = l.join(',') + '|' + r.join(',');
            if (!seen.has(key)) {
                if (seen.size >= 50000) throw new Error('授权通配符组合过于复杂');
                seen.add(key);
                queue.push([l, r]);
            }
        }
    }
    return true;
}
const strings = value => Array.isArray(value) && value.every(v => typeof v === 'string' && v.length > 0);
function validateEntry(entry) {
    if (!entry || !entry.id || typeof entry.id !== 'string' || !path.isAbsolute(entry.workspace) ||
        !strings(entry.write_scope) || !entry.write_scope.length || !strings(entry.allowed_operations) ||
        !entry.allowed_operations.length || !entry.allowed_operations.every(op => operations.includes(op)) ||
        (entry.allowed_check_commands !== undefined && !strings(entry.allowed_check_commands)) ||
        (entry.allow_network !== undefined && typeof entry.allow_network !== 'boolean') ||
        (entry.note !== undefined && typeof entry.note !== 'string') ||
        (entry.max_file_bytes !== undefined && !(Number.isSafeInteger(entry.max_file_bytes) && entry.max_file_bytes > 0)))
        throw new Error('无效授权项');
    entry.write_scope.forEach(p => checkRelative(p, true));
}
function validateStore(data) {
    if (data?.version !== 1 || !Array.isArray(data.grants)) throw new Error('无效授权文件');
    data.grants.forEach(validateEntry);
    if (new Set(data.grants.map(g => g.id)).size !== data.grants.length) throw new Error('授权 ID 重复');
    return data;
}
export async function loadGrants(file = grantsPath()) {
    await assertPlainPath(path.resolve(file), true);
    try { return validateStore(JSON.parse(await readFile(file, 'utf8'))); }
    catch (err) {
        if (err.code === 'ENOENT') return { version: 1, grants: [] };
        throw err;
    }
}
export async function saveGrants(data, file = grantsPath()) {
    validateStore(data);
    await assertPlainPath(path.resolve(file), true);
    await mkdir(path.dirname(file), { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    const handle = await open(temp, 'wx', 0o600);
    try {
        try { await handle.writeFile(JSON.stringify(data, null, 2) + '\n'); await handle.sync(); }
        finally { await handle.close(); }
        await rename(temp, file);
    } finally { await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
}
async function update(file, action) {
    await assertPlainPath(path.resolve(file), true);
    await mkdir(path.dirname(file), { recursive: true });
    const lock = file + '.lock';
    const handle = await open(lock, 'wx', 0o600);
    try {
        const data = await loadGrants(file);
        const result = await action(data);
        await saveGrants(data, file);
        return result;
    } finally { await handle.close(); await unlink(lock); }
}
export async function addGrant(entry, file = grantsPath()) {
    validateEntry(entry);
    await assertPlainPath(entry.workspace);
    const workspace = await realpath(entry.workspace);
    if (!(await lstat(workspace)).isDirectory()) throw new Error('workspace 需要是目录');
    const grant = { ...entry, workspace };
    return update(file, data => { data.grants.push(grant); return grant; });
}
export async function revokeGrant(id, file = grantsPath()) {
    return update(file, data => {
        const index = data.grants.findIndex(g => g.id === id);
        if (index < 0) throw new Error('授权 ID 不存在：' + id);
        return data.grants.splice(index, 1)[0];
    });
}
export async function authorizeEditRequest(req, options = {}) {
    try {
        await assertPlainPath(req.workspace);
        const workspace = await realpath(req.workspace);
        if (!(await lstat(workspace)).isDirectory() || slash(workspace).split('/').some(protectedPart))
            throw new Error('workspace 需要为可编辑目录');
        validateEntry({ ...req, id: 'request' });
        for (const pattern of req.write_scope) {
            const literal = [];
            for (const part of checkRelative(pattern, true).split('/')) {
                if (part.includes('*')) break;
                literal.push(part);
            }
            await assertPlainPath(path.join(workspace, ...literal), true);
        }
        const readScope = req.read_scope ?? [];
        if (!strings(readScope)) throw new Error('read_scope 无效');
        readScope.forEach(p => checkRelative(p, true));
        const { grants } = await loadGrants(options.grantsFile ?? options.file);
        for (const g of grants) {
            let root = g.workspace;
            if (!inTree(root, workspace)) {
                // Older registrations may have persisted Windows 8.3 components.
                // Resolve the stored directory itself, never approximate its long name.
                if (process.platform !== 'win32' || !slash(root).split('/').some(p => /~\d+(?:\.|$)/.test(p))) continue;
                try {
                    await assertPlainPath(root);
                    root = await realpath(root);
                } catch (err) {
                    // A missing or redirected legacy grant cannot authorize this request.
                    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'scope_violation') continue;
                    throw err;
                }
                if (!inTree(root, workspace)) continue;
            }
            await assertPlainPath(root);
            const prefix = slash(path.relative(root, workspace));
            if (prefix) checkRelative(prefix);
            const maxBytes = g.max_file_bytes ?? 200 * 1024 * 1024;
            if (!covers(req.write_scope.map(p => prefix ? prefix + '/' + p : p), g.write_scope) ||
                !req.allowed_operations.every(op => g.allowed_operations.includes(op)) ||
                (req.allow_network === true && g.allow_network !== true) ||
                (g.allowed_check_commands && !(req.allowed_check_commands ?? []).every(c => g.allowed_check_commands.includes(c))) ||
                (req.allowed_check_commands?.length && !req.allowed_operations.includes('run_checks')) ||
                (req.max_file_bytes && req.max_file_bytes > maxBytes)) continue;
            return { workspace, grant_id: g.id, read_scope: readScope, write_scope: req.write_scope,
                allowed_operations: req.allowed_operations,
                allowed_check_commands: req.allowed_operations.includes('run_checks') ? req.allowed_check_commands ?? g.allowed_check_commands : [],
                allow_network: req.allow_network === true, max_file_bytes: req.max_file_bytes ?? maxBytes };
        }
        throw new Error('没有覆盖本次范围和权限的授权项');
    } catch (err) {
        throw new RunError('grant_required', err.message + '。请核对授权：node scripts/grant-edit.mjs add --workspace ' +
            JSON.stringify(req.workspace) + ' --scope ' + JSON.stringify(req.write_scope?.join?.(',')) +
            ' --ops ' + JSON.stringify(req.allowed_operations?.join?.(',')) + (req.allow_network === true ? ' --network' : ''));
    }
}
