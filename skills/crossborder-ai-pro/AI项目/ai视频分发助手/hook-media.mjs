import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { optionalJson, saveJson } from './ledger.mjs';

const run = promisify(execFile);
const options = { windowsHide: true, timeout: 300000, maxBuffer: 512000 };
const allowedMusic = /\.(?:mp3|wav|m4a|aac|ogg|flac)$/i;
const sha = data => createHash('sha256').update(data).digest('hex');

async function fileHash(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

export async function selectHookMusic(value, workflowDir, videoId) {
  if (value == null || value === false) return null;
  const library = path.join(workflowDir, 'scripts', 'fx', 'bgm');
  let track, volume = 0.18;
  if (value === true) {
    const entries = await readdir(library, {withFileTypes:true}).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    const names = entries.filter(f => f.isFile() && allowedMusic.test(f.name) && !f.name.startsWith('.')).map(f => f.name).sort();
    if (!names.length) throw Error('原助手配乐库还没有可用曲目，请指定本地音乐文件或关闭本批配乐');
    track = names[parseInt(sha(videoId).slice(0,8),16) % names.length];
  } else if (typeof value === 'string') track = value;
  else if (value && typeof value === 'object') {
    track = value.path ?? value.name;
    volume = value.volume ?? volume;
    if (value.path && !path.isAbsolute(value.path)) throw Error('指定配乐路径必须为绝对路径');
  }
  if (typeof track !== 'string' || !allowedMusic.test(track) || !Number.isFinite(volume) || volume <= 0 || volume > 1) throw Error('配乐需要有效的音频文件名及 0 到 1 的正音量');
  const explicit = path.isAbsolute(track);
  if (!explicit && path.basename(track) !== track) throw Error('曲库选曲只接收单个文件名');
  const actual = await realpath(explicit ? track : path.join(library,track));
  if (!explicit && path.relative(await realpath(library), actual) !== track) throw Error('选中的配乐文件超出原助手曲库');
  if (!(await stat(actual)).isFile()) throw Error('没有找到选中的配乐文件');
  return {name:path.basename(actual), path:actual, volume, sha256:await fileHash(actual)};
}

async function duplicateChecked(source, dest, expectedHash) {
  try { await copyFile(source,dest,constants.COPYFILE_EXCL); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (await fileHash(dest) !== expectedHash) throw Error('已经存在的原片备份与本次输入不同');
}

async function validate(ffmpeg, ffprobe, file, original, verifyAudio) {
  const info = async input => JSON.parse((await run(ffprobe,['-v','error','-show_entries','format=duration:stream=codec_type,codec_name,width,height','-of','json',input],options)).stdout);
  const [out,src] = await Promise.all([info(file),info(original)]);
  const video = out.streams.find(s=>s.codec_type === 'video'), previous = src.streams.find(s=>s.codec_type === 'video');
  const audio = out.streams.find(s=>s.codec_type === 'audio'), duration = Number(out.format.duration);
  if (!video || !previous || !audio || video.width !== previous.width || video.height !== previous.height ||
      !Number.isFinite(duration) || Math.abs(duration - Number(src.format.duration)) > 0.2) throw Error('后期改变了尺寸、时长或音轨');
  await run(ffmpeg,['-nostdin','-v','error','-xerror','-i',file,'-map','0:v:0','-map','0:a:0','-f','null','-'],options);
  if (verifyAudio) {
    // Hash the encoded audio packets, independent of MP4 metadata or interleaving.
    const audioHash = async input => (await run(ffmpeg,['-nostdin','-v','error','-i',input,'-map','0:a:0','-c','copy','-f','hash','-hash','sha256','-'],options)).stdout.trim();
    const [a,b] = await Promise.all([audioHash(original),audioHash(file)]);
    if (a !== b) throw Error('未配乐时，字幕处理改变了原声音轨');
  }
  return {duration,width:video.width,height:video.height,audioCodec:audio.codec_name,videoCodec:video.codec_name,decoded:true};
}

async function guardPublication(root,id) {
  const published = await optionalJson(path.join(root,'pub','published.json'));
  const rows = published?.items || [];
  if (!Array.isArray(rows) || rows.some(r => r.videoId === id && r.status !== 'failed')) throw Error('成片已有发布占用，不能修改其视频文件');
  const other = await optionalJson(path.join(root,'pub','other_channel.json'));
  if ((other?.ids || []).includes(id)) throw Error('成片已在其他渠道登记发布');
}

async function refreshArchive(workflowDir,root,id,digest) {
  const bin = [process.env.BUN,path.join(process.env.USERPROFILE || '', '.bun','bin','bun.exe'),
    path.join(process.env.USERPROFILE || '', '.cherrystudio','bin','bun.exe')].find(p=>p && existsSync(p));
  if (!bin) throw Error('无法登记成片，缺少分工助手的 Bun 运行时');
  const script = "const [mod,root,output,id] = process.argv.slice(1); const {registerVideo} = await import(mod); await registerVideo(root,output,id);";
  await run(bin,['--no-env-file','-e',script,pathToFileURL(path.join(workflowDir,'archive.ts')).href,root,path.join(root,'output'),id], options);
  const archive = await optionalJson(path.join(root,'pub','archive.json'));
  if (archive?.items?.[id]?.sha256 !== digest) throw Error('原助手尚未登记最终成片的正确 SHA-256');
}

// post_fx 渲染时会把表情和零宽字符滤掉，回执里的 hook 自然也就没有表情。
// 这里先做同样的清洗，hooks.json 与 done.json 才能逐字对上。
// 肤色修饰符（U+1F3FB..U+1F3FF）不属于 Extended_Pictographic，要单独清。
const cleanHook = value => String(value ?? '')
  .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D\u20E3]/gu, '')
  .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, '')
  .replace(/\s{2,}/g, ' ')
  .trim();

