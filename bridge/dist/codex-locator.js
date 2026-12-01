import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
async function modified(file) {
    try {
        const info = await stat(file);
        return info.isFile() ? info.mtimeMs : -1;
    }
    catch {
        return -1;
    }
}
export async function locateCodex(env = process.env) {
    if (env.COAGENT_CODEX_PATH) {
        const file = env.COAGENT_CODEX_PATH;
        if (path.isAbsolute(file) && await modified(file) >= 0)
            return file;
        throw new Error('COAGENT_CODEX_PATH 必须指向现有原生可执行文件的绝对路径');
    }
    const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
    if (env.LOCALAPPDATA) {
        const root = path.join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
        const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
        const versions = await Promise.all(entries.filter(e => e.isDirectory()).map(async (e) => {
            const file = path.join(root, e.name, name);
            return { file, time: await modified(file) };
        }));
        const newest = versions.sort((a, b) => b.time - a.time)[0];
        if (newest && newest.time >= 0)
            return newest.file;
    }
    const dirs = [path.join(env.USERPROFILE || os.homedir(), '.codex/plugins/.plugin-appserver'),
        ...(env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir))];
    for (const dir of dirs) {
        const file = path.join(dir, name);
        if (await modified(file) >= 0)
            return file;
    }
    throw new Error('未找到 Codex CLI，请设置 COAGENT_CODEX_PATH');
}
