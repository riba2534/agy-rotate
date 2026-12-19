// 仅在已观察到文件存在、随后紧邻普通 macOS agy 的钥匙串刷新而消失时恢复。
// 普通缺失（包括没有刷新证据的 /logout）仍交给原有护栏处理。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loginActive } from './core.js';
import { parseGlogTime } from './service.js';

const MAX_AGE_MS = 10_000;
const HEAD_BYTES = 16_384;
const TAIL_BYTES = 65_536;
const REFRESH_RE = /\bbrowser\.go:\d+\]\s+token refreshed, new expiry=/i;
const FORCE_FILE_RE = /Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set/i;
const LOGOUT_RE = /\blogout\b|\bsign(?:ing|ed)?[ -]?out\b|keyringAuth:.*(?:remov|delet)/i;

function readPart(file, offset, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size);
    const count = fs.readSync(fd, buf, 0, size, offset);
    return buf.subarray(0, count).toString('utf8');
  } finally { fs.closeSync(fd); }
}

function recentLogout(historyFile, since, now) {
  try {
    const st = fs.statSync(historyFile);
    if (!st.isFile() || st.mtimeMs < since - 1000) return false;
    for (const line of readPart(historyFile, Math.max(0, st.size - TAIL_BYTES), Math.min(st.size, TAIL_BYTES)).split('\n')) {
      try {
        const entry = JSON.parse(line);
        if (typeof entry.display === 'string' && /^\s*\/logout(?:\s|$)/i.test(entry.display)
          && Number(entry.timestamp) >= since - 1000 && Number(entry.timestamp) <= now + 1000) return true;
      } catch { /* 截断行或无关记录 */ }
    }
  } catch { /* 没有历史文件 */ }
  return false;
}

// 只观察进程名称和文件存储开关；不记录或返回进程环境中的其他内容。
export function isLiveUnforcedAgy(logFile) {
  if (process.platform !== 'darwin') return false;
  try {
    const pids = execFileSync('/usr/sbin/lsof', ['-t', '--', logFile], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })
      .trim().split(/\s+/).filter(id => /^\d+$/.test(id));
    for (const pid of pids) {
      const command = execFileSync('/bin/ps', ['-p', pid, '-o', 'comm='], { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (path.basename(command) !== 'agy') continue;
      const env = execFileSync('/bin/ps', ['eww', '-p', pid, '-o', 'command='], { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] });
      if (!/(?:^|\s)(?:HOME|SHELL)=/.test(env)) continue; // 环境不可读时不推断
      if (/(?:^|\s)AGY_CLI_FORCE_FILE_TOKEN_STORAGE=(?:true|1)(?:\s|$)/i.test(env)) continue;
      return true;
    }
  } catch { /* 无法确认进程时保留暂停 */ }
  return false;
}

// 信号只包含文件名和时间的哈希，不返回日志内容或凭证。
export function findKeyringRefresh({ logDir, historyFile, observedAt, now = Date.now(), platform = process.platform, verifyProcess = isLiveUnforcedAgy }) {
  if (platform !== 'darwin' || !Number.isFinite(observedAt) || now < observedAt || now - observedAt > MAX_AGE_MS) return null;
  if (recentLogout(historyFile, observedAt, now)) return null;
  let entries;
  try { entries = fs.readdirSync(logDir, { withFileTypes: true }); } catch { return null; }
  const candidates = [];
  let logoutSeen = false;
  for (const entry of entries) {
    if (!entry.isFile() || !/^cli-.*\.log$/.test(entry.name)) continue;
    const file = path.join(logDir, entry.name);
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs < observedAt - 1000) continue;
      const tail = readPart(file, Math.max(0, st.size - TAIL_BYTES), Math.min(st.size, TAIL_BYTES));
      const lines = tail.split('\n');
      let hasRefresh = false;
      let refreshAt = 0;
      for (const line of lines) {
        const at = parseGlogTime(line, now);
        if (at === null || at < observedAt - 250 || at > now + 250) continue;
        if (LOGOUT_RE.test(line)) logoutSeen = true;
        if (REFRESH_RE.test(line) && at >= refreshAt) { hasRefresh = true; refreshAt = at; }
      }
      if (!hasRefresh) continue;
      const head = readPart(file, 0, Math.min(st.size, HEAD_BYTES));
      if (!FORCE_FILE_RE.test(head)) candidates.push({ file, name: entry.name, at: refreshAt });
    } catch { /* 无法读取的日志不作为证据 */ }
  }
  if (logoutSeen || recentLogout(historyFile, observedAt, now)) return null;
  for (const c of candidates.sort((a, b) => b.at - a.at)) {
    if (!verifyProcess(c.file)) continue;
    return { id: crypto.createHash('sha256').update(`${c.name}:${c.at}`).digest('hex'), at: c.at };
  }
  return null;
}

export async function restoreAfterKeyringRefresh({ store, observed, signal, now = Date.now() }) {
  if (!observed || !signal || now - signal.at > MAX_AGE_MS || now < signal.at - 250) return { restored: false };
  return store.updateState(state => {
    const cfg = store.readConfig();
    const active = state.active;
    const account = store.getAccount(active);
    const meta = state.meta?.[active] || {};
    if (!cfg.keyringRefreshRecovery || !cfg.autoRotate || loginActive(state, now)
      || !active || active !== observed.active || state.tokenFileHash !== observed.hash
      || state.lastKeyringRecoverySignal === signal.id || store.readTokenFile().exists
      || !account || account.disabled || meta.invalid || meta.suspended || meta.verification
      || String(account.tokenFile?.id_token_email || '').toLowerCase() !== active
      || !account.tokenFile?.token?.refresh_token
      || recentLogout(path.join(store.paths.agyDir, 'history.jsonl'), observed.at, now)) return { restored: false };
    state.tokenFileHash = store.writeTokenFile(account.tokenFile);
    state.tokenFileMissing = false;
    state.lastKeyringRecoverySignal = signal.id;
    store.event('token-restored', '检测到普通 agy 钥匙串刷新后文件凭证消失，已恢复当前 rotate 账号', { email: active });
    return { restored: true, email: active };
  });
}
