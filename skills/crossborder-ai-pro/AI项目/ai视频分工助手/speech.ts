import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_SPEAKER = 'zh_female_vv_uranus_bigtts';
const MODEL = 'seed-tts-2.0';
// 合成使用音色模型资源。volc.seedtts.* 是用量和计费资源。
const DEFAULT_RESOURCE = MODEL;
type Config = Record<string, unknown>;
type Runner = (args: string[], key?: string, input?: string) => Promise<string>;

export function speechSettings(cfg: Config) {
  return {
    provider: cfg.voice_provider === 'volcengine' ? 'volcengine' : 'elevenlabs',
    speaker: String(cfg.speech_speaker || DEFAULT_SPEAKER),
    resourceId: String(cfg.speech_resource_id || DEFAULT_RESOURCE),
    hasKey: !!speechKey(cfg),
    envKey: !!process.env.VOLCENGINE_SPEECH_API_KEY?.trim(),
  };
}

function speechKey(cfg: Config) {
  return process.env.VOLCENGINE_SPEECH_API_KEY?.trim() || String(cfg.volcengine_speech_key || '').trim();
}

export function speechPatch(body: any): Config {
  if (!['elevenlabs', 'volcengine'].includes(body?.provider)) throw new Error('请选择配音服务');
  const patch: Config = { voice_provider: body.provider };
  if (body.provider === 'elevenlabs') return patch;
  const speaker = String(body.speaker || '').trim() || DEFAULT_SPEAKER;
  const resource = String(body.resourceId || '').trim() || DEFAULT_RESOURCE;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{0,58}$/.test(speaker)) throw new Error('火山音色 ID 格式不正确');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(resource) || resource.startsWith('volc.')) throw new Error('请填写音色对应的模型资源 ID，例如 seed-tts-2.0');
  const key = String(body.apiKey || '').trim();
  if (key && (!/^[\x21-\x7e]{8,1024}$/.test(key) || process.env.VOLCENGINE_SPEECH_API_KEY?.trim()))
    throw new Error('请检查 Speech API Key 格式或本机环境变量');
  if (key) patch.volcengine_speech_key = key;
  else if (body.useSso === true) patch.volcengine_speech_key = null;
  return { ...patch, speech_speaker: speaker, speech_resource_id: resource };
}

// 直接调用 npm 的官方启动器。Windows 下不拼接 cmd 命令行，授权码只经标准输入传递。
export const runSpeech: Runner = (args, key, input) => new Promise((resolve, reject) => {
  const npmRun = join(process.env.APPDATA || '', 'npm', 'node_modules', '@volcengine', 'speech-cli', 'lib', 'run.js');
  const npm = process.platform === 'win32' && !!process.env.APPDATA && existsSync(npmRun);
  const env = { ...process.env };
  if (key) env.VOLCENGINE_SPEECH_API_KEY = key;
  else delete env.VOLCENGINE_SPEECH_API_KEY;
  const child = execFile(npm ? 'node.exe' : 'speech-cli', npm ? [npmRun, ...args] : args,
    { env, windowsHide: true, timeout: args[0] === 'tts' ? 150000 : 35000, maxBuffer: 1024 * 1024, encoding: 'utf8' },
    (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      // 不把 CLI 原始输出、授权链接、文件路径或密钥发给浏览器。
      const reason = err.code === 'ENOENT' ? '未找到火山引擎 Speech CLI，请检查本机安装'
        : args[0] === 'auth' ? '火山账号授权未完成，请重新登录或使用 Speech API Key'
        : /403|permission|forbidden|not granted|not enable/i.test(stderr) ? '请确认已开通语音合成服务，并核对音色和资源 ID'
        : /401|unauthori[sz]ed|invalid.*key|authentication/i.test(stderr) ? '火山鉴权失败，请核对 Speech API Key 或重新登录'
        : /429|quota|balance/i.test(stderr) ? '火山配音额度或并发受限，请检查资源包和服务状态'
        : '火山配音未完成，请核对账号、音色、资源 ID 和请求记录后再试';
      reject(new Error(reason));
    });
  child.stdin?.on('error', () => {});
  child.stdin?.end(input || '');
});

async function cliJson(run: Runner, args: string[], key?: string, input?: string) {
  const raw = await run(args, key, input);
  try { return JSON.parse(raw); } catch { throw new Error('Speech CLI 未返回有效结果'); }
}

async function checkCli(run: Runner) {
  const version = (await run(['--version'])).match(/speech-cli version ([\w.-]+) \(volcengine\)/)?.[1];
  if (!version) throw new Error('请安装火山引擎国内版 Speech CLI');
  return version;
}

export async function speechStatus(cfg: Config, run = runSpeech) {
  const version = await checkCli(run);
  const auth = await cliJson(run, ['auth', 'status']);
  return { ...speechSettings(cfg), version, sso: auth.logged_in === true || auth.can_refresh === true };
}

export async function speechLogin(code?: string, run = runSpeech) {
  await checkCli(run);
  const args = ['auth', 'login', '--no-browser'];
  if (code !== undefined) {
    if (!/^[\x21-\x7e]{1,2048}$/.test(code)) throw new Error('请输入本次火山授权码');
    await run([...args, '--code', '-'], undefined, code + '\n');
    return { ok: true };
  }
  const login = await cliJson(run, args);
  const url = new URL(login.authorize_url);
  if (url.origin !== 'https://signin.volcengine.com' || url.pathname !== '/authorize/oauth/authorize')
    throw new Error('火山登录地址异常，请检查本机 CLI');
  return { url: url.href };
}

export async function synthesizeSpeech(cfg: Config, body: any, dir: string,
  duration: (path: string) => Promise<number>, run = runSpeech) {
  const text = String(body?.text || '').replace(/\r\n?/g, '\n').trim();
  const voice = String(body?.voiceId || '').trim();
  if (!text || text.length > 5000) throw new Error('配音文案需要 1 至 5000 个字符');
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{0,58}$/.test(voice)) throw new Error('火山音色 ID 格式不正确');
  const status = await speechStatus(cfg, run);
  if (status.provider !== 'volcengine') throw new Error('请先在设置中启用火山引擎配音');
  if (!status.hasKey && !status.sso) throw new Error('请先在设置中登录火山引擎或保存 Speech API Key');
  const key = speechKey(cfg);
  const label = String(body.name || 'voice').replace(/[^A-Za-z0-9_\u4e00-\u9fa5-]+/g, '_').slice(0, 28);
  const id = randomUUID();
  const file = 'volc-' + label + '-' + id + '.mp3';
  const output = join(dir, file);
  const script = join(dir, id + '.txt');
  mkdirSync(dir, { recursive: true });
  writeFileSync(script, text, { flag: 'wx', mode: 0o600 });
  try {
    const receipt = await cliJson(run, ['tts', '--model', MODEL, '--speaker', voice, '--resource-id', status.resourceId,
      '--auth', key ? 'api-key' : 'sso', '--text-file', script, '--format', 'mp3', '--output', output, '--timeout', '2m'], key);
    if (!receipt?.audio_file || !existsSync(output) || !statSync(output).size) throw new Error('火山未返回有效音频，请先核对请求记录');
    const seconds = await duration(output);
    if (!(seconds > 0)) throw new Error('文件已保留，无法读取音频时长，请检查 FFprobe 和配音库');
    return { ok: true, file, bytes: statSync(output).size, chars: text.length, dur: Math.round(seconds * 10) / 10,
      voice, provider: 'volcengine', model: MODEL };
  } finally { if (existsSync(script)) unlinkSync(script); }
}
