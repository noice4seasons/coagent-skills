import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { locateCodex } from './dist/codex-locator.js';

const config = JSON.parse(process.argv[2]);
const client = new Client({name:'coagent-install-check',version:JSON.parse(readFileSync(new URL('./package.json', import.meta.url),'utf8')).version});
try {
  await client.connect(new StdioClientTransport(config));
  const names = (await client.listTools()).tools.map(t => t.name);
  const required = ['gpt_review_plan','gpt_audit_work','gpt_second_opinion','gpt_build_script','gpt_edit_workspace',
    'coagent_move_files','coagent_preview_edit_scope','coagent_verify_files'];
  const missing = required.filter(name => !names.includes(name));
  if (missing.length) throw new Error('Bridge 缺少工具：' + missing.join(', '));
  console.log('Bridge 自检通过：' + names.join(', '));
} finally { await client.close(); }
try {
  const cli = await locateCodex();
  const login = spawnSync(cli,['login','status'],{windowsHide:true,timeout:10000,encoding:'utf8'});
  if (login.status === 0 && /chatgpt/i.test(login.stdout + login.stderr)) console.log('本机 Codex 已使用 ChatGPT 登录。');
  else console.log('请在本工位 Codex 中用 ChatGPT 账户登录，再发起任务。');
} catch { console.log('请安装并登录 Codex，再发起任务。如已安装，可设置 COAGENT_CODEX_PATH 指向 codex.exe。'); }
