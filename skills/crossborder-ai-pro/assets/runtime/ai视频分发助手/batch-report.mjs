import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { hash, optionalJson, readJson, runsRoot } from './ledger.mjs';

const states = {
  ready:'等待生成', approved:'成片已审', prepared:'草稿已校验', submitting:'提交回执待核对',
  scheduled:'已排期', published:'已发布', failed:'发布失败', unresolved:'发布结果待核对',
  generation_unavailable:'生成候选不可用', generation_failed:'生成失败',
  generation_unresolved:'生成回执待核对', generation_blocked:'生成待处理',
};
const terminalErrors = new Set(['failed','generation_unavailable','generation_failed']);

function cell(text) {
  return String(text ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    .replaceAll('|','&#124;').replace(/\s+/g,' ').trim() || '—';
}

function localLink(file) {
  if (!file) return '—';
  const normalized = file.replaceAll('\\','/').replace(/^[a-z]:\//i, match => '/' + match);
  return '[提示词](<' + normalized.replaceAll('>','%3E').replaceAll('<','%3C') + '>)';
}

function when(timestamp, zone) {
  if (!timestamp) return '—';
  return new Intl.DateTimeFormat('sv-SE',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})
    .format(new Date(timestamp)) + ' ' + zone;
}

export function formatReport(request, entries) {
  const count = pred => entries.filter(({r}) => pred(r)).length;
  const published = count(r=>r.state==='published');
  const scheduled = count(r=>r.state==='scheduled');
  const failed = count(r=>terminalErrors.has(r.state));
  const reasonRows = [];
  const rows = entries.map(({r,s,attempts}) => {
    const user = r.draft?.username || r.receipt?.username;
    const post = r.receipt?.platformPostId;
    const hasPost = r.state==='published' && /^\d+$/.test(post || '') && /^[a-z0-9_.]+$/i.test(user || '');
    const reasons = attempts.filter(a=>['unavailable','failed','blocked','unresolved'].includes(a.status))
      .map(a=>[a.provider,a.model,a.reason].filter(Boolean).join(' · '));
    if (!['scheduled','published'].includes(r.state) && r.lastError && !reasons.some(v=>v.includes(r.lastError))) reasons.push(r.lastError);
    if (r.state==='failed') {
      const detail = r.receipt?.reason || r.receipt?.error || r.receipt?.remoteStatus;
      if (detail) reasons.push(detail);
    }
    if (reasons.length) reasonRows.push('- ' + cell(r.section) + '（' + cell(r.traceCode) + '） ' + cell([...new Set(reasons)].join(' / ')));
    const values = [cell(r.section || s?.title),cell(r.scriptId || s?.id),cell(r.traceCode),cell(r.production?.label),cell(s?.durationSeconds),cell(states[r.state] || r.state),cell(user ? '@'+user : null),
      when(r.draft?.scheduledAt || r.receipt?.scheduledAt,r.draft?.scheduledTz || r.profile?.tz || 'America/Los_Angeles'),
      cell(r.receipt?.postId), hasPost ? '[TikTok 作品](https://www.tiktok.com/@'+user+'/video/'+post+')' : '—',localLink(r.promptFile)];
    return '| '+values.join(' | ')+' |';
  });
  const lines = ['# 本批发布台账','',cell(request),'',
    '共 '+entries.length+' 条，已发布 '+published+' 条，已排期 '+scheduled+' 条，失败或无可用候选 '+failed+' 条，其他待处理 '+(entries.length-published-scheduled-failed)+' 条。','',
    '| 脚本 | 提示词编号 | 视频编号 | 工作台视频编号 | 时长（秒） | 结果 | 账号 | 排期（当地） | 灵途任务号 | 平台作品 | 提示词快照 |',
    '| --- | --- | --- | --- | ---: | --- | --- | --- | --- | --- | --- |', ...rows];
  if (reasonRows.length) lines.push('','## 失败或待核对原因','',...reasonRows);
  return lines.join('\n')+'\n';
}

export async function batchReport(request, persist=false) {
  if (!request?.trim()) throw Error('需要本批指令编号 --request');
  const key = hash(request);
  const batch = await readJson(path.join(runsRoot,'requests',key+'.json'));
  const entries = await Promise.all(batch.entries.map(async entry=>{
    if (!/^LT-[0-9A-F]{16}$/.test(entry.traceCode)) throw Error('批次中的追踪编号无效');
    const dir=path.join(runsRoot,'live',entry.traceCode);
    const r=await optionalJson(path.join(dir,'record.json')) || entry;
    const s=await optionalJson(path.join(dir,'script.json'));
    const progress=await optionalJson(path.join(dir,'generation-choice.json'));
    return {r,s,attempts:progress?.attempts || r.generationAttempts || []};
  }));
  const report=formatReport(request,entries);
  if (!persist) return report;
  const dir=path.join(runsRoot,'reports');
  const file=path.join(dir,key+'.md');
  await mkdir(dir,{recursive:true});
  const temp=file+'.'+randomUUID()+'.tmp';
  await writeFile(temp,report,{flag:'wx'});
  await rename(temp,file);
  return file;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const [, ,flag,request,option]=process.argv;
    if (flag!=='--request' || (option && option!=='--write')) throw Error('用法：node batch-report.mjs --request 批次编号 [--write]');
    console.log(await batchReport(request,option==='--write'));
  } catch(e) {
    console.error(e.message);
    process.exitCode=1;
  }
}
