import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { optionalJson } from './ledger.mjs';

// post_fx.py writes at/label/backup, but no digest. expectedSha256 must come from
// the explicitly approved final for this videoId, independently of this read.
export async function verifyFinal(workflowDir, videoId, expectedSha256) {
  if (typeof videoId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(videoId)) throw Error('视频 ID 无效');
  const done = await optionalJson(path.join(workflowDir, 'output_orig', 'done.json'));
  const entry = done && Object.hasOwn(done, videoId) ? done[videoId] : null;
  if (!entry?.at || !entry.label || typeof entry.backup !== 'string' || path.basename(entry.backup) !== videoId + '.mp4') {
    throw Error(`${videoId} 尚无可核对的原助手后期完成记录，请先完成这条成片的后期`);
  }
  if (typeof expectedSha256 !== 'string' || !/^[a-f\d]{64}$/i.test(expectedSha256)) {
    throw Error(`${videoId} 的后期记录没有成片哈希，请先登记该视频已审核最终版的 SHA-256`);
  }
  const output = await realpath(path.join(workflowDir, 'output'));
  const filename = videoId + '.mp4';
  const file = await realpath(path.join(output, filename));
  if (path.relative(output, file) !== filename) throw Error(`${videoId} 的成片不在原助手对应的输出文件`);
  const info = await stat(file);
  if (!info.isFile() || !info.size) throw Error(`${videoId} 的最终成片为空或无效`);
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(file)) digest.update(bytes);
  const sha256 = digest.digest('hex');
  if (sha256 !== expectedSha256.toLowerCase()) throw Error(`${videoId} 当前输出与已审核最终版的 SHA-256 不一致`);
  return { videoId, sha256, processedAt: entry.at, label: entry.label, bytes: info.size };
}
