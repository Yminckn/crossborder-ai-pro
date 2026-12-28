import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { registerVideo, sha256File } from './archive.ts';
import { ensureImportedApproved } from './publisher.ts';
import { cleanProductContext, type ProductContext } from './product-context.ts';
import MarketCatalog from './workbench-markets.js';

const MAX_BYTES = 120 * 1024 * 1024;
const EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv']);
const INPUT_OPTIONS = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm'];
export const EXTERNAL_ID = /^EXT-[A-F0-9]{12}$/;
type Ctx = { root: string; outputDir: string };
type ImportMeta = {
  id: string; label: string; source: 'external_upload'; original_name: string; source_sha256: string;
  import_key: string; imported_at: number; submitted_at: number; market: string;
  product: string; product_context: ProductContext | null; seconds: number; size: string;
};
type Result = { ok: true; id: string; label: string; original_name: string; market: string; duplicate: boolean };
const pending = new Map<string, Promise<Result>>();

class ImportError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function mediaTool(command: string, args: string[], timeout: number) {
  let proc;
  try {
    proc = Bun.spawn([command, '-v', 'error', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', windowsHide: true });
  } catch { throw new ImportError(503, '无法启动 FFmpeg / FFprobe，请检查工作台的媒体工具'); }
  const timer = setTimeout(() => proc.kill(), timeout);
  try {
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0) throw new ImportError(422, '视频无法读取或转换，请检查文件能否完整播放');
    return stdout;
  } finally { clearTimeout(timer); }
}

async function probeMedia(input: string) {
  const probe = await mediaTool(process.env.FFPROBE || 'ffprobe', [
    ...INPUT_OPTIONS, '-show_entries',
    'stream=index,codec_type,codec_name,pix_fmt,width,height:stream_disposition=attached_pic:format=format_name,duration:format_tags=major_brand',
    '-of', 'json', input,
  ], 30000);
  const { streams = [], format = {} } = JSON.parse(probe);
  const video = streams.find((s: any) => s.codec_type === 'video' && !s.disposition?.attached_pic && s.width > 0 && s.height > 0);
  const audio = streams.find((s: any) => s.codec_type === 'audio');
  const seconds = Number(format.duration);
  if (!video) throw new ImportError(422, '文件中没有可编辑的视频画面');
  return { streams, video, audio, format, seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : 0 };
}

// Workbench playback, export and post_fx all consume an MP4. Keep compatible MP4 bytes intact,
// remux compatible streams from other containers, and encode only the incompatible streams.
async function prepareMedia(input: string, normalized: string) {
  const { streams, video, audio, format, seconds } = await probeMedia(input);
  const copyVideo = video.codec_name === 'h264' && ['yuv420p', 'yuvj420p'].includes(video.pix_fmt);
  const copyAudio = !audio || audio.codec_name === 'aac';
  const isMp4 = String(format.format_name).split(',').includes('mp4') && String(format.tags?.major_brand || '').trim() !== 'qt';
  const ffmpeg = process.env.FFMPEG || 'ffmpeg';
  if (isMp4 && seconds && copyVideo && copyAudio && streams.length === (audio ? 2 : 1)) {
    await mediaTool(ffmpeg, ['-nostdin', '-xerror', ...INPUT_OPTIONS, '-i', input, '-map', '0:' + video.index,
      '-map', '0:a?', '-abort_on', 'empty_output', '-f', 'null', '-'], 10 * 60 * 1000);
    return { file: input, seconds, size: video.width + 'x' + video.height };
  }
  const args = ['-nostdin', '-xerror', ...INPUT_OPTIONS, '-i', input, '-map', '0:' + video.index];
  if (audio) args.push('-map', '0:' + audio.index);
  if (copyVideo) args.push('-c:v', 'copy');
  else args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p');
  args.push(...(copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']));
  await mediaTool(ffmpeg, [...args, '-abort_on', 'empty_output', '-movflags', '+faststart', '-f', 'mp4', normalized], 10 * 60 * 1000);
  // Browser recordings may omit container duration. The finalized MP4 contains its real timeline,
  // and may have different dimensions after rotation or padding.
  const result = await probeMedia(normalized);
  if (!result.seconds) throw new ImportError(422, '转换后的成片缺少可用时长');
  return { file: normalized, seconds: result.seconds, size: result.video.width + 'x' + result.video.height };
}

// Only reuse an ID whose full import key matches. If a short ID already belongs to a different
// file, move to the next section of the digest, without renaming an existing video.
function findSlot(ctx: Ctx, key: string) {
  for (let i = 0; i + 12 <= key.length; i += 12) {
    const id = 'EXT-' + key.slice(i, i + 12).toUpperCase();
    const metaFile = join(ctx.root, 'meta', id + '.json');
    const videoFile = join(ctx.outputDir, id + '.mp4');
    if (!existsSync(metaFile)) {
      if (!existsSync(videoFile)) return { id, metaFile, videoFile, meta: null };
      continue;
    }
    const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as ImportMeta;
    if (meta.source === 'external_upload' && meta.import_key === key) return { id, metaFile, videoFile, meta };
  }
  throw new ImportError(409, '成片编号冲突，未覆盖已有文件');
}

async function commitImport(ctx: Ctx, input: string, normalized: string, key: string, sourceHash: string,
  originalName: string, market: string, product: ProductContext | null, reviewFirst: boolean): Promise<Result> {
  let slot = findSlot(ctx, key);
  const duplicate = !!slot.meta && existsSync(slot.videoFile) && statSync(slot.videoFile).size > 0;
  if (!duplicate) {
    const media = await prepareMedia(input, normalized);
    slot = findSlot(ctx, key); // Another file may have claimed a short ID during transcoding.
    if (!slot.meta) {
      const now = Date.now();
      slot.meta = { id: slot.id, label: slot.id, source: 'external_upload', original_name: originalName, source_sha256: sourceHash,
        import_key: key, imported_at: now, submitted_at: now, market, product: product?.title || '', product_context: product,
        seconds: media.seconds, size: media.size };
      const tmp = slot.metaFile + '.tmp';
      try {
        writeFileSync(tmp, JSON.stringify(slot.meta, null, 2));
        renameSync(tmp, slot.metaFile);
      } finally { rmSync(tmp, { force: true }); }
    }
    // The metadata reserves this ID first. If the move or registration fails, retry completes
    // the same record; once a playable file exists, a repeat upload never replaces edited bytes.
    renameSync(media.file, slot.videoFile);
  }
  const meta = slot.meta!;
  await registerVideo(ctx.root, ctx.outputDir, slot.id, { status: 'imported', seconds: String(meta.seconds), size: meta.size });
  if (!reviewFirst) ensureImportedApproved(ctx, slot.id);
  return { ok: true, id: slot.id, label: slot.id, original_name: meta.original_name, market: meta.market, duplicate };
}

export async function importExternalVideo(req: Request, ctx: Ctx): Promise<Response> {
  // Both scratch names lack .mp4 so an in-progress file is never listed as a finished video.
  const input = join(ctx.outputDir, '.import-' + randomUUID() + '.part');
  const normalized = input + '.normalized';
  try {
    if (Number(req.headers.get('content-length')) > MAX_BYTES + 1024 * 1024) throw new ImportError(413, '单条成片最大 120 MB');
    let form: FormData;
    try { form = await req.formData(); } catch { throw new ImportError(400, '无法读取上传的表单'); }
    const file = form.get('file');
    const market = MarketCatalog.get(form.get('market'))?.key;
    if (!market) throw new ImportError(400, '请先选择本批国家');
    if (!(file instanceof File) || !file.size) throw new ImportError(400, '请选择非空视频文件');
    if (file.size > MAX_BYTES) throw new ImportError(413, '单条成片最大 120 MB');
    const name = basename(file.name.replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!name || !EXTENSIONS.has(extname(name).toLowerCase())) throw new ImportError(415, '支持 MP4、M4V、MOV、WebM 和 MKV 视频');
    const context = form.get('product_context');
    let product: ProductContext | null = null;
    if (context) {
      if (typeof context !== 'string') throw new ImportError(400, '产品信息格式无效');
      try { product = cleanProductContext(JSON.parse(context)); } catch { throw new ImportError(400, '产品信息格式无效'); }
    }
    mkdirSync(ctx.outputDir, { recursive: true });
    mkdirSync(join(ctx.root, 'meta'), { recursive: true });
    await Bun.write(input, file);
    const sourceHash = await sha256File(input);
    const key = createHash('sha256').update(JSON.stringify([market, product?.title || '', sourceHash])).digest('hex');
    const pendingKey = join(ctx.root, key);
    const running = pending.get(pendingKey);
    if (running) return Response.json({ ...(await running), duplicate: true });
    const task = commitImport(ctx, input, normalized, key, sourceHash, name, market, product, form.get('reviewFirst') === 'true');
    pending.set(pendingKey, task);
    try { return Response.json(await task); } finally { pending.delete(pendingKey); }
  } catch (err: any) {
    const status = err instanceof ImportError ? err.status : 500;
    return Response.json({ error: { code: 'video_import_failed', message: err?.message || '成片导入失败' } }, { status });
  } finally {
    rmSync(input, { force: true });
    rmSync(normalized, { force: true });
  }
}
