// Discover input metadata without opening file contents. Literal prefixes are looked up
// directly so a request for one known path does not enumerate its siblings.
import path from 'node:path';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { assertPlainPath, checkRelative, inTree, protectedPart, scopeMatcher } from './edit-grants.js';
import { RunError } from './codex-runner.js';

const slash = s => s.split(path.sep).join('/');
export const scopeKey = s => s.replaceAll('\\', '/').toLowerCase();
const byName = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const skip = name => protectedPart(name) || /^(?:node_modules|target)$/i.test(name);
const violation = s => { throw new RunError('scope_violation', s); };
const absent = e => e.code === 'ENOENT' || e.code === 'ENOTDIR';
function fileMatcher(patterns) {
    const exact = new Set(), globs = [];
    for (const raw of patterns) {
        const p = checkRelative(raw,true);
        if (p.includes('*') || p.endsWith('/')) globs.push(p);
        else exact.add(scopeKey(p));
    }
    const match = globs.length ? scopeMatcher(globs) : () => false;
    return rel => exact.has(scopeKey(rel)) || match(rel);
}

export async function collectScopeFiles(workspace, patterns, { maxFileBytes = Infinity, excluded = [], sizes,
    signal, required = [], stats = {} } = {}) {
    await assertPlainPath(workspace);
    const root = await realpath(workspace);
    const glob = [], literals = new Set(), anchors = new Set(), found = new Map();
    for (const raw of patterns) {
        const rel = checkRelative(raw, true);
        if (!rel.includes('*') && !rel.endsWith('/')) { literals.add(rel); continue; }
        glob.push(rel);
        const parts = (rel.endsWith('/') ? rel + '**' : rel).split('/');
        anchors.add(parts.slice(0, parts.findIndex(p => p.includes('*'))).join('/'));
    }
    const matcher = glob.length ? scopeMatcher(glob) : null;
    const cache = new Map([['', {full:root, info:await lstat(root)}]]);
    const needed = new Set(required.map(scopeKey));
    const excludedPath = full => excluded.some(ex => inTree(ex, full));
    stats.directories_listed = 0;
    async function list(dir) { stats.directories_listed++; return readdir(dir); }
    async function locate(rel) {
        signal?.throwIfAborted();
        const parts = rel ? rel.split('/') : [];
        let key = '', node = cache.get('');
        for (const part of parts) {
            if (!node || !node.info.isDirectory() || skip(part)) return null;
            key += '/' + part.toLowerCase();
            if (cache.has(key)) { node = cache.get(key); continue; }
            let full = path.join(node.full, part), info;
            if (excludedPath(full)) return null;
            try { info = await lstat(full); }
            catch (e) {
                if (!absent(e)) throw e;
                // A case-sensitive host may still be asked for Windows-style spelling.
                if (process.platform !== 'win32' && e.code === 'ENOENT') {
                    const names = (await list(node.full)).filter(n => n.toLowerCase() === part.toLowerCase());
                    if (names.length > 1) violation('路径大小写有歧义：' + rel);
                    if (names.length) { full = path.join(node.full, names[0]); info = await lstat(full); }
                }
            }
            if (info?.isSymbolicLink()) violation('范围内出现符号链接或 Junction：' + rel);
            node = info ? { full, info } : null;
            cache.set(key,node);
        }
        return node;
    }
    function record(rel, info) {
        checkRelative(rel);
        if (!info.isFile()) violation('需要普通文件：' + rel);
        if (info.size > maxFileBytes) violation('超过 max_file_bytes：' + rel);
        const key = scopeKey(rel);
        if (found.has(key) && found.get(key) !== rel) violation('路径大小写有歧义：' + rel);
        found.set(key,rel);
        sizes?.set(rel,info.size);
    }
    async function walk(relDir) {
        signal?.throwIfAborted();
        const dir = path.join(root,relDir);
        await assertPlainPath(dir);
        for (const name of await list(dir)) {
            if (skip(name)) continue;
            const rel = relDir ? relDir + '/' + name : name, full = path.join(root,rel);
            if (excludedPath(full)) continue;
            const selected = matcher(rel), descend = matcher.mayDescend(rel);
            if (!selected && !descend) continue;
            const info = await lstat(full);
            if (info.isSymbolicLink()) violation('范围内出现符号链接或 Junction：' + rel);
            if (info.isDirectory()) { if (descend) await walk(rel); }
            else if (selected) record(rel,info);
        }
    }
    const covered = new Set();
    for (const rootRel of [...anchors].sort((a,b) => a.length - b.length)) {
        const parts = scopeKey(rootRel).split('/');
        if (covered.has('') || parts.some((_,i) => covered.has(parts.slice(0,i+1).join('/')))) continue;
        covered.add(scopeKey(rootRel));
        const dir = await locate(rootRel);
        if (dir?.info.isDirectory()) {
            const actual = await realpath(dir.full);
            if (!inTree(root,actual) || excludedPath(actual) || scopeKey(path.relative(root,actual)) !== scopeKey(rootRel))
                violation('范围目录的实际位置改变：' + rootRel);
            await walk(slash(path.relative(root,actual)));
        }
    }
    for (const rel of literals) {
        if (found.has(scopeKey(rel))) continue;
        const item = await locate(rel);
        if (!item || item.info.isDirectory()) continue;
        const actual = await realpath(item.full);
        if (!inTree(root,actual) || excludedPath(actual) || scopeKey(path.relative(root,actual)) !== scopeKey(rel))
            violation('输入的实际位置改变：' + rel);
        record(slash(path.relative(root,actual)),item.info);
    }
    for (const key of needed) if (!found.has(key)) violation('暂存输入缺失或不是可用普通文件：' + key);
    return [...found.values()].sort(byName);
}

export function stageSelection(input, grant) {
    const all = [...grant.read_scope,...grant.write_scope];
    if (input.stage_files === undefined) return { patterns:all, required:[], mode:'scope' };
    if (!Array.isArray(input.stage_files)) violation('stage_files 应为精确文件清单');
    const exact = list => list.map(p => checkRelative(p));
    const required = exact(input.stage_files);
    const permitted = fileMatcher(all), writable = fileMatcher(grant.write_scope);
    const targets = grant.write_scope.map(p => checkRelative(p,true)).filter(p => !p.endsWith('/') && !p.includes('*'));
    for (const check of input.native_checks ?? []) {
        required.push(checkRelative(check.kind === 'node_test' ? check.file : check.source));
        if (check.kind !== 'node_test') {
            const out = checkRelative(check.output);
            if (!writable(out)) violation('独立检查产物超出写入清单：' + out);
            targets.push(out);
        }
    }
    for (const name of required)
        if (!permitted(name) || name.split('/').some(skip)) violation('暂存输入超出本次读写范围：' + name);
    return {patterns:[...new Set([...required,...targets])], required, mode:'stage_files'};
}
