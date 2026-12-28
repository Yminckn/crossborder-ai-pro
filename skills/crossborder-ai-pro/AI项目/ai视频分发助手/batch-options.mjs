export function batchOptions(args, saved = {}) {
  let candidates = saved.candidates || [];
  if (args.candidate) {
    candidates = args.candidate.map(token => {
      const match = /^(autonimbus|kanhai):(.+)$/.exec(token.trim());
      if (!match || !match[2].trim()) throw Error('本批模型写作 渠道:模型ID，每个优先选项单独使用 --candidate');
      return {provider:match[1], model:match[2].trim()};
    });
    if (new Set(candidates.map(c=>JSON.stringify(c))).size !== candidates.length) throw Error('本批渠道和模型重复');
  }
  let music = saved.music ?? false;
  if (args.music !== undefined) {
    const musicName = args.music.trim();
    if (!musicName) throw Error('配乐请用 auto、none 或本批曲名');
    music = musicName==='auto' ? true : musicName==='none' ? false : musicName;
  }
  return {candidates, music};
}

export function generationIssues(record) {
  return (record.generationAttempts || record.production?.generationAttempts || [])
    .filter(a => !['succeeded','running'].includes(a.status))
    .map(({provider,model,status,reason,videoId})=>({script:record.section, traceCode:record.traceCode,provider,model,status,reason,videoId}));
}
