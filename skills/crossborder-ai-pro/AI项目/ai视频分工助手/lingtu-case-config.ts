import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const configDir = (root: string) => join(root, 'pub', 'imagetext', '.settings');
const configFile = (root: string) => join(configDir(root), 'lingtu-creation.dpapi');
const cached = new Map<string, { encoded: string; value: string }>();

function protect(value: string, saving: boolean): string {
  if (process.platform !== 'win32') throw new Error('此系统请通过 LINGTU_CLI_KEY 配置灵途创作 Key。');
  const operation = saving
    ? '[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($value), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))'
    : '[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($value), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))';
  return execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $value=[Console]::In.ReadToEnd(); [Console]::Write(" + operation + ')'],
    { input: value, encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['pipe', 'pipe', 'ignore'] }).trim();
}

export function caseKeyStatus(root: string) {
  const fromEnv = Boolean(process.env.LINGTU_CLI_KEY?.trim());
  return { configured: fromEnv || existsSync(configFile(root)), fromEnv };
}

export function loadCaseKey(root: string): string {
  const env = process.env.LINGTU_CLI_KEY?.trim();
  if (env) return env;
  if (!existsSync(configFile(root))) return '';
  const encoded = readFileSync(configFile(root), 'utf8');
  const previous = cached.get(root);
  if (previous?.encoded === encoded) return previous.value;
  const value = protect(encoded, false);
  cached.set(root, { encoded, value });
  return value;
}

export function saveCaseKey(root: string, value: string) {
  const encoded = protect(value, true);
  const file = configFile(root);
  mkdirSync(configDir(root), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, encoded, { flag: 'wx', mode: 0o600 });
  renameSync(tmp, file);
  cached.set(root, { encoded, value });
  return caseKeyStatus(root);
}
