import { constants, createReadStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, open, realpath, rm, rmdir, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { copyAndHash } from './file-io.js';
import path from 'node:path';
const limit = 200 * 1024 * 1024;
const absent = (error) => error.code === 'ENOENT';
function inside(root, file) {
    const rel = path.relative(root, file);
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
export function relativeName(value) {
    const parts = value.split(/[\\/]/);
    if (parts.some(p => !p || p === '.' || p === '..' || /[<>:"|?*\x00-\x1f]/.test(p) ||
        /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(\.|$)/i.test(p)))
        throw new Error('无效相对路径：' + JSON.stringify(value));
    return parts.join(path.sep);
}
export function names(values) {
    const result = values.map(relativeName);
    const keys = result.map(s => s.toLowerCase());
    const all = new Set(keys);
    if (all.size !== result.length)
        throw new Error('文件清单含重复路径');
    for (const name of keys) {
        for (let i = name.indexOf(path.sep); i !== -1; i = name.indexOf(path.sep, i + 1))
            if (all.has(name.slice(0, i))) throw new Error('文件与目录名冲突');
    }
    return result;
}
// Walk existing components, including junctions, before following a child path.
async function plainPath(file, missingAllowed = false) {
    const root = path.parse(file).root;
    let cursor = root;
    for (const part of path.relative(root, file).split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, part);
        try {
            const info = await lstat(cursor);
            if (info.isSymbolicLink())
                throw new Error('路径含符号链接或联接：' + cursor);
        }
        catch (err) {
            if (missingAllowed && absent(err))
                return;
            throw err;
        }
    }
}
export async function copyInputs(workspace, stage, files, largeApproved, signal, {hashInputs,sourceHashes} = {}) {
    let total = 0;
    await mkdir(path.join(stage, 'input'));
    await mkdir(path.join(stage, 'output'));
    for (const name of names(files)) {
        signal?.throwIfAborted();
        const original = path.join(workspace, name);
        await plainPath(original);
        const info = await lstat(original);
        if (!info.isFile())
            throw new Error('输入必须为普通文件：' + name);
        if (info.size > limit && !largeApproved)
            throw new Error('单文件超过 200 MiB，需用户确认：' + name);
        const dest = path.join(stage, 'input', name);
        await mkdir(path.dirname(dest), { recursive: true });
        let size;
        if (hashInputs?.has(name)) {
            // Bind a native check to the exact bytes copied, without re-reading its stage input.
            const copied = await copyAndHash(original, dest, {maxBytes:largeApproved ? Infinity : limit,mode:info.mode & 0o777,signal});
            size = copied.bytes;
            sourceHashes.set(name,copied.hash);
        } else {
            await copyFile(original, dest, constants.COPYFILE_EXCL);
            size = (await lstat(dest)).size;
        }
        total += size;
        if (!largeApproved && size > limit)
            throw new Error('复制过程中输入超过 200 MiB：' + name);
    }
    return total;
}
export async function checkDestinations(dir, files) {
    await plainPath(dir, true);
    for (const name of names(files)) {
        const dest = path.join(dir, name);
        await plainPath(dest, true);
        try {
            await lstat(dest);
        }
        catch (e) {
            if (absent(e))
                continue;
            throw e;
        }
        throw new Error('目标已存在，整批停止发布：' + dest);
    }
}
export async function publish(stage, dir, approved, createLink = link, verifiedHashes, signal, { removeBuffer = rm, warnings } = {}) {
    const files = names(approved);
    const src = path.join(stage, 'output');
    await checkDestinations(dir, files);
    for (const name of files) {
        const file = path.join(src, name);
        await plainPath(file);
        const info = await lstat(file);
        if (!info.isFile() || info.nlink !== 1)
            throw new Error('只接受独立普通产物：' + name);
    }
    // Prepare complete bytes on the destination volume. link() atomically
    // creates each final name and fails if another run won that name.
    await mkdir(dir, { recursive: true });
    const buffer = await mkdtemp(path.join(dir, '.coagent-publish-'));
    const published = [];
    const createdDirs = new Set();
    let committed = false;
    try {
        for (const [i, name] of files.entries()) {
            const snapshot = path.join(buffer, String(i));
            const from = path.join(src,name);
            if (verifiedHashes?.has(name)) {
                const { hash } = await copyAndHash(from, snapshot, {mode:(await lstat(from)).mode & 0o777,signal});
                if (hash !== verifiedHashes.get(name)) throw new Error('产物在独立核验后发生变化：' + name);
            } else await copyFile(from, snapshot, constants.COPYFILE_EXCL);
        }
        for (const [i, name] of files.entries()) {
            signal?.throwIfAborted();
            const dest = path.join(dir, name);
            const parent = path.dirname(dest);
            await plainPath(parent, true);
            const firstNew = await mkdir(parent, { recursive: true });
            if (firstNew) {
                for (let p = parent; inside(firstNew, p); p = path.dirname(p))
                    createdDirs.add(p);
            }
            const snapshot = path.join(buffer, String(i));
            const identity = await lstat(snapshot, { bigint: true });
            try {
                await createLink(snapshot, dest);
                published.push({ dest, ino: identity.ino, dev: identity.dev });
            }
            catch (err) {
                const code = err.code ?? '';
                if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV', 'EINVAL'].includes(code))
                    throw err;
                // wx reserves the final name without overwriting. Track the new file,
                // including a partially written one, by the identity of the opened handle.
                const handle = await open(dest, 'wx');
                try {
                    const { ino, dev } = await handle.stat({ bigint: true });
                    published.push({ dest, ino, dev });
                    await pipeline(createReadStream(snapshot), handle.createWriteStream());
                }
                finally {
                    await handle.close();
                }
            }
        }
        committed = true;
        return published.map(item => item.dest);
    }
    catch (err) {
        const uncertain = [];
        for (const { dest, dev, ino } of published.reverse()) {
            const current = await lstat(dest, { bigint: true }).catch(e => { if (!absent(e))
                throw e; });
            if (!current)
                continue;
            if (ino === 0n || current.ino === 0n)
                uncertain.push(dest);
            else if (current.dev === dev && current.ino === ino)
                await unlink(dest);
        }
        for (const parent of [...createdDirs].sort((a, b) => b.length - a.length)) {
            await rmdir(parent).catch(e => { if (!absent(e) && e.code !== 'ENOTEMPTY')
                throw e; });
        }
        if (uncertain.length)
            throw new Error(String(err) + '；文件系统无法确认文件身份，请核对：' + uncertain.join('、'));
        throw err;
    }
    finally {
        try { await removeBuffer(buffer, { recursive: true, force: true }); }
        catch (err) {
            const warning = { code: 'publish_buffer_cleanup_failed', path: buffer, message: err.message };
            if (committed && warnings) warnings.push(warning);
            else console.warn('Coagent publish buffer cleanup:', buffer, err.message);
            // Final names already exist on success. On failure preserve the original commit/rollback error.
        }
    }
}
