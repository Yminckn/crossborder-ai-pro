import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { hash, optionalJson, saveJson } from './ledger.mjs';
import { runProduction } from './production.mjs';

export function normalizeCandidates(candidates) {
  if (!Array.isArray(candidates) || !candidates.length) throw Error('本批需要明确授权有顺序的渠道与模型');
  const seen = new Set();
  return candidates.map(candidate => {
    const { provider, model } = candidate || {};
    if (!['kanhai', 'autonimbus'].includes(provider) || typeof model !== 'string' || !model.trim()) throw Error('每项需要有效的渠道和确切模型 ID');
    const key = JSON.stringify([provider,model.trim()]);
    if (seen.has(key)) throw Error('本批渠道与模型清单出现重复项');
    seen.add(key);
    return { provider, model:model.trim() };
  });
}

function failure(attempt, attempts) {
  return Object.assign(Error(attempt.reason || '本条生成未完成'), { generationStatus:attempt.status, videoId:attempt.videoId, generationAttempts:attempts });
}

export async function runGeneration(options, plan, runner = runProduction) {
  const candidates = normalizeCandidates(plan?.candidates);
  const allowPaidFallback = plan.allowPaidFallback ?? false;
  if (typeof allowPaidFallback !== 'boolean') throw Error('本批二次扣费授权需要 true 或 false');
  const { script, settings } = options;
  const workflowDir = await realpath(options.workflowDir);
  const file = path.join(options.runDir,'generation-choice.json');
  const signature = hash(JSON.stringify([options.mode, workflowDir, script.id, hash(script.prompt), script.refs, script.referenceSha256,
    settings.seconds, settings.size, settings.product, settings.market, candidates, allowPaidFallback]));
  const state = await optionalJson(file) || { signature, candidates, allowPaidFallback, attempts:[] };
  if (state.signature !== signature) throw Error('恢复的生成记录与本批授权、脚本、渠道顺序或工作区不一致');
  const attempts = state.attempts;
  for (const [i, candidate] of candidates.entries()) {
    // Preserve compatibility with single-provider runs using the original state filename.
    const runDir = i === 0 ? options.runDir : path.join(options.runDir,'generation-options',String(i+1));
    let attempt = attempts[i];
    if (attempt?.status === 'unavailable' || (attempt?.status === 'failed' && allowPaidFallback)) continue;
    if (attempt?.status === 'failed') throw failure(attempt,attempts);
    if (!attempt) {
      attempt = { ...candidate, scriptId:script.id, scriptTitle:script.title, status:'running', reason:null, videoId:null, at:new Date().toISOString() };
      attempt.updatedAt = attempt.at;
      attempts.push(attempt);
      await saveJson(file,state);
    }
    // For ambiguous creates, only resume polling with the task ID from the native checkpoint.
    const previous = await optionalJson(path.join(runDir,'production-state.json'));
    if (attempt.status === 'unresolved' && !previous?.videoId) throw failure(attempt,attempts);
    if (attempt.videoId && previous?.videoId !== attempt.videoId) {
      Object.assign(attempt,{status:'unresolved',reason:'已登记的任务号与本地生成检查点不一致，请核对原任务',updatedAt:new Date().toISOString()});
      await saveJson(file,state);
      throw failure(attempt,attempts);
    }
    let result;
    try {
      result = await runner({ ...options, workflowDir, runDir, settings:{...settings,...candidate} });
    } catch (error) {
      const checkpoint = await optionalJson(path.join(runDir,'production-state.json'));
      const marker = await optionalJson(path.join(runDir,'generation-attempt.json'));
      const status = error.generationStatus || (marker && !checkpoint?.videoId ? 'unresolved' : 'blocked');
      Object.assign(attempt, { status, reason:error.message, videoId:error.videoId || checkpoint?.videoId || null, updatedAt:new Date().toISOString() });
      await saveJson(file,state);
      if (status === 'unavailable' || (status === 'failed' && allowPaidFallback)) continue;
      throw failure(attempt,attempts);
    }
    Object.assign(attempt, { status:'succeeded', reason:null, videoId:result.videoId, updatedAt:new Date().toISOString() });
    await saveJson(file,state);
    return { ...result, ...candidate, generationAttempts:attempts };
  }
  throw failure(attempts.at(-1),attempts);
}
