// 成片档案：每个保存到本地的成片登记 SHA-256、大小、保存时间和上游创建时间，方便以后复盘，也用来把发布记录关联回本地文件。
// 登记在 pub/archive.json；成片文件和文件名不动，不含任何密钥，也不会发给外部服务。
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';

const ID_RE = /^[A-Za-z0-9_-]+$/;
export type ArchiveItem = { sha256: string; bytes: number; savedAt: number; createdAt?: number; status?: string; seconds?: string; size?: string };
export type ArchiveInfo = { createdAt?: number; status?: string; seconds?: string; size?: string };

const arcFile = (root: string) => join(root, 'pub', 'archive.json');

export function loadArchive(root: string): Record<string, ArchiveItem> {
  try {
    const d = JSON.parse(readFileSync(arcFile(root), 'utf8'));
    return d && typeof d.items === 'object' && d.items ? d.items : {};
  } catch { return {}; }
}

function saveArchive(root: string, items: Record<string, ArchiveItem>) {
  mkdirSync(join(root, 'pub'), { recursive: true });
  const file = arcFile(root);
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify({ updated_at: Date.now(), items }, null, 2));
  renameSync(tmp, file);
}

// 按块读文件算 SHA-256（小写 hex），和发布时 presign 用的算法一致，所以同一个文件两处得到同一个值。
export async function sha256File(file: string): Promise<string> {
  const h = new Bun.CryptoHasher('sha256');
  for await (const chunk of Bun.file(file).stream()) h.update(chunk);
  return h.digest('hex');
}

// 登记一个成片：文件大小没变就沿用已算过的指纹；算哈希期间不占着档案文件，写入前重新读一遍再合并。
export async function registerVideo(root: string, outputDir: string, id: string, info: ArchiveInfo = {}): Promise<void> {
  if (!ID_RE.test(id)) return;
  const file = join(outputDir, id + '.mp4');
  if (!existsSync(file)) return;
  const st = statSync(file);
  if (st.size <= 0) return;
  const have = loadArchive(root)[id];
  const sha = have && have.sha256 && have.bytes === st.size ? have.sha256 : await sha256File(file);
  const items = loadArchive(root);
  const prev = items[id];
  const next: ArchiveItem = { ...(prev || {}), sha256: sha, bytes: st.size, savedAt: prev && prev.savedAt ? prev.savedAt : Math.round(st.mtimeMs) };
  if (info.createdAt) next.createdAt = info.createdAt;
  if (info.status) next.status = info.status;
  if (info.seconds) next.seconds = info.seconds;
  if (info.size) next.size = info.size;
  if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
  items[id] = next;
  saveArchive(root, items);
}

// 给 output/ 里还没登记（或大小变了）的成片补登记，返回新登记的数量。
export async function registerAll(root: string, outputDir: string): Promise<number> {
  let n = 0;
  let files: string[] = [];
  try { files = readdirSync(outputDir).filter(f => f.endsWith('.mp4')); } catch { return 0; }
  const items = loadArchive(root);
  for (const f of files) {
    const id = f.slice(0, -4);
    if (!ID_RE.test(id)) continue;
    let size = 0;
    try { size = statSync(join(outputDir, f)).size; } catch { continue; }
    if (size <= 0) continue;
    const have = items[id];
    if (have && have.sha256 && have.bytes === size) continue;
    await registerVideo(root, outputDir, id);
    n++;
  }
  return n;
}
