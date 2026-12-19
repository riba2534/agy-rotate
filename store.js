// 磁盘状态：账号保险箱（每个账号一份 agy 凭证快照）、运行状态、事件日志、agy 凭证文件的原子读写。
// CLI 与守护进程都会写，所有读改写都在 withLock 里完成，锁内不做网络请求。

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from './core.js';

export function defaultPaths(env = process.env) {
  const home = env.HOME || os.homedir();
  const agyDir = env.AGY_ROTATE_AGY_DIR || path.join(home, '.gemini', 'antigravity-cli');
  const configDir = env.AGY_ROTATE_CONFIG_DIR || path.join(home, '.config', 'agy-rotate');
  const stateDir = env.AGY_ROTATE_STATE_DIR || path.join(home, '.local', 'state', 'agy-rotate');
  const geminiDir = path.dirname(agyDir);
  return {
    agyDir,
    geminiDir,
    shadowRoot: path.join(geminiDir, 'agy-rotate'),
    paseoLog: env.AGY_ROTATE_PASEO_LOG || path.join(home, '.paseo', 'daemon.log'),
    tokenFile: path.join(agyDir, 'antigravity-oauth-token'),
    agyLogDir: path.join(agyDir, 'log'),
    configDir,
    configFile: path.join(configDir, 'config.json'),
    accountsDir: path.join(configDir, 'accounts'),
    stateDir,
    stateFile: path.join(stateDir, 'state.json'),
    eventsFile: path.join(stateDir, 'events.jsonl'),
    requestsFile: path.join(stateDir, 'requests.jsonl'),
    quotaHistoryFile: path.join(stateDir, 'quota-history.jsonl'),
    lockDir: path.join(stateDir, 'lock'),
    controlTokenFile: path.join(stateDir, 'control.token'),
    backupDir: path.join(stateDir, 'backups'),
  };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// 同目录临时文件 + rename：读者要么看到旧内容要么看到新内容
export function writeFileAtomic(file, data, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, data, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`读取 ${file} 失败：${error.message}`);
  }
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export class Store {
  constructor(paths = defaultPaths()) {
    this.paths = paths;
  }

  // ---------------------------------------------------------------- 锁

  // mkdir 原子性做互斥，锁内写 owner（pid:token）：
  // 1) 持锁进程已死亡（ESRCH 且锁存在 >1s）时立即回收，不等 30s 导致其他进程 15s 超时；
  // 2) 释放时核对 owner，避免超时被回收后的老持锁者误删新持锁者的锁。
  async withLock(fn) {
    ensureDir(this.paths.stateDir);
    const ownerFile = path.join(this.paths.lockDir, 'owner');
    const token = `${process.pid}:${crypto.randomBytes(6).toString('hex')}`;
    const deadline = Date.now() + 15_000;
    const ownerDead = () => {
      try {
        const raw = fs.readFileSync(ownerFile, 'utf8').trim();
        const pid = Number(raw.split(':')[0]);
        if (!Number.isInteger(pid) || pid <= 0) return false;
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return error.code === 'ESRCH';
      }
    };
    for (;;) {
      try {
        fs.mkdirSync(this.paths.lockDir);
        try { fs.writeFileSync(ownerFile, token, { mode: 0o600 }); } catch { /* 锁已拿到 */ }
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          const age = Date.now() - fs.statSync(this.paths.lockDir).mtimeMs;
          if (age > 30_000 || (age > 1_000 && ownerDead())) {
            fs.rmSync(this.paths.lockDir, { recursive: true, force: true });
            continue;
          }
        } catch { /* 刚被释放 */ }
        if (Date.now() > deadline) throw new Error(`等锁超时：${this.paths.lockDir}`);
        await new Promise(resolve => setTimeout(resolve, 30 + Math.random() * 40));
      }
    }
    try {
      return await fn();
    } finally {
      try {
        const cur = fs.readFileSync(ownerFile, 'utf8').trim();
        if (cur === token) fs.rmSync(this.paths.lockDir, { recursive: true, force: true });
      } catch (error) {
        if (error.code !== 'ENOENT') fs.rmSync(this.paths.lockDir, { recursive: true, force: true });
      }
    }
  }

  // ---------------------------------------------------------------- 配置

  readConfig() {
    return normalizeConfig(readJson(this.paths.configFile, {}));
  }

  writeConfig(patch) {
    const current = readJson(this.paths.configFile, {});
    const next = normalizeConfig({ ...current, ...patch });
    writeFileAtomic(this.paths.configFile, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }

  // ---------------------------------------------------------------- 账号保险箱

  accountFile(email) {
    return path.join(this.paths.accountsDir, `${encodeURIComponent(email.toLowerCase())}.json`);
  }

  listAccounts() {
    let names = [];
    try {
      names = fs.readdirSync(this.paths.accountsDir).filter(n => n.endsWith('.json'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return names.map(n => readJson(path.join(this.paths.accountsDir, n), null)).filter(Boolean)
      .sort((a, b) => String(a.addedAt).localeCompare(String(b.addedAt)));
  }

  getAccount(email) {
    return email ? readJson(this.accountFile(email), null) : null;
  }

  saveAccount(account) {
    ensureDir(this.paths.accountsDir);
    writeFileAtomic(this.accountFile(account.email), `${JSON.stringify(account, null, 2)}\n`);
  }

  removeAccount(email) {
    fs.rmSync(this.accountFile(email), { force: true });
  }

  // 用户输入可以是邮箱、邮箱前缀或 list 里的序号
  resolveAccount(query) {
    const accounts = this.listAccounts();
    if (!query) return null;
    const q = String(query).toLowerCase();
    if (/^\d+$/.test(q) && Number(q) >= 1 && Number(q) <= accounts.length) return accounts[Number(q) - 1];
    const exact = accounts.find(a => a.email.toLowerCase() === q);
    if (exact) return exact;
    const prefix = accounts.filter(a => a.email.toLowerCase().startsWith(q));
    if (prefix.length === 1) return prefix[0];
    if (prefix.length > 1) throw new Error(`"${query}" 匹配到多个账号：${prefix.map(a => a.email).join(', ')}`);
    return null;
  }

  // ---------------------------------------------------------------- 运行状态

  readState() {
    const state = readJson(this.paths.stateFile, {});
    state.quota ??= {};
    state.meta ??= {};
    state.switches ??= [];
    state.sessionSticky ??= {};
    return state;
  }

  writeState(state) {
    state.switches = (state.switches || []).slice(-100);
    if (state.sessionSticky && typeof state.sessionSticky === 'object') {
      const entries = Object.entries(state.sessionSticky);
      if (entries.length > 3000) {
        const ts = v => (v?.updatedAt ? (Date.parse(v.updatedAt) || 0) : (v?.at ? (Date.parse(v.at) || 0) : 0));
        entries.sort((a, b) => ts(b[1]) - ts(a[1]));
        state.sessionSticky = Object.fromEntries(entries.slice(0, 3000));
      }
    }
    writeFileAtomic(this.paths.stateFile, `${JSON.stringify(state, null, 2)}\n`);
  }

  async updateState(fn) {
    return this.withLock(async () => {
      const state = this.readState();
      const result = await fn(state);
      this.writeState(state);
      return result;
    });
  }

  // ---------------------------------------------------------------- 事件

  event(type, message, extra = {}) {
    ensureDir(this.paths.stateDir);
    const line = JSON.stringify({ at: new Date().toISOString(), type, message, ...extra });
    fs.appendFileSync(this.paths.eventsFile, `${line}\n`, { mode: 0o600 });
    try {
      if (fs.statSync(this.paths.eventsFile).size > 1_000_000) {
        const lines = fs.readFileSync(this.paths.eventsFile, 'utf8').trim().split('\n');
        writeFileAtomic(this.paths.eventsFile, `${lines.slice(-2000).join('\n')}\n`);
      }
    } catch { /* 截断失败不影响主流程 */ }
  }

  // ---------------------------------------------------------------- 请求记录（ACP 中间层每一轮一条，不含提示词内容）

  appendRequest(record) {
    ensureDir(this.paths.stateDir);
    fs.appendFileSync(this.paths.requestsFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    try {
      // 超过 20MB 只留最近 5 万条
      if (fs.statSync(this.paths.requestsFile).size > 20_000_000) {
        const lines = fs.readFileSync(this.paths.requestsFile, 'utf8').trim().split('\n');
        writeFileAtomic(this.paths.requestsFile, `${lines.slice(-50_000).join('\n')}\n`);
      }
    } catch { /* 截断失败不影响记录 */ }
  }

  // 按文件修改时间缓存解析结果，统计和分页都从这里读
  readRequests() {
    let stat;
    try { stat = fs.statSync(this.paths.requestsFile); } catch { return []; }
    if (this.requestCache && this.requestCache.mtimeMs === stat.mtimeMs && this.requestCache.size === stat.size) return this.requestCache.list;
    const list = [];
    for (const line of fs.readFileSync(this.paths.requestsFile, 'utf8').split('\n')) {
      if (!line) continue;
      try { list.push(JSON.parse(line)); } catch { /* 半行 */ }
    }
    this.requestCache = { mtimeMs: stat.mtimeMs, size: stat.size, list };
    return list;
  }

  // 每次查额度成功记一条读数，额度估算要用到每一步变化（只记 5h / 周窗口齐全的 summary 结果）
  appendQuotaSample(sample) {
    ensureDir(this.paths.stateDir);
    fs.appendFileSync(this.paths.quotaHistoryFile, `${JSON.stringify(sample)}\n`, { mode: 0o600 });
    try {
      if (fs.statSync(this.paths.quotaHistoryFile).size > 10_000_000) {
        const lines = fs.readFileSync(this.paths.quotaHistoryFile, 'utf8').trim().split('\n');
        writeFileAtomic(this.paths.quotaHistoryFile, `${lines.slice(-30_000).join('\n')}\n`);
      }
    } catch { /* 截断失败不影响记录 */ }
  }

  readQuotaHistory() {
    let stat;
    try { stat = fs.statSync(this.paths.quotaHistoryFile); } catch { return []; }
    if (this.quotaCache && this.quotaCache.mtimeMs === stat.mtimeMs && this.quotaCache.size === stat.size) return this.quotaCache.list;
    const list = [];
    for (const line of fs.readFileSync(this.paths.quotaHistoryFile, 'utf8').split('\n')) {
      if (!line) continue;
      try { list.push(JSON.parse(line)); } catch { /* 半行 */ }
    }
    this.quotaCache = { mtimeMs: stat.mtimeMs, size: stat.size, list };
    return list;
  }

  readEvents(limit = 50) {
    try {
      const lines = fs.readFileSync(this.paths.eventsFile, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).map(line => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean).reverse();
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  // ---------------------------------------------------------------- agy 凭证文件

  // 返回 { exists, raw, hash, data, email, refreshToken }；文件正在被写时 JSON 可能不完整，data 为 null
  readTokenFile() {
    let raw;
    try {
      raw = fs.readFileSync(this.paths.tokenFile, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { exists: false };
      throw error;
    }
    let data = null;
    try { data = JSON.parse(raw); } catch { /* 写到一半 */ }
    const email = data?.id_token_email ? String(data.id_token_email).toLowerCase() : '';
    return { exists: true, raw, hash: sha256(raw), data, email, refreshToken: data?.token?.refresh_token || '' };
  }

  // 按 agy 自己的格式写（紧凑 JSON、0600）
  writeTokenFile(tokenFile) {
    const raw = JSON.stringify(tokenFile);
    writeFileAtomic(this.paths.tokenFile, raw, 0o600);
    return sha256(raw);
  }

  backupTokenFile(tag) {
    const current = this.readTokenFile();
    if (!current.exists) return null;
    ensureDir(this.paths.backupDir);
    const file = path.join(this.paths.backupDir, `antigravity-oauth-token.${tag}.${Date.now()}`);
    writeFileAtomic(file, current.raw, 0o600);
    // 只留最近 20 份
    const all = fs.readdirSync(this.paths.backupDir).sort();
    for (const old of all.slice(0, Math.max(0, all.length - 20))) fs.rmSync(path.join(this.paths.backupDir, old), { force: true });
    return file;
  }

  // ---------------------------------------------------------------- 控制令牌（网页 / API）

  controlToken() {
    try {
      return fs.readFileSync(this.paths.controlTokenFile, 'utf8').trim();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const token = crypto.randomBytes(24).toString('base64url');
    writeFileAtomic(this.paths.controlTokenFile, `${token}\n`, 0o600);
    return token;
  }
}
