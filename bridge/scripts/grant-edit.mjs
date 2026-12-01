#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { addGrant, loadGrants, revokeGrant } from '../dist/edit-grants.js';

const usage = 'node scripts/grant-edit.mjs list | add --workspace <absPath> --scope <csv> [--ops <csv>] [--network] [--note <text>] [--id <id>] | revoke <id>';
const [action, ...args] = process.argv.slice(2);
try {
    let result;
    if (action === 'list' && args.length === 0) result = await loadGrants();
    else if (action === 'revoke' && args.length === 1) result = await revokeGrant(args[0]);
    else if (action === 'add') {
        const { values } = parseArgs({ args, options: { workspace: { type: 'string' },
            scope: { type: 'string' }, ops: { type: 'string', default: 'modify' },
            network: { type: 'boolean', default: false }, note: { type: 'string' }, id: { type: 'string' } } });
        if (!values.workspace || !values.scope?.trim()) throw new Error(usage);
        result = await addGrant({ id: values.id ?? randomUUID(), workspace: values.workspace,
            write_scope: values.scope.split(','), allowed_operations: values.ops.split(','), allow_network: values.network,
            ...(values.note !== undefined && { note: values.note }) });
    } else throw new Error(usage);
    console.log(JSON.stringify(result, null, 2));
} catch (err) { console.error(err.message); process.exitCode = 1; }
