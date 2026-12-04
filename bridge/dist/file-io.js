import { createHash } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { RunError } from './codex-runner.js';

const blockBytes = 256 * 1024;
const byteBudget = 32 * 1024 * 1024;

// One reusable block per transfer, including files that grow after the initial stat.
export async function copyAndHash(source, dest, { maxBytes = Infinity, mode = 0o600, signal } = {}) {
    signal?.throwIfAborted();
    const input = await open(source, 'r');
    let output, owned = false, complete = false;
    try {
        output = await open(dest, 'wx', mode);
        owned = true;
        const info = await input.stat();
        if (!info.isFile() || info.size > maxBytes) throw new RunError('scope_violation', '文件类型或大小不符合范围：' + source);
        const block = Buffer.allocUnsafe(Math.min(blockBytes, Math.max(4096, info.size + 1)));
        const hash = createHash('sha256');
        let bytes = 0;
        while (true) {
            signal?.throwIfAborted();
            const { bytesRead } = await input.read(block, 0, block.length, null);
            if (!bytesRead) break;
            bytes += bytesRead;
            if (bytes > maxBytes) throw new RunError('scope_violation', '超过 max_file_bytes：' + source);
            hash.update(block.subarray(0, bytesRead));
            for (let off = 0; off < bytesRead;) {
                const { bytesWritten } = await output.write(block, off, bytesRead - off, null);
                if (!bytesWritten) throw new Error('文件写入未取得进展：' + dest);
                off += bytesWritten;
            }
        }
        await output.close();
        output = undefined;
        complete = true;
        return { hash: hash.digest('hex'), bytes };
    } finally {
        try { await input.close(); }
        finally {
            try { await output?.close(); }
            finally { if (owned && !complete) await unlink(dest); }
        }
    }
}

// Keep 16 small files busy or at most two large transfers. Always drain active I/O.
export async function mapFiles(items, task, signal, sizeOf = () => 1) {
    const results = new Array(items.length), active = new Set();
    let next = 0, reserved = 0, failure;
    while ((!failure && next < items.length) || active.size) {
        while (!failure && !signal?.aborted && next < items.length && active.size < 16) {
            const item = items[next];
            const weight = Math.max(1, Math.min(byteBudget / 2, sizeOf(item)));
            if (reserved + weight > byteBudget) break;
            const i = next++;
            reserved += weight;
            const job = Promise.resolve().then(() => task(item, i))
                .then(v => { results[i] = v; }, e => { failure ??= e; })
                .finally(() => { reserved -= weight; active.delete(job); });
            active.add(job);
        }
        if (!active.size) break;
        await Promise.race(active);
    }
    if (failure) throw failure;
    signal?.throwIfAborted();
    return results;
}

// Capture a bounded set of writable postimages while computing the mandatory stage hashes.
// Private bytes stay stable even if a detached process subsequently writes to its stage.
// All publication still goes through a new file in the destination directory (including ACLs).
export function postimageStore({ allow, maxFileBytes, signal, metrics, memoryLimit = 16 * 1024 * 1024,
    smallLimit = 4 * 1024 * 1024 }) {
    metrics.frozen_memory_files ??= 0; metrics.frozen_memory_bytes ??= 0;
    metrics.postimage_avoided_read_bytes ??= 0;
    const held = new Map();
    let reserved = 0, slots = 0;
    return {
        async capture(rel, source, size, oldHash, knownChange) {
            if (!allow(rel) || (!knownChange && size > smallLimit) || size > maxFileBytes ||
                slots >= 256 || size > memoryLimit - reserved) return;
            signal?.throwIfAborted();
            reserved += size; slots++;
            let keep = false;
            try {
                const f = await open(source, 'r');
                let bytes;
                try {
                    const info = await f.stat();
                    if (!info.isFile() || info.nlink !== 1) throw new RunError('scope_violation', '副本不是独立普通文件：' + rel);
                    if (info.size !== size) throw new RunError('concurrent_conflict', '副本大小发生变化：' + rel);
                    bytes = Buffer.allocUnsafe(size);
                    for (let i = 0; i < size;) {
                        signal?.throwIfAborted();
                        const {bytesRead} = await f.read(bytes, i, Math.min(blockBytes, size-i), null);
                        if (!bytesRead) throw new RunError('concurrent_conflict', '副本大小发生变化：' + rel);
                        i += bytesRead;
                    }
                    if ((await f.read(Buffer.alloc(1), 0, 1, null)).bytesRead)
                        throw new RunError('concurrent_conflict', '副本大小发生变化：' + rel);
                } finally { await f.close(); }
                const hash = createHash('sha256').update(bytes).digest('hex');
                if (hash !== oldHash) {
                    held.set(rel, { hash, bytes }); keep = true;
                    metrics.frozen_memory_files++; metrics.frozen_memory_bytes += size;
                }
                return hash;
            } finally { if (!keep) { reserved -= size; slots--; } }
        },
        async write(rel, hash, dest, mode) {
            const item = held.get(rel);
            if (!item || item.hash !== hash) return false;
            signal?.throwIfAborted();
            const f = await open(dest, 'wx', mode ?? 0o600);
            try {
                try { await f.writeFile(item.bytes, { signal }); }
                finally { await f.close(); }
            } catch (err) { await unlink(dest); throw err; }
            metrics.postimage_avoided_read_bytes += item.bytes.length;
            return true;
        }
    };
}
