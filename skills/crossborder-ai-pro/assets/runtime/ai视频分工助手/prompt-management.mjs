// User-managed prompt state is separate from source Markdown and generation history.
import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';

const ACTIONS = new Set(['mark_used', 'delete', 'restore', 'unmark_used']);
const KEY = /^[0-9a-f]{12}$/;
const ID = /^Seedance25_[^\\/:*?"<>|\x00-\x1f]+\.md#[1-9]\d*$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identity = (id, key) => JSON.stringify([id, key]);
const validIdentity = (id, key) => typeof id === 'string' && id.length <= 512 && ID.test(id) && typeof key === 'string' && KEY.test(key);

export class PromptManagementError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'PromptManagementError';
    this.status = status;
    this.code = code;
  }
}
const corrupt = () => new PromptManagementError(500, '提示词管理记录损坏，已停止操作以保留原记录。', 'prompt_management_corrupt');
const fileOf = root => join(root, 'pub', 'prompt_management.json');
function checkDirectory(root) {
  const dir = join(root, 'pub');
  try {
    const rel = relative(realpathSync(root), realpathSync(dir));
    if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) {
      throw new PromptManagementError(500, '提示词管理目录必须位于当前项目内。', 'prompt_management_path');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
export function readPromptManagement(root) {
  checkDirectory(root);
  let source;
  try { source = readFileSync(fileOf(root), 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { version: 1, entries: Object.create(null) };
    throw new PromptManagementError(500, '无法读取提示词管理记录，未修改记录。', 'prompt_management_read');
  }
  let data;
  try { data = JSON.parse(source); } catch { throw corrupt(); }
  if (!object(data) || data.version !== 1 || !object(data.entries)) throw corrupt();
  const entries = Object.create(null);
  for (const [slot, entry] of Object.entries(data.entries)) {
    if (!object(entry) || !validIdentity(entry.id, entry.key) || slot !== identity(entry.id, entry.key) ||
        typeof entry.manualUsed !== 'boolean' || typeof entry.deleted !== 'boolean' ||
        !Number.isFinite(entry.updatedAt) || entry.updatedAt < 0) throw corrupt();
    entries[slot] = { id: entry.id, key: entry.key, manualUsed: entry.manualUsed, deleted: entry.deleted, updatedAt: entry.updatedAt };
  }
  return { version: 1, entries };
}
function savePromptManagement(root, state) {
  const dir = join(root, 'pub');
  mkdirSync(dir, { recursive: true });
  checkDirectory(root);
  const target = fileOf(root);
  const temp = target + '.' + process.pid + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    renameSync(temp, target);
  } catch {
    throw new PromptManagementError(500, '保存提示词状态失败，未完成操作。', 'prompt_management_write');
  } finally {
    try { unlinkSync(temp); } catch {}
  }
}

export function managedPromptLists(root, prompts, usage = {}) {
  const { entries } = readPromptManagement(root);
  const items = [];
  const deletedItems = [];
  for (const prompt of prompts) {
    const saved = entries[identity(prompt.id, prompt.key)];
    const actual = Object.hasOwn(usage, prompt.key) ? usage[prompt.key] : undefined;
    const count = Number.isFinite(actual?.count) ? actual.count : 0;
    const failedCount = Number.isFinite(actual?.failedCount) ? actual.failedCount : 0;
    const item = {
      ...prompt,
      used: count > 0 || saved?.manualUsed === true,
      manualUsed: saved?.manualUsed === true,
      deleted: saved?.deleted === true,
      code: typeof actual?.code === 'string' ? actual.code : '',
      count,
      failedCount,
      generationFailed: failedCount > 0 && count === 0,
    };
    (item.deleted ? deletedItems : items).push(item);
  }
  return { items, deletedItems };
}

export function managePrompt(root, prompts, body) {
  if (!object(body) || !validIdentity(body.id, body.key) || !ACTIONS.has(body.action)) {
    throw new PromptManagementError(400, '请选择有效的提示词和操作。', 'invalid_prompt_action');
  }
  const prompt = prompts.find(item => item.id === body.id);
  if (!prompt) throw new PromptManagementError(404, '这条提示词已不存在，请刷新列表。', 'prompt_missing');
  if (prompt.key !== body.key) throw new PromptManagementError(409, '这条提示词内容已改变，请刷新后再操作。', 'prompt_changed');
  const state = readPromptManagement(root);
  const slot = identity(body.id, body.key);
  const prior = state.entries[slot];
  const entry = { id: body.id, key: body.key, manualUsed: prior?.manualUsed === true, deleted: prior?.deleted === true, updatedAt: Date.now() };
  if (body.action === 'mark_used') entry.manualUsed = true;
  else if (body.action === 'unmark_used') entry.manualUsed = false;
  else if (body.action === 'delete') entry.deleted = true;
  else entry.deleted = false;
  state.entries[slot] = entry;
  savePromptManagement(root, state);
  return { ok: true, action: body.action, ...entry };
}
