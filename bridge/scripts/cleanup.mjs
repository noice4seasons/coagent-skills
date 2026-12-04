import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

try {
    const { values } = parseArgs({ options: {
        apply: { type: 'boolean' }, preview: { type: 'boolean' },
        'audit-root': { type: 'string' }, 'retention-days': { type: 'string' },
        help: { type: 'boolean', short: 'h' }
    } });
    if (values.help) {
        console.log('node bridge/scripts/cleanup.mjs [--preview | --apply] [--audit-root ABSOLUTE_PATH] [--retention-days DAYS]');
    } else {
        if (values.apply && values.preview) throw new Error('请选择 --preview 或 --apply');
        const config = path.join(homedir(), '.gemini', 'config', 'plugins', 'coagent', 'mcp_config.json');
        try {
            const installed = JSON.parse((await readFile(config, 'utf8')).replace(/^\uFEFF/, '')).mcpServers?.['coagent-bridge']?.env;
            for (const k of ['COAGENT_STAGE_ROOT','COAGENT_BACKUP_ROOT','COAGENT_AUDIT_ROOT','COAGENT_RETENTION_DAYS'])
                if (!process.env[k] && typeof installed?.[k] === 'string') process.env[k] = installed[k];
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
        const { cleanStorage } = await import('../dist/storage.js');
        const options = { apply: values.apply ?? false };
        if (values['audit-root']) options.auditDir = values['audit-root'];
        if (values['retention-days'] !== undefined) options.retentionDays = Number(values['retention-days']);
        const report = await cleanStorage(options);
        console.log(JSON.stringify(report, null, 2));
        if (report.warnings.length) process.exitCode = 1;
    }
} catch (e) { console.error(e.message); process.exitCode = 1; }
