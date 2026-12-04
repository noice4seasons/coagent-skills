import { selectedModel, setDefault } from './bridge/dist/model-preference.js';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

const choices = new Map([['1', 'gpt-6.2-astra'], ['2', 'gpt-6.2-sol']]);
try {
    let choice = process.argv[2];
    if (choice === '--status') {
        console.log(selectedModel());
        choice = '';
    } else if (!choice) {
        try { console.log('Coagent 当前默认模型：' + selectedModel()); }
        catch (error) { console.error(error.message); }
        const menu = createInterface({ input: stdin, output: stdout });
        try {
            choice = (await menu.question('1 = Astra，2 = Sol，回车退出。请选择：')).trim();
        } finally { menu.close(); }
    }
    if (choice) {
        if (!choices.has(choice)) throw new Error('请输入 1 或 2。');
        setDefault(choices.get(choice));
        console.log('Coagent 默认模型已设为 ' + selectedModel() + '，下次工具调用生效。');
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
