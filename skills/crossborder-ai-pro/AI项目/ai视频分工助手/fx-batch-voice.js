'use strict';

// 批量口播与单条卡片共用配音服务。先记生成回执，再绑定音轨，保存失败可接着用同一个文件。
window.createFxBatchVoice = function ({ el, note, post, selectedRows, refreshRow, refreshFiles, saveVoice, demo, isBusy, setBusy, getMarket }) {
  const voice = el('select', { 'aria-label': '批量配音音色' });
  const custom = el('input', { placeholder: '或手填音色 ID', 'aria-label': '批量配音音色 ID', style: 'width:170px' });
  const status = el('p', { className: 'muted', role: 'status' });
  const button = el('button', { type: 'button', className: 'sm', onclick: run,
    'data-workspace-real': '生成勾选项配音', 'data-workspace-mock': '模拟生成勾选项配音' },
    demo() ? '模拟生成勾选项配音' : '生成勾选项配音');
  const element = el('details', { style: 'margin:8px 0' },
    el('summary', null, '按各条文案生成 AI 配音'),
    el('div', { className: 'row', style: 'margin-top:8px;align-items:center' }, voice, custom, button), status);
  let busy = false;
  const receipts = new Map();
  const isVolc = () => !demo() && window.workbenchSpeech?.provider === 'volcengine';

  // 同一标签页刷新后，仍能接着绑定文件或提示先核对未拿到回执的请求。
  function receiptKey(id) { return 'fxBatchVoice:' + (demo() ? 'demo:' : 'live:') + id; }
  function remember(id, receipt) {
    const key = receiptKey(id);
    if (receipt) receipts.set(key, receipt);
    else receipts.delete(key);
    try {
      if (receipt) window.sessionStorage.setItem(key, JSON.stringify(receipt));
      else window.sessionStorage.removeItem(key);
    } catch { /* 禁用会话存储时，本页仍可恢复。 */ }
  }
  function readReceipt(id) {
    const key = receiptKey(id);
    if (receipts.has(key)) return receipts.get(key);
    try { return JSON.parse(window.sessionStorage.getItem(key)); } catch { return null; }
  }
  function setVoices(voices) {
    const previous = voice.value;
    if (!voices?.length) custom.value = '';
    voice.textContent = '';
    voice.append(el('option', { value: '' }, '选择音色'));
    for (const v of voices || []) {
      voice.append(el('option', { value: v.id }, v.name + (v.lang ? ' · ' + v.lang : '') + (v.gender ? ' / ' + v.gender : '')));
    }
    if ((voices || []).some(item => item.id === previous)) voice.value = previous;
    else if (isVolc() && voices?.length) voice.value = voices[0].id;
  }
  function setDisabled(disabled) {
    button.disabled = voice.disabled = custom.disabled = !!disabled || busy;
  }
  function collect(rows) {
    const queue = [];
    let existing = 0;
    let missing = 0;
    for (const row of rows) {
      const id = row.v.id;
      if (row.voiceFile) {
        existing++;
        remember(id, null);
        continue;
      }
      const receipt = readReceipt(id);
      const text = String(row.voiceTa.value || '').trim();
      if (receipt?.patch?.voice || text) queue.push({ row, id, text, receipt });
      else missing++;
    }
    return { queue, skipped: '已有配音 ' + existing + ' 条，缺口播文案 ' + missing + ' 条' };
  }
  function applyVoice(row, patch) {
    row.voiceFile = patch.voice;
    row.voiceText = patch.voiceText;
    row.voiceId = patch.voiceId;
    row.voiceStart = patch.voiceStart;
    row.voiceSecs = patch.voiceSecs;
    const fromVolc = patch.voiceId.startsWith('volc_');
    const id = fromVolc === isVolc() ? (fromVolc ? patch.voiceId.slice(5) : patch.voiceId) : '';
    row.voiceSel.value = id;
    row.voiceIdIn.value = id;
    row.voiceFileSel.value = patch.voice;
    // 刷新后恢复的回执可能是较早的口播。保留用户刚输入的新文案。
    if (!row.voiceTa.value.trim()) row.voiceTa.value = patch.voiceText;
    refreshRow(row);
  }
  async function run() {
    if (busy || isBusy()) return;
    const rows = selectedRows();
    if (!rows.length) return note(status, '先勾选要配音的成片。');
    const { queue, skipped } = collect(rows);
    if (!queue.length) return note(status, '没有待生成的配音。' + skipped + '。');
    const toGenerate = queue.filter(item => !item.receipt?.patch);
    const voiceId = String(custom.value.trim() || voice.value || '').trim();
    const volc = isVolc();
    if (volc && toGenerate.length && voiceId.length > 59) return note(status, '火山音色 ID 不能超过 59 个字符。', 'bad');
    if (toGenerate.length && !/^[A-Za-z0-9_-]{1,64}$/.test(voiceId)) return note(status, '请选择音色或输入有效的音色 ID。', 'bad');
    const chars = toGenerate.reduce((sum, item) => sum + item.text.length, 0);
    const waiting = queue.length - toGenerate.length;
    const uncertain = toGenerate.filter(item => item.receipt?.sent);
    const summary = (demo() ? '模拟生成 ' : volc ? '将使用火山引擎生成 ' : '将使用 ElevenLabs 生成 ') + toGenerate.length + ' 条配音，共 ' + chars + ' 个文案字符。';
    const caution = uncertain.length ? '\n上次请求结果未确认：' + uncertain.map(item => item.row.v.label || item.id).join('、')
      + (demo() ? '。请先核对测试配音文件库。' : '。请先核对配音文件库，再次生成可能重复扣费。') : '';
    if (!window.confirm(summary + (waiting ? '\n另有 ' + waiting + ' 个已生成文件只需保存绑定。' : '')
      + '\n跳过' + skipped + '。' + caution + '\n继续？')) return;
    busy = true;
    setBusy(true);
    setDisabled(true);
    let done = 0;
    try {
      for (const item of queue) {
        const { row, id, text } = item;
        const label = row.v.label || id;
        let patch = item.receipt?.patch;
        note(status, '正在处理 ' + (done + 1) + ' / ' + queue.length + ' · ' + label);
        try {
          if (!patch) {
            remember(id, { sent: true });
            const audio = await post(volc ? '/api/speech/tts' : '/api/el/tts', { text, voiceId, videoId: id, market: getMarket?.(), name: label + '-voice' });
            if (!audio?.file) throw new Error('没有收到音频文件名');
            const duration = Number(audio.dur) || Math.max(1, Math.round(text.length / 14 * 10) / 10);
            const end = row.effDur() || Infinity;
            const seconds = Math.min(end, Math.max(0.5, duration));
            patch = { voice: audio.file, voiceText: text, voiceId: volc ? 'volc_' + voiceId : voiceId,
              voiceStart: Math.max(0, Math.min(row.voiceStart || 0, end - seconds)), voiceSecs: seconds };
            remember(id, { patch });
            refreshFiles({ name: audio.file, size: audio.bytes || 0, dur: Number(audio.dur) || 0, at: Date.now() });
          }
          await saveVoice(row, patch);
          applyVoice(row, patch);
          remember(id, null);
          done++;
          note(row.voiceSt, '已绑定 ' + patch.voice, 'ok');
        } catch (err) {
          const rejected = ['no_key', 'invalid_key', 'missing_permission', 'empty_text', 'text_too_long', 'bad_voice', 'bad_model', 'quota_exceeded', 'bad_market', 'video_market_mismatch'].includes(err.code);
          if (!patch && rejected) remember(id, null);
          let failure = demo() ? '请先核对测试配音文件库。' : '请先核对配音文件库和配音服务的请求记录。';
          if (rejected) failure = '修正后可继续生成。';
          if (patch) failure = '文件 ' + patch.voice + ' 已生成。再次执行会继续绑定这个文件。';
          note(row.voiceSt, err.message + '。' + failure, 'bad');
          note(status, '已完成 ' + done + ' / ' + queue.length + '，在 ' + label + ' 停止。' + err.message + '。' + failure, 'bad');
          return;
        }
      }
      note(status, '已绑定 ' + done + ' 条配音。跳过' + skipped + '。', 'ok');
    } finally {
      busy = false;
      setDisabled(false);
      setBusy(false);
    }
  }
  setVoices([]);
  return { element, setVoices, setDisabled };
};
