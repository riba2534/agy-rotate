// 每个账号一个 agy 影子数据目录（~/.gemini/agy-rotate/<账号>/）：
// - 独立隔离：凭证文件、日志目录、installation_id（每账号持久独立 UUIDv4，避免多号并发共用同一设备标识）、
//   presence / crashes / last_check.timestamp；
// - 软链共享：conversations/、brain/、conversation_summaries.db*、jetbox_summaries_proto.pb、settings.json 等，
//   保证换号后仍能接着原会话继续。
// agy acp 用 --app-data-dir agy-rotate/<账号>（相对 ~/.gemini 解析；传绝对路径会被拼到 ~/.gemini 下）指向这里。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './store.js';

const TOKEN = 'antigravity-oauth-token';
const INSTALLATION_ID = 'installation_id';
// 不共享的条目：凭证、日志、设备安装 ID、在线状态与崩溃上报目录
const PRIVATE_DIRS = ['log', 'presence', 'crashes'];
const PRIVATE = new Set([TOKEN, INSTALLATION_ID, 'cli.log', 'last_check.timestamp', ...PRIVATE_DIRS]);

export function shadowSlug(email) {
  return String(email).toLowerCase().replace(/[^a-z0-9._-]/g, '_');
}

export function shadowDir(paths, email) {
  return path.join(paths.shadowRoot, shadowSlug(email));
}

// 传给 agy acp 的 --app-data-dir（相对 gemini 目录）
export function appDataDirArg(paths, email) {
  return path.relative(paths.geminiDir, shadowDir(paths, email));
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function isUuid(text) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(text || '').trim());
}

// 为该影子目录确保一份独立持久的 installation_id（若旧版本曾建为软链指向主目录，则解除软链并生成新的独立 UUIDv4）
export function ensurePrivateInstallationId(dir) {
  const file = path.join(dir, INSTALLATION_ID);
  let stat = null;
  try { stat = fs.lstatSync(file); } catch { /* 不存在 */ }
  if (stat?.isSymbolicLink()) {
    fs.unlinkSync(file);
    stat = null;
  }
  if (stat?.isFile()) {
    try {
      const existing = fs.readFileSync(file, 'utf8').trim();
      if (isUuid(existing)) return existing;
    } catch { /* 重新生成 */ }
  }
  const id = crypto.randomUUID();
  writeFileAtomic(file, id, 0o600);
  return id;
}

// 将旧版本遗留的私有目录/文件软链迁移为该账号独立目录/文件
function ensurePrivateEntries(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const sub of PRIVATE_DIRS) {
    const p = path.join(dir, sub);
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) fs.unlinkSync(p);
    } catch { /* 不存在 */ }
    fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  }
  const ts = path.join(dir, 'last_check.timestamp');
  try {
    if (fs.lstatSync(ts).isSymbolicLink()) fs.unlinkSync(ts);
  } catch { /* 不存在 */ }
  ensurePrivateInstallationId(dir);
}

// 建好 / 补齐影子目录，并保证里面的凭证是账号池里的这个账号
export function ensureShadow(paths, account) {
  const dir = shadowDir(paths, account.email);
  ensurePrivateEntries(dir);
  for (const name of fs.readdirSync(paths.agyDir)) {
    if (PRIVATE.has(name) || name.endsWith('.tmp')) continue;
    const link = path.join(dir, name);
    let stat = null;
    try { stat = fs.lstatSync(link); } catch { /* 不存在 */ }
    if (stat?.isSymbolicLink()) continue;
    // agy 用临时文件 + rename 写根目录文件时会把软链换成普通文件：先把较新的内容带回主目录，再恢复软链
    if (stat?.isFile()) syncBackFile(paths, dir, name);
    else if (stat) continue;
    try { fs.symlinkSync(path.join(paths.agyDir, name), link); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const tokenPath = path.join(dir, TOKEN);
  const current = readJson(tokenPath);
  const want = account.tokenFile;
  const currentExp = Date.parse(current?.token?.expiry || '') || 0;
  const wantExp = Date.parse(want?.token?.expiry || '') || 0;
  // 影子里的 refresh_token 变了（重新登录）、账号不一致、或保险箱里有更新鲜的 access_token 时覆盖；否则保留 agy 刷新过的更新 token
  if (!current || current.token?.refresh_token !== want?.token?.refresh_token || String(current.id_token_email || '').toLowerCase() !== account.email || wantExp > currentExp) {
    writeFileAtomic(tokenPath, JSON.stringify(want), 0o600);
  }
  return dir;
}

function syncBackFile(paths, dir, name) {
  const shadowFile = path.join(dir, name);
  const mainFile = path.join(paths.agyDir, name);
  try {
    const s = fs.statSync(shadowFile);
    let m = null;
    try { m = fs.statSync(mainFile); } catch { /* 主目录没有 */ }
    if (!m || s.mtimeMs > m.mtimeMs) {
      const tmp = `${mainFile}.agy-rotate.${process.pid}.tmp`;
      fs.copyFileSync(shadowFile, tmp);
      fs.chmodSync(tmp, s.mode & 0o777);
      fs.renameSync(tmp, mainFile);
    }
    fs.rmSync(shadowFile, { force: true });
  } catch { /* 下轮再试 */ }
}

// 守护进程定期调用：带回根目录被 rename 替换掉的文件；返回各影子目录里 agy 刷新过的凭证，供同步回账号池
export function scanShadows(paths) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(paths.shadowRoot); } catch { return out; }
  for (const slug of names) {
    const dir = path.join(paths.shadowRoot, slug);
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (PRIVATE.has(e.name) || !e.isFile() || e.name.endsWith('.tmp')) continue;
      syncBackFile(paths, dir, e.name);
      try { fs.symlinkSync(path.join(paths.agyDir, e.name), path.join(dir, e.name)); } catch { /* 已存在 */ }
    }
    const token = readJson(path.join(dir, TOKEN));
    if (token?.id_token_email) out.push({ dir, slug, tokenFile: token, email: String(token.id_token_email).toLowerCase() });
  }
  return out;
}

// 影子目录里的 agy 日志：acp-server-<时间>-<pid>.log
export function shadowLogDirs(paths) {
  try {
    return fs.readdirSync(paths.shadowRoot).map(slug => path.join(paths.shadowRoot, slug, 'log')).filter(d => fs.existsSync(d));
  } catch {
    return [];
  }
}
