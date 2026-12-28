// 提示词编号与视频命名：同一条提示词（按内容指纹）对应一个 6 位随机编号，它生成的第 N 个视频叫「编号-N」。
// 登记在 pub/labels.json；成片文件仍按任务 id 存放，编号只是显示名，不改文件名，也不会发给任何外部服务。
import { join } from 'node:path';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { createHash, randomInt } from 'node:crypto';

const ID_RE = /^[A-Za-z0-9_-]+$/;
export const KEY_RE = /^[0-9a-f]{12}$/;
type Entry = { key: string; seq: number };
type Reg = { prompts: Record<string, string>; videos: Record<string, Entry> };

// 空白归一后取 SHA-1 前 12 位：同一段提示词永远得到同一个指纹。
export function promptKey(text: string): string {
  return createHash('sha1').update(String(text).replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 12);
}

const regFile = (root: string) => join(root, 'pub', 'labels.json');

function load(root: string): Reg {
  try {
    const d = JSON.parse(readFileSync(regFile(root), 'utf8'));
    return {
      prompts: d && typeof d.prompts === 'object' && d.prompts ? d.prompts : {},
      videos: d && typeof d.videos === 'object' && d.videos ? d.videos : {},
    };
  } catch { return { prompts: {}, videos: {} }; }
}

function save(root: string, reg: Reg) {
  mkdirSync(join(root, 'pub'), { recursive: true });
  const file = regFile(root);
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify({ updated_at: Date.now(), prompts: reg.prompts, videos: reg.videos }, null, 2));
  renameSync(tmp, file);
}

// 已登记的视频不改号；新视频取该提示词的编号（没有就随机抽一个不重复的 6 位数），序号取已有最大序号 + 1。
function assignIn(reg: Reg, videoId: string, key: string): Entry {
  const have = reg.videos[videoId];
  if (have) return have;
  if (!reg.prompts[key]) {
    const used = new Set(Object.values(reg.prompts));
    let code = '';
    do { code = String(randomInt(100000, 1000000)); } while (used.has(code));
    reg.prompts[key] = code;
  }
  const seq = Object.values(reg.videos).filter(v => v.key === key).reduce((m, v) => Math.max(m, v.seq), 0) + 1;
  const e: Entry = { key, seq };
  reg.videos[videoId] = e;
  return e;
}

const nameOf = (reg: Reg, e: Entry) => reg.prompts[e.key] + '-' + e.seq;

// 提交成功后调用：优先用页面带来的提示词库指纹，没有就按提示词原文算。
export function assignLabel(root: string, videoId: string, libKey: string, prompt: string): { key: string; label: string } {
  const reg = ready(root);
  const key = KEY_RE.test(libKey) ? libKey : promptKey(prompt);
  const e = assignIn(reg, videoId, key);
  save(root, reg);
  return { key, label: nameOf(reg, e) };
}

// 失败任务重提时用：新任务沿用原任务的编号和序号，不新开一个号。
// 只在原任务已登记、新任务还没登记时才搬；搬完原任务不再占这个编号。做不到就原样返回，调用方改走普通分配。
export function reuseLabel(root: string, fromId: string, toId: string): { key: string; label: string } | null {
  if (!ID_RE.test(fromId) || !ID_RE.test(toId) || fromId === toId) return null;
  const reg = ready(root);
  const from = reg.videos[fromId];
  if (!from || reg.videos[toId]) return null;
  reg.videos[toId] = { key: from.key, seq: from.seq };
  delete reg.videos[fromId];
  save(root, reg);
  return { key: from.key, label: nameOf(reg, reg.videos[toId]) };
}

// 旧任务记录补号：按提交时间先后，没登记过的 meta 按提示词原文算指纹。可重复执行，已登记的不动。
function backfill(root: string, reg: Reg): boolean {
  const rows: { id: string; at: number; key: string }[] = [];
  try {
    for (const f of readdirSync(join(root, 'meta'))) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -5);
      if (!ID_RE.test(id) || reg.videos[id]) continue;
      try {
        const j = JSON.parse(readFileSync(join(root, 'meta', f), 'utf8'));
        const r = typeof j.request === 'string' ? JSON.parse(j.request) : j.request;
        const text = String(r && r.prompt != null ? r.prompt : '').trim();
        if (!text) continue;
        const pk = String(j.prompt_key || '');
        rows.push({ id, at: Number(j.submitted_at) || 0, key: KEY_RE.test(pk) ? pk : promptKey(text) });
      } catch {}
    }
  } catch { return false; }
  rows.sort((a, b) => a.at - b.at);
  for (const r of rows) assignIn(reg, r.id, r.key);
  return rows.length > 0;
}

function ready(root: string): Reg {
  const reg = load(root);
  if (backfill(root, reg)) save(root, reg);
  return reg;
}

// 视频 id -> 显示名（编号-序号）。
export function allLabels(root: string): Record<string, string> {
  const reg = ready(root);
  const out: Record<string, string> = {};
  for (const [id, e] of Object.entries(reg.videos)) out[id] = nameOf(reg, e);
  return out;
}

// 提示词指纹 -> 编号、非失败任务数和明确失败任务数；不在表里就是还没提交过。
// failed 是已知生成失败的任务 id，计入 failedCount；出过片的和还在排队/生成中的照常计入 count。
// count > 0 仍表示「已使用」；failedCount > 0 且 count === 0 表示所有已登记尝试均失败，编号仍保留。
// 不传 failed 时所有登记都计入 count，和旧行为一致。
export function usageByKey(root: string, failed?: Set<string>): Record<string, { code: string; count: number; failedCount: number }> {
  const reg = ready(root);
  const out: Record<string, { code: string; count: number; failedCount: number }> = {};
  for (const [key, code] of Object.entries(reg.prompts)) out[key] = { code, count: 0, failedCount: 0 };
  for (const [id, e] of Object.entries(reg.videos)) {
    if (!out[e.key]) continue;
    if (failed?.has(id)) out[e.key].failedCount++;
    else out[e.key].count++;
  }
  return out;
}
