import { request } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = dirname(fileURLToPath(import.meta.url));
const STORAGE = join(ROOT, '.tmp');
function bunExecutable() {
  const profile = process.env.USERPROFILE || '';
  const candidates = [process.env.BUN, join(profile, '.bun', 'bin', 'bun.exe'), join(profile, '.cherrystudio', 'bin', 'bun.exe')];
  const found = spawnSync('where.exe', ['bun'], { encoding: 'utf8', windowsHide: true });
  candidates.push(...String(found.stdout || '').trim().split(/\r?\n/));
  const executable = candidates.find(path => path && existsSync(path));
  if (!executable) throw new Error('找不到 Bun，无法启动真实后端。');
  return executable;
}
function workspaceEnvironment(port) {
  // Preserve the project's existing environment and .env configuration.
  const env = { ...process.env, PORT: String(port) };
  for (const [key, file] of [['FFMPEG', 'ffmpeg.exe'], ['FFPROBE', 'ffprobe.exe']]) {
    const local = join(ROOT, '.runtime', 'ffmpeg', 'bin', file);
    if (!env[key] && existsSync(local)) env[key] = local;
  }
  return env;
}
function checkedPort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('服务端口必须是 1024–65535。');
  }
  return port;
}
function canonical(path) {
  const value = realpathSync(path);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}
export function probeWorkspace(value = 8787) {
  const port = checkedPort(value);
  return new Promise((resolveProbe, rejectProbe) => {
    const req = request({ hostname: '127.0.0.1', port, path: '/api/workspace/health', method: 'GET', agent: false }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 16384) response.destroy(new Error('健康检查响应过大。'));
      });
      response.on('error', rejectProbe);
      response.on('end', () => {
        try {
          const health = JSON.parse(body);
          if (response.statusCode !== 200 || health.app !== 'video-workbench' || health.mode !== 'live' ||
              health.sandbox !== false || health.port !== port || typeof health.root !== 'string' ||
              canonical(health.root) !== canonical(ROOT)) throw new Error('service mismatch');
          resolveProbe(health);
        } catch {
          rejectProbe(new Error(`端口 ${port} 被其他服务占用，未停止或修改该服务。`));
        }
      });
    });
    req.setTimeout(1500, () => req.destroy(new Error(`端口 ${port} 的服务没有及时响应，请稍后重试。`)));
    req.on('error', error => error.code === 'ECONNREFUSED' ? resolveProbe(false) : rejectProbe(error));
    req.end();
  });
}
export async function ensureWorkspace(value = 8787) {
  const port = checkedPort(value);
  const url = `http://127.0.0.1:${port}/`;
  const existing = await probeWorkspace(port);
  if (existing) return { url, reused: true, pid: existing.pid };
  mkdirSync(STORAGE, { recursive: true });
  if (canonical(dirname(realpathSync(STORAGE))) !== canonical(ROOT)) {
    throw new Error('启动日志目录必须位于当前项目内部。');
  }
  const executable = bunExecutable();
  const logPath = join(STORAGE, 'launcher.log');
  const log = openSync(logPath, 'a');
  let child;
  try {
    child = spawn(executable, ['--no-install', join(ROOT, 'server.ts')], {
      cwd: ROOT, detached: true, windowsHide: true, stdio: ['ignore', log, log],
      env: workspaceEnvironment(port),
    });
  } finally { closeSync(log); }
  let spawnError;
  let childExited = false;
  child.on('error', error => { spawnError = error; });
  child.on('exit', () => { childExited = true; });
  child.unref();
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    // A simultaneous launcher may have won the bind; reuse the same service.
    const ready = await probeWorkspace(port);
    if (ready) return { url, reused: ready.pid !== child.pid, pid: ready.pid };
    if (childExited) throw new Error(`服务未启动，请查看 ${logPath}`);
    await delay(100);
  }
  throw new Error(`服务启动超时，请查看 ${logPath}`);
}
function openPage(url) {
  return new Promise((resolveOpen, rejectOpen) => {
    const child = spawn('explorer.exe', [url], { windowsHide: true, detached: true, stdio: 'ignore' });
    child.once('error', rejectOpen);
    child.once('spawn', () => { child.unref(); resolveOpen(); });
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = await ensureWorkspace(process.env.WORKSPACE_PORT || process.env.PORT || 8787);
    console.log(result.reused ? '视频工作台已在运行，直接打开现有页面。' : '视频工作台已启动，在后台运行。');
    console.log(result.url);
    if (!process.argv.includes('--no-open')) {
      try { await openPage(result.url); }
      catch { console.log('无法自动打开浏览器，请手动打开上面的地址。'); }
    }
  } catch (error) {
    console.error('视频工作台启动失败：' + error.message);
    process.exitCode = 1;
  }
}
