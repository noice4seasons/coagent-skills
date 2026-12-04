import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const settingsPath = process.env.COAGENT_MODEL_PATH || (process.env.LOCALAPPDATA ?
    path.join(process.env.LOCALAPPDATA, 'Coagent', 'model.txt') : fileURLToPath(new URL('../../../model.txt', import.meta.url)));
const choices = ['gpt-6.2-astra', 'gpt-6.2-sol'];

function validate(model) {
    if (!choices.includes(model))
        throw new Error('Coagent 模型设置无效，请重新选择 Astra 或 Sol：' + settingsPath);
    return model;
}

export function selectedModel(explicitModel) {
    if (explicitModel) return explicitModel;
    try {
        return validate(readFileSync(settingsPath, 'utf8').trim());
    } catch (error) {
        if (error.code === 'ENOENT') return 'gpt-6.2-sol';
        throw error;
    }
}

export function setDefault(model) {
    validate(model);
    const temporary = settingsPath + '.' + randomUUID() + '.tmp';
    try {
        writeFileSync(temporary, model + '\n', { flag: 'wx' });
        renameSync(temporary, settingsPath);
    } finally {
        rmSync(temporary, { force: true });
    }
}
