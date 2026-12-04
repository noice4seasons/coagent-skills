import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { RunError } from './codex-runner.js';

const script = fileURLToPath(new URL('./move-no-replace.py', import.meta.url));

// The helper has no project code or model. Start it once per batch, and distinguish a
// rejected syscall from a lost reply (the latter needs journal recovery).
export async function withMoveWorker(action) {
    const python = process.env.COAGENT_PYTHON;
    if (python && !path.isAbsolute(python)) throw new RunError('move_unsupported', 'COAGENT_PYTHON 需要绝对路径');
    const child = spawn(python || 'python', ['-I', '-X', 'utf8', '-u', script], {
        cwd: path.dirname(script), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
    });
    let note = '';
    child.stderr.on('data', b => { note = (note + b).slice(-1000); });
    child.stdin.on('error', e => { note = e.message; });
    child.on('error', e => { note = e.message; });
    const done = new Promise(resolve => child.once('close', resolve));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const receive = async () => {
        const msg = await lines.next();
        if (msg.done) throw new RunError('move_worker_failed', '移动助手未返回回执：' + note);
        return JSON.parse(msg.value);
    };
    try {
        if (!(await receive()).ready) throw new RunError('move_unsupported', '文件系统不支持无覆盖原子改名');
        return await action(async (from,to) => {
            await new Promise((resolve,reject) => child.stdin.write(JSON.stringify([from,to]) + '\n', e => e ? reject(e) : resolve()));
            const res = await receive();
            if (!res.ok) throw Object.assign(new RunError(res.code, res.error), { syscallRejected: true });
        });
    } finally {
        child.stdin.end();
        await done;
    }
}