export async function applyHookMedia({production,runDir,workflowDir,hook,music=null}) {
  const text = cleanHook(typeof hook === 'string' ? hook : hook?.text);
  if (!text || !/[A-Za-z]/.test(text) || /[\p{Script=Han}\p{Script=Cyrillic}\p{Script=Arabic}]/u.test(text) ||
      /[\r\n\x00-\x1f]/.test(text)) throw Error('前三秒字幕需要单行英文钩子');
  const id = production.videoId;
  if (typeof id !== 'string' || !/^[\w-]+$/.test(id) || !production.approved) throw Error('需要原生审核成片编号');
  const root = await realpath(production.workbenchDir);
  const expectedRoot = await realpath(production.simulated ? path.join(runDir,'workbench') : workflowDir);
  const output = await realpath(path.join(root,'output',id + '.mp4'));
  if (root.toLowerCase() !== expectedRoot.toLowerCase() || path.relative(root,output) !== path.join('output',id+'.mp4') ||
      output.toLowerCase() !== (await realpath(production.videoPath)).toLowerCase()) throw Error('目标不是本次任务对应的原生输出文件');
  const folder = path.join(runDir,'hook-media');
  await mkdir(folder,{recursive:true});
  const manifest = path.join(folder,'result.json');
  let report = await optionalJson(manifest);
  // Pin a selected track even if the library gains or loses entries between retries.
  const musicRequest = JSON.stringify(music ?? false);
  const selected = report?.musicRequest === musicRequest ? report.music : await selectHookMusic(music,workflowDir,id);
  const signature = sha(JSON.stringify([id,text,selected?.sha256,selected?.volume]));
  if (report && signature !== report.signature) throw Error('本次成片已经绑定了具体字幕与配乐设置');
  let current = await fileHash(output);
  if (current !== production.videoSha256 && current !== report?.videoSha256) throw Error('成片与审核时指纹不一致');
  const toolDir = path.join(workflowDir,'.runtime','ffmpeg','bin');
  const ffmpeg = process.env.FFMPEG || 'ffmpeg', ffprobe = process.env.FFPROBE || 'ffprobe';
  const origDir = path.join(root,'output_orig');
  const backup = path.join(origDir,id+'.mp4');
  const donePath = path.join(origDir,'done.json');
  const nativeDone = await optionalJson(donePath);
  if (!report && nativeDone?.[id]) throw Error('原助手已后期处理该视频，请核对原片，避免重复叠字');
  if (!report) {
    await guardPublication(root,id);
    const work = await mkdtemp(path.join(folder,'render-'));
    const stage = path.join(work,'output');
    await mkdir(stage);
    const staged = path.join(stage,id+'.mp4');
    await copyFile(output,staged);
    if (await fileHash(staged) !== current) throw Error('渲染开始前原片发生变化');
    const hooks = path.join(work,'hooks.json');
    // Native FFmpeg uses inclusive between(t,start,end), so exclude the frame at exactly 3.000 s.
    const row = {hook:text,start:0,secs:2.999,arrow:false,arrowSecs:0,speed:1,source:'分发助手',...(selected && {bgm:selected.path})};
    await saveJson(hooks,{[id]:row});
    const privateOriginals = path.join(work,'originals');
    const args = ['-B',path.join(workflowDir,'scripts','post_fx.py'),'run','--only',id,'--hooks',hooks,'--output-dir',stage,
      '--backup-dir',privateOriginals,'--labels',path.join(root,'pub','labels.json'),'--ffmpeg',ffmpeg,'--ffprobe',ffprobe,'--no-arrow',
      ...(selected ? ['--bgm',selected.path,'--only-assigned','--bgm-volume',String(selected.volume)] : ['--no-bgm']),'--yes'];
    await run('python',args,{...options,env:{...process.env,PYTHONUTF8:'1'}});
    const renderRecord = (await optionalJson(path.join(privateOriginals,'done.json')))?.[id];
    if (!renderRecord || renderRecord.hook !== text || renderRecord.arrow || renderRecord.speed !== 1) throw Error('原助手未确认本片字幕后期完成');
    if (selected && await fileHash(selected.path) !== selected.sha256) throw Error('配乐在渲染中发生变化');
    if (!selected) {
      // Native post_fx caps the mux at rounded video duration. Restore every original
      // audio packet, including AAC priming/trailing packets at that boundary.
      const muxed = path.join(work,'full-original-audio.mp4');
      await run(ffmpeg,['-v','error','-nostdin','-i',staged,'-i',output,
        '-map','0:v:0','-map','1:a','-c','copy','-movflags','+faststart',muxed],options);
      await rename(muxed,staged);
    }
    const media = await validate(ffmpeg,ffprobe,staged,output,!selected);
    await mkdir(origDir,{recursive:true});
    await duplicateChecked(output,backup,current);
    report = {signature,videoId:id,text,start:0,seconds:3,musicRequest,music:selected,sourceSha256:current,
      videoSha256:await fileHash(staged),backup,staged,media,native:{...renderRecord,label:production.label || id,backup},createdAt:new Date().toISOString()};
    // Both hashes and a fully decoded render are durable before any native output is replaced.
    await saveJson(manifest,report);
  }
  if (current !== report.videoSha256) {
    if (current !== report.sourceSha256 || await fileHash(report.staged) !== report.videoSha256 ||
        await fileHash(backup) !== report.sourceSha256) throw Error('不能从当前文件状态恢复字幕处理');
    await guardPublication(root,id);
    const swap = output + '.' + randomUUID() + '.part';
    await copyFile(report.staged,swap,constants.COPYFILE_EXCL);
    if (await fileHash(swap) !== report.videoSha256 || await fileHash(output) !== current) throw Error('替换前成片指纹变化');
    await rename(swap,output);
    current = await fileHash(output);
    if (current !== report.videoSha256) throw Error('原生输出目录的成片指纹与后期结果不一致');
  }
  const done = await optionalJson(donePath) || {};
  if (done[id] && (done[id].hook !== text || done[id].backup !== backup)) throw Error('原生后期台账已有不同记录');
  if (!done[id]) await saveJson(donePath,{...done,[id]:report.native});
  await refreshArchive(workflowDir,root,id,current);
  return {...production,videoSha256:current,media:report.media,hookMedia:{...report,manifest},steps:[...new Set([...(production.steps||[]),'原助手单片后期：前三秒英文钩子，复核最终音画与上传文件指纹'])]};
}
