import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const root = path.dirname(fileURLToPath(import.meta.url));
export const prefFile = path.join(root, 'preferences.json');
export const runsRoot = path.join(root, 'runs');
export const hash = value => createHash('sha256').update(value).digest('hex');
export const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
export async function saveJson(file, value) {
  await mkdir(path.dirname(file), {recursive:true});
  const temp = file + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', {flag:'wx'});
  await rename(temp, file);
}
export async function optionalJson(file) {
  try { return await readJson(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
// The OS releases the handle if a run is interrupted. All writers share the same lock.
export async function withLock(action, scope = '') {
  const name = 'video-distribution-' + hash(root.toLowerCase() + scope).slice(0,20);
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : path.join(tmpdir(), name + '.sock');
  const server = createServer(socket => socket.end());
  await new Promise((resolve, reject) => server.once('error', e => reject(e.code === 'EADDRINUSE' ? new Error('已有操作在运行，请等待该操作完成后续跑。') : e)).listen(address, resolve));
  try { return await action(); } finally { await new Promise(resolve => server.close(resolve)); }
}
export function resolvePrompt(script, replacements = {}) {
  const remaining = [];
  let prompt = script.prompt;
  for (const marker of script.placeholders) {
    const replacement = replacements[marker] ?? (/^\[hem height\b/i.test(marker) ? replacements['[hem height]'] : undefined);
    if (typeof replacement !== 'string' || !replacement.trim() || /[[\]]/.test(replacement)) remaining.push(marker);
    else prompt = prompt.replaceAll(marker, () => replacement.trim());
  }
  return {prompt, remaining};
}
export async function archiveScript(dir, script, rendered, videoNumber) {
  if (!script.id || !videoNumber) throw Error('归档前需要提示词编号和视频编号');
  const references = [];
  for (const [i, file] of script.refs.entries()) {
    const bytes = await readFile(file);
    if (hash(bytes) !== script.referenceSha256[i]) throw new Error('参考图在读取后改变，请重新运行。');
    const archived = path.join(dir, 'references', (i+1) + '-' + path.basename(file));
    await mkdir(path.dirname(archived), {recursive:true});
    await writeFile(archived, bytes);
    references.push(archived);
  }
  const archivedScript = {...script, promptNumber:script.id, videoNumber, refs:references, originalRefs:script.refs, originalPrompt:script.prompt,
    originalPromptSha256:script.promptSha256, prompt:rendered, promptSha256:hash(rendered)};
  await saveJson(path.join(dir, 'script.json'), archivedScript);
  await writeFile(path.join(dir, '实际提示词.txt'), rendered, 'utf8');
  return archivedScript;
}
export async function records(mode) {
  const dir = path.join(runsRoot, mode);
  let names;
  try { names = await readdir(dir, {withFileTypes:true}); } catch (e) {if(e.code === 'ENOENT') return []; throw e;}
  const result = [];
  for (const entry of names.filter(x => x.isDirectory())) {
    const record = await optionalJson(path.join(dir, entry.name, 'record.json'));
    if (record) result.push(record);
  }
  return result;
}
function formsOfTime(timestamp, tz) {
  if (!timestamp) return [];
  const instant = new Date(Number(timestamp) || timestamp);
  if (Number.isNaN(+instant)) return [];
  const values = [instant.toISOString().slice(0,16).replace('T',' ')];
  for (const timeZone of new Set([tz, 'Asia/Shanghai', 'UTC'].filter(Boolean))) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone, year:'numeric', month:'2-digit', day:'2-digit', hourCycle:'h23', hour:'2-digit', minute:'2-digit'}).formatToParts(instant).map(p=>[p.type,p.value]));
    values.push(`${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`);
  }
  return values;
}
const norm = s => String(s ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
export function findRecords(rows, {query, account, time, title}) {
  if (![query, account, time, title].some(v => norm(v))) throw new Error('需要截图上的编号、postId、标题、账号或排期。');
  return rows.filter(r => {
    const draft = r.draft || {};
    const identifiers = [r.scriptId, r.traceCode, r.production?.label, r.receipt?.postId, r.receipt?.platformPostId, r.production?.videoId];
    const fields = [draft.title, draft.username, ...identifiers, ...formsOfTime(draft.scheduledAt,r.profile?.tz)].map(norm);
    return (!query || fields.some(f => f.includes(norm(query)))) &&
      (!account || norm(draft.username).replace(/^@/,'') === norm(account).replace(/^@/,'')) &&
      (!time || formsOfTime(draft.scheduledAt,r.profile?.tz).some(t=>t === norm(time).replace('t',' '))) &&
      (!title || norm(draft.title).includes(norm(title)));
  });
}
