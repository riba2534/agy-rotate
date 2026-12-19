// 账号池操作：同步 agy 凭证文件、查额度、切换账号、自动轮换。CLI 与守护进程共用。

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEAD_REASONS,
  UNUSABLE_REASONS,
  accountStatus,
  applyFailureToMeta,
  applySuccessToMeta,
  chooseAccountForAgent,
  classifyTokenFile,
  effectiveMaxSessions,
  fmtDuration,
  isBusy,
  isRamping,
  isStickyValid,
  isStrictSticky,
  isWarmupEnabled,
  isWindowUnused,
  loginActive,
  modelGroup,
  modelUnavailable,
  parseModelAvailability,
  pickWarmupModel,
  refreshSkipReason,
  parseModelsCatalog,
  parseQuotaSummary,
  pruneSessionSticky,
  rankCandidates,
  resumeBlocked,
  quotaShape,
  rotationBlocked,
  sessionConfig,
  spreadPoolAccounts,
  updateBurn,
  updateWarmupTracking,
  warmupCandidate,
} from './core.js';
import { PROXY_HANDLES_SINCE, PROXY_VERSION } from './acp-proxy.js';
import * as google from './google.js';
import { AgentRegistry, buildChildProxyEnv, makeProxyFetch, maskProxyUrl, normalizeProxyUrl, resolveEffectiveProxy } from './proxy-transport.js';
import { appDataDirArg, ensureShadow, scanShadows, shadowDir } from './shadow.js';
import { Store, writeFileAtomic } from './store.js';

// agy 写的 expiry 是 Go 的 RFC3339Nano + 本地时区，照着写，避免它读到不认识的格式
export function goTime(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}000000${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

const ACCESS_MARGIN_MS = 5 * 60_000;
const LOGIN_SESSION_MS = 10 * 60_000;
const PROJECT_FAIL_BACKOFF_MS = 60_000;

// 粘贴内容可以是完整回调地址（http://127.0.0.1:51121/oauth-callback?state=…&code=…）、只有查询串，或者只有授权码
export function parseCallbackInput(input) {
  const text = String(input || '').trim();
  if (!text) return {};
  if (/[?&]?(code|error)=/.test(text)) {
    const query = text.includes('?') ? text.slice(text.indexOf('?') + 1) : text;
    const params = new URLSearchParams(query.split('#')[0]);
    return { code: params.get('code') || '', state: params.get('state') || '', error: params.get('error') || '' };
  }
  return { code: text, state: '', error: '' };
}

const MAX_LIVE_CHECKS_PER_TICK = 3;

export function agyBinary(env = process.env) {
  if (env.AGY_ROTATE_AGY_BIN) return env.AGY_ROTATE_AGY_BIN;
  const candidates = [path.join(os.homedir(), '.local', 'bin', 'agy'), ...String(env.PATH || '').split(':').map(d => path.join(d, 'agy'))];
  for (const c of candidates) {
    if (!c) continue;
    try {
      const real = fs.realpathSync(c);
      if (fs.statSync(real).size > 1024 * 1024) return real;
    } catch { /* 下一个 */ }
  }
  return null;
}

export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// 构建 ppid → childPids 索引，避免 snapshot() 里按会话数重复扫描进程表。
// Linux 一次性读 /proc；macOS 用一次 `ps -eo pid=,ppid=,state=` 全表（同样排除僵尸进程）。
export function scanChildPids() {
  const map = new Map();
  if (process.platform === 'linux') {
    let entries;
    try { entries = fs.readdirSync('/proc'); } catch { return map; }
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
        const end = stat.lastIndexOf(')');
        if (end < 0) continue;
        const fields = stat.slice(end + 2).split(' ');
        const state = fields[0];
        const parent = Number(fields[1]);
        if (state === 'Z' || state === 'X' || !parent) continue;
        let list = map.get(parent);
        if (!list) { list = []; map.set(parent, list); }
        list.push(Number(name));
      } catch { /* 进程刚退出 */ }
    }
    return map;
  }
  if (process.platform === 'darwin') {
    let out;
    try {
      out = execFileSync('/bin/ps', ['-eo', 'pid=,ppid=,state='], { encoding: 'utf8', timeout: 5000 });
    } catch { return map; }
    for (const line of out.split('\n')) {
      const f = line.trim().split(/\s+/);
      if (f.length < 3) continue;
      const pid = Number(f[0]);
      const parent = Number(f[1]);
      const state = f[2];
      // macOS ps 的 state 以 Z 开头即僵尸（可能带 + 等修饰符）；X 为 dying/dead
      if (!pid || !parent || state.startsWith('Z') || state === 'X') continue;
      let list = map.get(parent);
      if (!list) { list = []; map.set(parent, list); }
      list.push(pid);
    }
    return map;
  }
  return map;
}

// 找出 ppid 的存活子进程（排除僵尸进程），用于检测 agy 内部仍在跑的后台命令/子代理任务
export function childPidsOf(ppid, childMap = null) {
  if (!ppid) return [];
  if (childMap) return childMap.get(Number(ppid)) || [];
  return scanChildPids().get(Number(ppid)) || [];
}

// glog 时间戳（例如 I1123 02:02:14.123456）转本地 epoch ms；忽略不涉及实际执行的常规心跳日志
const AGY_EXEC_LOG_RE = /v1internal:streamGenerateContent|Monitor agy_tool_safety|LLM Monitor|runner\.go:\d+|cascade_manager\.go|SEND_USER_CASCADE_MESSAGE|Tool confirmation|subagent|invoke_subagent|send_message/i;
const GLOG_TS_RE = /^[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/;
const agyLogCache = new Map(); // file -> { mtimeMs, size, lastAt }

export function parseGlogTime(line, now = Date.now()) {
  const m = GLOG_TS_RE.exec(line);
  if (!m) return null;
  const ref = new Date(now);
  const year = ref.getFullYear();
  const build = y => new Date(y, Number(m[1]) - 1, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number((m[6] || '0').slice(0, 3).padEnd(3, '0'))).getTime();
  // 处理跨年边界：挑离 now 最近的那一年
  let best = build(year);
  for (const cand of [build(year - 1), build(year + 1)]) {
    if (Math.abs(cand - now) < Math.abs(best - now)) best = cand;
  }
  return best;
}

// 检查 agy 进程对应的 acp-server-*-<pid>.log 末尾最近 windowMs 内是否有真实模型/工具/子代理执行记录
export function agyLogActivity(paths, email, agyPid, { now = Date.now(), windowMs = 600_000 } = {}) {
  if (!agyPid) return { active: false, lastAt: null };
  const dirs = [...(email ? [path.join(shadowDir(paths, email), 'log')] : []), paths.agyLogDir].filter(Boolean);
  let logFile = '';
  let stat = null;
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    const name = names.find(n => n.endsWith(`-${agyPid}.log`));
    if (!name) continue;
    const f = path.join(dir, name);
    try {
      stat = fs.statSync(f);
      logFile = f;
      break;
    } catch { /* 继续 */ }
  }
  if (!logFile || !stat || now - stat.mtimeMs > windowMs) return { active: false, lastAt: null };
  const cached = agyLogCache.get(logFile);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    const ts = cached.lastAt;
    return ts !== null && now - ts <= windowMs && ts <= now + 60_000
      ? { active: true, lastAt: ts }
      : { active: false, lastAt: null };
  }
  const len = Math.min(stat.size, 64 * 1024);
  if (!len) return { active: false, lastAt: null };
  const buf = Buffer.alloc(len);
  let fd;
  try {
    fd = fs.openSync(logFile, 'r');
    fs.readSync(fd, buf, 0, len, stat.size - len);
  } catch {
    return { active: false, lastAt: null };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* 忽略 */ }
  }
  let foundTs = null;
  const lines = buf.toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!AGY_EXEC_LOG_RE.test(line)) continue;
    const ts = parseGlogTime(line, now);
    if (ts !== null) { foundTs = ts; break; }
  }
  if (agyLogCache.size >= 200) agyLogCache.delete(agyLogCache.keys().next().value);
  agyLogCache.set(logFile, { mtimeMs: stat.mtimeMs, size: stat.size, lastAt: foundTs });
  if (foundTs !== null && now - foundTs <= windowMs && foundTs <= now + 60_000) {
    return { active: true, lastAt: foundTs };
  }
  return { active: false, lastAt: null };
}

// 综合判定 agy 进程是否仍在执行后台任务（主会话 ACP 已返回 end_turn 但子代理/子进程仍在跑）
export function agyProcessActivity(paths, binding, { now = Date.now(), logWindowMs = 600_000, childMap = null } = {}) {
  const agyPid = binding?.agyPid;
  if (!agyPid || !pidAlive(agyPid)) return { active: false, childPids: [], logActive: false, logLastAt: null, reason: '' };
  const childPids = childPidsOf(agyPid, childMap);
  const logAct = agyLogActivity(paths, binding.runningEmail || binding.email, agyPid, { now, windowMs: logWindowMs });
  const reasons = [];
  if (childPids.length) reasons.push(`agy 有 ${childPids.length} 个运行中的子进程`);
  if (logAct.active) reasons.push(`agy 日志 ${fmtDuration(Math.max(0, now - logAct.lastAt))}前仍有模型/工具调用`);
  return {
    active: childPids.length > 0 || logAct.active,
    childPids,
    logActive: logAct.active,
    logLastAt: logAct.lastAt,
    reason: reasons.join('；'),
  };
}

// 每个账号上仍在运行的 Paseo 会话数
export function liveCounts(state) {
  const counts = {};
  for (const binding of Object.values(state.agents || {})) {
    if (pidAlive(binding.pid)) counts[binding.email] = (counts[binding.email] || 0) + 1;
  }
  return counts;
}

function publicAccount(account) {
  const { tokenFile, access, proxyUrl, ...rest } = account;
  void tokenFile;
  void access;
  return {
    ...rest,
    hasProxy: Boolean(proxyUrl),
    proxyDisplay: maskProxyUrl(proxyUrl || ''),
    maxSessions: Number(account.maxSessions) > 0 ? Math.round(Number(account.maxSessions)) : 0,
    weight: Number(account.weight) > 0 ? Number(account.weight) : 1,
    autoWarmup: account.autoWarmup === true ? true : account.autoWarmup === false ? false : null,
  };
}

export class Rotator {
  constructor({ store = new Store(), fetchImpl = fetch, now = () => Date.now(), paseo = null, clientSecret = process.env.AGY_ROTATE_CLIENT_SECRET || '', inspectActivity = null } = {}) {
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.paseo = paseo;
    this.secret = clientSecret;
    this.inspectActivity = inspectActivity || ((b, opts) => agyProcessActivity(this.store.paths, b, opts));
    this._tokenRefreshes = new Map();
    this._projectLookups = new Map();
    this._projectFailUntil = new Map();
    this._quotaChecks = new Map();
    this._warmups = new Map();
    this._lastStickyTouchAt = new Map();
    this._agentRegistry = new AgentRegistry({ maxPools: 64 });
    this._learnedUa = '';
    this._lastSuccessWriteAt = new Map();
  }

  effectiveProxyFor(email, env = process.env) {
    const account = this.store.getAccount(email);
    const cfg = this.store.readConfig();
    return resolveEffectiveProxy({ account, cfg, env });
  }

  childProxyEnv(email, baseEnv = process.env, opts = {}) {
    const eff = this.effectiveProxyFor(email, baseEnv);
    return buildChildProxyEnv(baseEnv, eff.value, opts);
  }

  fetchForAccount(email) {
    if (this.fetchImpl !== fetch) return this.fetchImpl;
    const eff = this.effectiveProxyFor(email);
    return makeProxyFetch({ accountKey: email || 'default', explicitProxy: eff.value, env: process.env, registry: this._agentRegistry });
  }

  async learnCliUserAgent(ua) {
    const clean = String(ua || '').trim();
    if (!google.isValidCliUserAgent(clean) || clean === this._learnedUa) return false;
    this._learnedUa = clean;
    const state = this.store.readState();
    if (state.cliUserAgent === clean) return false;
    try {
      await this.store.updateState(s => { s.cliUserAgent = clean; });
      return true;
    } catch {
      return false;
    }
  }

  // OAuth client secret：环境变量 > 缓存（~/.config/agy-rotate/client.json）> 从本机 agy 二进制发现
  async clientSecret() {
    if (this.secret) return this.secret;
    const cacheFile = path.join(this.store.paths.configDir, 'client.json');
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (cached.clientId === google.CLIENT_ID && cached.clientSecret) return (this.secret = cached.clientSecret);
    } catch { /* 没有缓存 */ }
    const bin = agyBinary();
    if (!bin) throw new Error('找不到 agy 可执行文件，无法确定 OAuth client（设置 AGY_ROTATE_AGY_BIN 或 AGY_ROTATE_CLIENT_SECRET）');
    const secret = await google.probeClientSecret(google.secretCandidates(bin), { fetchImpl: this.fetchImpl });
    if (!secret) throw new Error(`没能在 ${bin} 里找到与 agy 登录 client 匹配的 secret（agy 版本变化？可设置 AGY_ROTATE_CLIENT_SECRET）`);
    writeFileAtomic(cacheFile, `${JSON.stringify({ clientId: google.CLIENT_ID, clientSecret: secret, source: bin, at: new Date(this.now()).toISOString() }, null, 2)}\n`);
    return (this.secret = secret);
  }

  // ---------------------------------------------------------------- 凭证文件同步（须在锁内调用）

  syncTokenFileLocked(state) {
    const { store } = this;
    const file = store.readTokenFile();
    if (!file.exists) {
      if (!state.tokenFileMissing) {
        state.tokenFileMissing = true;
        store.event('token-missing', 'agy 凭证文件不存在（可能执行了 /logout）；暂停自动轮换，等新登录或 agy-rotate use <账号>');
      }
      return { action: 'missing' };
    }
    if (!file.data) return { action: 'partial' };
    if (state.tokenFileMissing) state.tokenFileMissing = false;
    if (file.hash === state.tokenFileHash) return { action: 'unchanged', email: file.email };
    if (!file.email || !file.refreshToken) {
      state.tokenFileHash = file.hash;
      store.event('token-unknown', '凭证文件缺少邮箱或 refresh_token，未收入账号池');
      return { action: 'unknown' };
    }

    const vault = store.getAccount(file.email);
    const kind = classifyTokenFile({ fileEmail: file.email, fileRefresh: file.refreshToken, vaultRefresh: vault ? vault.tokenFile?.token?.refresh_token || '' : undefined, active: state.active });
    const nowIso = new Date(this.now()).toISOString();
    const account = vault || { email: file.email, addedAt: nowIso, disabled: false, note: '' };
    account.tokenFile = file.data;
    // 文件里的 access_token 是 agy 刚刷新的，作为该账号的缓存
    const expiry = Date.parse(file.data.token?.expiry || '');
    if (Number.isFinite(expiry)) account.access = { token: file.data.token.access_token, expiresAt: new Date(expiry).toISOString() };
    store.saveAccount(account);
    state.tokenFileHash = file.hash;

    if (kind === 'new-account' || kind === 'relogin') {
      if (state.meta[file.email]?.invalid) delete state.meta[file.email].invalid;
      store.event(kind, kind === 'new-account' ? `发现新登录的账号 ${file.email}，已收入账号池` : `${file.email} 重新登录，已更新凭证`, { email: file.email });
      // login 命令进行中由它自己决定当前账号；否则用户刚用 agy 登录，就以它为当前账号
      if (!loginActive(state, this.now()) && state.active !== file.email) {
        const from = state.active || null;
        state.active = file.email;
        state.meta[file.email] = { ...state.meta[file.email], lastActivatedAt: nowIso };
        state.switches.push({ at: nowIso, from, to: file.email, reason: kind, auto: false });
      }
      return { action: kind, email: file.email };
    }
    if (kind === 'sync') {
      if (!state.active) state.active = file.email;
      return { action: 'sync', email: file.email };
    }
    // writeback：老 agy 进程刷新后写回了别的账号
    if (loginActive(state, this.now())) return { action: 'writeback-during-login', email: file.email };
    const active = store.getAccount(state.active);
    if (!active || state.meta[state.active]?.invalid || active.disabled) {
      store.event('adopt', `当前账号 ${state.active} 不可用，改以凭证文件里的 ${file.email} 为当前账号`, { email: file.email });
      state.active = file.email;
      return { action: 'adopt', email: file.email };
    }
    state.tokenFileHash = store.writeTokenFile(active.tokenFile);
    state.writebacks = (state.writebacks || 0) + 1;
    const lastNotice = Date.parse(state.lastWritebackNoticeAt || 0) || 0;
    if (this.now() - lastNotice > 3600_000) {
      state.lastWritebackNoticeAt = nowIso;
      store.event('writeback', `仍在运行的 agy 进程写回了 ${file.email} 的 token（已存入账号池），凭证文件已恢复为 ${state.active}；该进程本身会继续用 ${file.email} 直到重启`, { email: file.email });
    }
    return { action: 'restored', email: file.email, active: state.active };
  }

  async syncTokenFile() {
    return this.store.updateState(state => this.syncTokenFileLocked(state));
  }

  // ---------------------------------------------------------------- access token 与额度

  // 挑出保险箱 / 主凭证 / 影子目录里最新鲜且未临期（且非刚被拒）的 access_token，实现多进程共享刷新结果
  freshCachedToken(email, { now = this.now(), rejectedToken = '' } = {}) {
    const account = this.store.getAccount(email);
    if (!account) return null;
    const wantRefresh = account.tokenFile?.token?.refresh_token || '';
    const candidates = [];
    if (account.access?.token) candidates.push({ token: account.access.token, expiresAt: Date.parse(account.access.expiresAt || 0) || 0 });
    const file = this.store.readTokenFile();
    if (file.email === email && file.data?.token?.access_token && (!wantRefresh || file.data.token.refresh_token === wantRefresh)) {
      candidates.push({ token: file.data.token.access_token, expiresAt: Date.parse(file.data.token.expiry || 0) || 0 });
    }
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(shadowDir(this.store.paths, email), 'antigravity-oauth-token'), 'utf8'));
      if (String(raw?.id_token_email || '').toLowerCase() === email && raw?.token?.access_token && (!wantRefresh || raw.token.refresh_token === wantRefresh)) {
        candidates.push({ token: raw.token.access_token, expiresAt: Date.parse(raw.token.expiry || 0) || 0 });
      }
    } catch { /* 无影子凭证 */ }
    candidates.sort((a, b) => b.expiresAt - a.expiresAt);
    const best = candidates[0];
    if (!best) return null;
    // 只看最新鲜的候选；若最新鲜的那个刚被上游拒收（rejectedToken），不得回退到更旧的缓存，必须去 Google 现刷
    if (rejectedToken && best.token === rejectedToken) return null;
    return best.expiresAt - now > ACCESS_MARGIN_MS ? best.token : null;
  }

  async accessToken(email, { forceRefresh = false, rejectedToken = '' } = {}) {
    const account = this.store.getAccount(email);
    if (!account) throw new Error(`账号池里没有 ${email}`);
    const now = this.now();
    // 普通查询直接复用未临期缓存；即使 forceRefresh，只要带了 rejectedToken 且别的进程已经刷出更新鲜的不同 token，也直接复用避免重复打 Google
    if (!forceRefresh || rejectedToken) {
      const cached = this.freshCachedToken(email, { now, rejectedToken });
      if (cached) return cached;
    }
    const inflightKey = `${email}:${rejectedToken ? 'r' : forceRefresh ? 'f' : 'n'}`;
    if (this._tokenRefreshes.has(inflightKey)) return this._tokenRefreshes.get(inflightKey);
    const task = (async () => {
      let fresh;
      const fetchImpl = this.fetchForAccount(email);
      try {
        fresh = await google.refreshAccessToken(account.tokenFile?.token?.refresh_token, { fetchImpl, now: this.now(), clientSecret: await this.clientSecret() });
      } catch (error) {
        if (error.code === 'invalid_client' || error.code === 'unauthorized_client') {
          // 缓存的 secret 与 client 不匹配（agy 升级换了 client？）：清掉缓存，下次重新发现，不误判账号失效
          this.secret = '';
          fs.rmSync(path.join(this.store.paths.configDir, 'client.json'), { force: true });
          throw error;
        }
        if (error.code === 'invalid_grant') {
          const first = !this.store.readState().meta[email]?.invalid;
          await this.store.updateState(state => {
            state.meta[email] = { ...state.meta[email], invalid: { at: new Date(this.now()).toISOString(), reason: error.message } };
          });
          if (first) this.store.event('invalid', `${email} 的 refresh_token 已失效（${error.message}），需要重新登录：agy-rotate login`, { email });
        }
        throw error;
      }
      await this.store.withLock(() => {
        const latest = this.store.getAccount(email);
        if (!latest) return;
        latest.access = { token: fresh.accessToken, expiresAt: fresh.expiresAt };
        latest.tokenFile.token = {
          ...latest.tokenFile.token,
          access_token: fresh.accessToken,
          expiry: goTime(Date.parse(fresh.expiresAt)),
          expires_in: fresh.expiresIn,
          ...(fresh.refreshToken ? { refresh_token: fresh.refreshToken } : {}),
        };
        this.store.saveAccount(latest);
        // 影子目录已存在时同步最新 token，避免同账号新拉起的 agy 仍读到临期 access_token
        if (fs.existsSync(shadowDir(this.store.paths, email))) {
          try { ensureShadow(this.store.paths, latest); } catch { /* 影子同步失败不影响返回 */ }
        }
      });
      return fresh.accessToken;
    })();
    this._tokenRefreshes.set(inflightKey, task);
    try {
      return await task;
    } finally {
      this._tokenRefreshes.delete(inflightKey);
    }
  }

  // 取账号的 Cloud Code project（优先读缓存；未查过时单飞调一次 loadCodeAssist 并落盘，供中途换号对齐请求体）
  async accountProject(email) {
    const key = String(email || '').toLowerCase();
    if (!key) return '';
    const meta = this.store.readState().meta?.[key];
    if (meta?.project) return meta.project;
    if (meta?.assistCheckedAt && this.now() - (Date.parse(meta.assistCheckedAt) || 0) < 300_000) return '';
    if ((this._projectFailUntil.get(key) || 0) > this.now()) return '';
    if (!this.store.getAccount(key)) return '';
    if (this._projectLookups.has(key)) return this._projectLookups.get(key);
    const task = (async () => {
      const now = this.now();
      const fetchImpl = this.fetchForAccount(key);
      let token = await this.accessToken(key);
      const learnedUa = this.store.readState().cliUserAgent || '';
      let assist;
      try {
        try {
          assist = await google.loadCodeAssist(token, { fetchImpl, userAgent: learnedUa });
        } catch (error) {
          if (error.status !== 401) throw error;
          token = await this.accessToken(key, { forceRefresh: true, rejectedToken: token });
          assist = await google.loadCodeAssist(token, { fetchImpl, userAgent: learnedUa });
        }
      } catch (error) {
        this._projectFailUntil.set(key, this.now() + PROJECT_FAIL_BACKOFF_MS);
        if (error.status === 403) {
          if (google.isTosSuspended(error)) {
            await this.reportOutcome(key, { ok: false, status: 403, body: error.body, rawText: error.rawBody || error.message, message: error.message }).catch(() => {});
          } else {
            const verify = google.verificationRequired(error);
            if (verify) {
              await this.reportOutcome(key, {
                ok: false,
                status: 403,
                body: error.body,
                rawText: error.rawBody || error.message,
                message: verify.message,
                verificationUrl: verify.url || this.store.readState().meta?.[key]?.validationUrl || '',
              }).catch(() => {});
            }
          }
        }
        throw error;
      }
      this._projectFailUntil.delete(key);
      const owned = {
        project: assist.project,
        tierId: assist.tierId,
        tierName: assist.tierName,
        paidTier: assist.paidTier,
        validationUrl: assist.validationUrl,
        assistCheckedAt: new Date(now).toISOString(),
      };
      let resolvedProject = assist.project || '';
      await this.store.updateState(s => {
        const cur = s.meta[key] || {};
        const curTs = Date.parse(cur.assistCheckedAt || 0) || 0;
        // 并发查号时较早发起的请求后落盘：不覆盖更新的 assistCheckedAt，也不以空 project 冲掉已存在的有效值
        if (curTs > now) {
          resolvedProject = cur.project || resolvedProject;
          return;
        }
        const next = { ...cur, ...owned };
        if (!owned.project && cur.project) next.project = cur.project;
        s.meta[key] = next;
        resolvedProject = next.project || '';
      });
      return resolvedProject;
    })();
    this._projectLookups.set(key, task);
    try {
      return await task;
    } finally {
      this._projectLookups.delete(key);
    }
  }

  // refreshModels：顺带重查套餐与模型目录（agy 报 404 NOT_FOUND 时用，见 accountUnusable）
  async checkAccount(email, { reason = 'manual', refreshModels = false } = {}) {
    if (this._quotaChecks.has(email)) {
      if (!refreshModels) return this._quotaChecks.get(email);
      await this._quotaChecks.get(email).catch(() => {});
    }
    const task = this._checkAccountImpl(email, { reason, refreshModels });
    this._quotaChecks.set(email, task);
    try {
      return await task;
    } finally {
      this._quotaChecks.delete(email);
    }
  }

  async _checkAccountImpl(email, { reason = 'manual', refreshModels = false } = {}) {
    const now = this.now();
    const fetchImpl = this.fetchForAccount(email);
    try {
      let token = await this.accessToken(email);
      const call = async fn => {
        try {
          return await fn(token);
        } catch (error) {
          if (error.status !== 401) throw error;
          token = await this.accessToken(email, { forceRefresh: true });
          return fn(token);
        }
      };
      const state = this.store.readState();
      const learnedUa = state.cliUserAgent || '';
      const prevMeta = state.meta[email] || {};
      let meta = prevMeta;
      const handle403 = async error => {
        const tos = google.isTosSuspended(error);
        if (tos) {
          await this.reportOutcome(email, { ok: false, status: 403, body: error.body, rawText: error.rawBody || error.message, message: error.message });
          return true;
        }
        const verify = google.verificationRequired(error);
        if (verify) {
          let url = verify.url || meta.validationUrl;
          if (!url) {
            try { url = (await call(t => google.loadCodeAssist(t, { fetchImpl, userAgent: learnedUa }))).validationUrl; } catch { /* 没有链接也照样隔离 */ }
          }
          await this.reportOutcome(email, {
            ok: false,
            status: 403,
            body: error.body,
            rawText: error.rawBody || error.message,
            message: verify.message,
            verificationUrl: url || '',
          });
          return true;
        }
        return false;
      };
      let assistFresh = false;
      // 本次真正查过的字段：写回时只覆盖这些，没查的沿用库里的（查询期间别的进程可能刚写入新套餐 / 目录）
      const fresh = new Set();
      const loadAssist = async () => {
        const assist = await call(t => google.loadCodeAssist(t, { fetchImpl, userAgent: learnedUa }));
        meta = { ...meta, project: assist.project, tierId: assist.tierId, tierName: assist.tierName, paidTier: assist.paidTier, validationUrl: assist.validationUrl, assistCheckedAt: new Date(now).toISOString() };
        assistFresh = true;
        for (const k of ['project', 'tierId', 'tierName', 'paidTier', 'validationUrl', 'assistCheckedAt']) fresh.add(k);
      };
      // 项目与套餐一天查一次就够；官方客户端启动时也会调 loadCodeAssist
      // 旧版本把套餐存成了代号（如 g1-pro-tier），遇到就顺便重查一次拿名称
      if (!meta.project || refreshModels || /-tier$/.test(meta.paidTier || '') || now - (Date.parse(meta.assistCheckedAt || 0) || 0) > 86400_000) {
        try {
          await loadAssist();
        } catch (error) {
          if (error.status === 403) await handle403(error);
          throw error;
        }
      }
      let groups;
      let source = 'summary';
      let catalog = null;
      try {
        groups = parseQuotaSummary(await call(t => google.quotaSummary(t, meta.project, { fetchImpl, userAgent: learnedUa })));
      } catch (error) {
        if (error.status === 403) await handle403(error);
        if (error.status !== 404 && error.status !== 501) throw error;
        catalog = await call(t => google.availableModels(t, meta.project, { fetchImpl, userAgent: learnedUa }));
        groups = parseModelsCatalog(catalog);
        source = 'models';
      }
      // 额度窗口的构成变了（2026-11-26 实测 Ultra 到期后 gemini 少了 5h 窗口）：套餐可能变了，当场重查套餐
      const prevQuota = state.quota[email];
      if (!assistFresh && source === 'summary' && prevQuota?.source === 'summary' && quotaShape(prevQuota.groups) && quotaShape(prevQuota.groups) !== quotaShape(groups)) {
        try { await loadAssist(); } catch { /* 下次每日重查 */ }
      }
      // 模型目录跟套餐一起查：没查过、套餐刚重查过或调用方要求时才查
      if (!meta.models || assistFresh || refreshModels) {
        try {
          catalog ??= await call(t => google.availableModels(t, meta.project, { fetchImpl, userAgent: learnedUa }));
          meta = { ...meta, models: { ...parseModelAvailability(catalog), checkedAt: new Date(now).toISOString() } };
          fresh.add('models');
          // 禁用的模型变了而套餐没重查过（降级发生在窗口构成变化检测之外）：补查一次，让套餐名称和变化事件跟上
          const offNow = meta.models.disabled.join(',');
          if (!assistFresh && offNow && offNow !== (prevMeta.models?.disabled || []).join(',')) {
            try { await loadAssist(); } catch { /* 下次每日重查 */ }
          }
        } catch (error) {
          // 目录查不到不影响额度；沿用旧目录并记下时间，避免每次巡检都重试
          meta = { ...meta, models: { enabled: [], disabled: [], ...meta.models, checkedAt: new Date(now).toISOString(), error: String(error.message || error).slice(0, 200) } };
          fresh.add('models');
        }
      }
      const quota = { checkedAt: new Date(now).toISOString(), groups, source, reason };
      if (source === 'summary' && Object.keys(groups).length) {
        try { this.store.appendQuotaSample({ at: quota.checkedAt, email, groups }); } catch { /* 历史只用于估算 */ }
      }
      await this.store.updateState(s => {
        // 和上一次读数比出消耗速度（同一来源才比：汇总和模型目录的精度不同）
        const prevQ = s.quota[email];
        const { burn, samples } = prevQ?.source === quota.source ? updateBurn(prevQ, quota, now) : updateBurn(null, quota, now);
        s.quota[email] = { ...quota, samples, ...(Object.keys(burn).length ? { burn } : {}) };
        const hadVerification = Boolean(s.meta[email]?.verification);
        // 只写回本次查询负责的字段：用开头读到的整份 meta 覆盖，会冲掉查询期间别处写入的冷却（竞态）
        const owned = {};
        for (const k of fresh) if (meta[k] !== undefined) owned[k] = meta[k];
        const merged = { ...s.meta[email], ...owned };
        const suc = applySuccessToMeta({ meta: merged, now });
        s.meta[email] = updateWarmupTracking({ prevMeta: suc.meta, prevQuota: prevQ, quota: s.quota[email], now });
        if (s.meta[email].invalid) delete s.meta[email].invalid;
        if (hadVerification) {
          delete s.meta[email].verification;
          this.store.event('verify-cleared', `${email} 已通过验证，恢复使用`, { email });
        }
        if (prevMeta.paidTier && meta.paidTier && prevMeta.paidTier !== meta.paidTier) {
          const off = meta.models?.disabled || [];
          this.store.event('tier-change', `${email} 套餐变化：${prevMeta.paidTier} → ${meta.paidTier}${off.length ? `，不可用模型：${off.join(', ')}` : ''}`, { email, from: prevMeta.paidTier, to: meta.paidTier });
        }
      });
      return quota;
    } catch (error) {
      await this.store.updateState(s => {
        s.quota[email] = { ...s.quota[email], error: error.message, errorAt: new Date(now).toISOString() };
      });
      throw error;
    }
  }

  // ---------------------------------------------------------------- 网页 / 终端登录添加账号（OAuth PKCE，同 AsterGate）

  startLogin({ loginHint = '' } = {}) {
    const state = crypto.randomBytes(24).toString('base64url');
    const codeVerifier = crypto.randomBytes(48).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    return {
      id: crypto.randomBytes(12).toString('hex'),
      state,
      codeVerifier,
      redirectUri: google.REDIRECT_URI,
      expiresAt: new Date(this.now() + LOGIN_SESSION_MS).toISOString(),
      authorizationUrl: google.buildAuthorizationUrl({ state, codeChallenge, loginHint }),
    };
  }

  async completeLogin(session, input, { activate = false } = {}) {
    if (Date.parse(session.expiresAt) <= this.now()) throw new Error('登录链接已过期（10 分钟），请重新生成');
    const { code, state, error } = parseCallbackInput(input);
    if (error) throw new Error(`Google 返回错误：${error}${error === 'access_denied' ? '（授权页点了取消）' : ''}`);
    if (!code) throw new Error('没有找到授权码：请粘贴登录后浏览器跳转到的完整地址（以 http://127.0.0.1:51121/oauth-callback 开头）');
    if (state && state !== session.state) throw new Error('回调地址与本次登录不匹配（state 不一致）：请粘贴本次链接登录后跳转的地址');
    let tok;
    try {
      tok = await google.exchangeCode({ code, codeVerifier: session.codeVerifier, redirectUri: session.redirectUri }, { fetchImpl: this.fetchImpl, now: this.now(), clientSecret: await this.clientSecret() });
    } catch (err) {
      if (err.code === 'invalid_grant') throw new Error('授权码无效、已过期或已经用过（每次登录跳转的地址只能用一次）：请重新生成登录链接再登录');
      throw err;
    }
    const email = google.emailFromIdToken(tok.idToken) || await google.userInfoEmail(tok.accessToken, { fetchImpl: this.fetchImpl });
    if (!email) throw new Error('无法确定登录账号的邮箱');
    // 与 agy 自己写的凭证文件同结构
    const tokenFile = {
      token: { access_token: tok.accessToken, token_type: 'Bearer', refresh_token: tok.refreshToken, expiry: goTime(Date.parse(tok.expiresAt)), expires_in: tok.expiresIn },
      auth_method: 'consumer',
      id_token_email: email,
    };
    const result = await this.store.updateState(state => {
      this.syncTokenFileLocked(state);
      const existing = this.store.getAccount(email);
      this.store.saveAccount({
        ...(existing || {}),
        email,
        addedAt: existing?.addedAt || new Date(this.now()).toISOString(),
        disabled: existing?.disabled || false,
        note: existing?.note || '',
        tokenFile,
        access: { token: tok.accessToken, expiresAt: tok.expiresAt },
      });
      if (state.meta[email]?.invalid) delete state.meta[email].invalid;
      if (state.meta[email]?.suspended) delete state.meta[email].suspended;
      if (state.meta[email]?.verification) delete state.meta[email].verification;
      if (state.meta[email]?.cooldown) delete state.meta[email].cooldown;
      if (state.meta[email]?.groupCooldowns) state.meta[email].groupCooldowns = {};
      if (state.meta[email]?.failureBursts) state.meta[email].failureBursts = {};
      const kind = existing ? 'relogin' : 'new-account';
      this.store.event(kind, existing ? `${email} 重新登录，已更新凭证` : `登录添加账号 ${email}`, { email });
      // 重新登录的正是当前账号（或者还没有当前账号）：直接把新凭证给 agy
      let wroteTokenFile = false;
      if (!state.active || state.active === email) {
        state.tokenFileHash = this.store.writeTokenFile(tokenFile);
        state.tokenFileMissing = false;
        wroteTokenFile = true;
        if (!state.active) {
          const at = new Date(this.now()).toISOString();
          state.switches.push({ at, from: null, to: email, reason: 'login', auto: false });
          state.meta[email] = { ...state.meta[email], lastActivatedAt: at };
        }
        state.active = email;
      }
      return { email, kind, active: state.active, wroteTokenFile };
    });
    if (activate && result.active !== email) {
      await this.activate(email, { reason: '登录后设为当前' });
      result.active = email;
    }
    try {
      result.quota = await this.checkAccount(email, { reason: 'login' });
    } catch (err) {
      result.quotaError = err.message;
    }
    return result;
  }

  // ---------------------------------------------------------------- 切换与会话迁移

  // 在持锁状态下批量把旧绑定改到目标账号（不杀任何正在运行的进程；活着的 ACP 中间层会在下一轮开始前自动无缝切换）
  // 绑定的账号对这个会话已经不能用、也不会自己恢复：失效 / 封禁 / 停用 / 需验证 / 已删除，或会话的模型不在该账号的套餐里
  bindingDead(state, b, cfg, now = this.now()) {
    const acc = this.store.getAccount(b.email);
    if (!acc) return 'missing';
    const st = accountStatus({ account: acc, meta: state.meta?.[b.email], quota: state.quota?.[b.email], cfg: sessionConfig(cfg, { model: b.model || '' }), now });
    return DEAD_REASONS.includes(st.reason) ? st.reason : '';
  }

  migrateAgentsLocked(state, targetEmail, { from = '', onlyUnusable = false, includePinned = false } = {}) {
    const target = this.store.getAccount(targetEmail);
    if (!target) return { count: 0, liveCount: 0, ids: [] };
    const cfg = this.store.readConfig();
    const now = this.now();
    const ids = [];
    let liveCount = 0;
    for (const [id, b] of Object.entries(state.agents || {})) {
      if (!b || b.email === targetEmail) continue;
      if (from && b.email !== from) continue;
      // 按会话自己的模型判断：套餐里没有这个模型也算死绑定（巡检用 bindingDead 发现的，这里要能迁走）
      const isDeadAccount = Boolean(this.bindingDead(state, b, cfg, now));
      if (onlyUnusable && !isDeadAccount) continue;
      if (!includePinned && b.pinned && !isDeadAccount) continue;
      const prev = b.email;
      const alive = pidAlive(b.pid);
      b.email = targetEmail;
      b.waiting = null;
      b.pinned = false;
      this.syncStickyOwnerLocked(state, { key: id, prevEmail: prev, nextEmail: targetEmail, acpSession: b.acpSession, now });
      if (alive && b.proxy) {
        b.pendingSwitchFrom = b.pendingSwitchFrom || b.runningEmail || prev;
        liveCount += 1;
      } else {
        b.pendingSwitchFrom = null;
      }
      ids.push(id);
    }
    if (ids.length) {
      try { ensureShadow(this.store.paths, target); } catch { /* 下次会话启动时仍会准备 */ }
    }
    return { count: ids.length, liveCount, ids };
  }

  // 把属于某个 agent（包括其 acpSession 及所有以 key 关联的对话）的对话级粘性同步迁到新账号
  syncStickyOwnerLocked(state, { key = '', prevEmail = '', nextEmail = '', acpSession = '', now = this.now() } = {}) {
    if (!nextEmail) return;
    state.sessionSticky ??= {};
    const nowIso = new Date(now).toISOString();
    const sids = new Set();
    if (acpSession) sids.add(acpSession);
    if (key) {
      for (const [sid, rec] of Object.entries(state.sessionSticky)) {
        if (rec?.key === key && (!prevEmail || rec.email === prevEmail)) sids.add(sid);
      }
    }
    for (const sid of sids) {
      const prevSticky = state.sessionSticky[sid];
      state.sessionSticky[sid] = {
        email: nextEmail,
        at: prevSticky?.email === nextEmail && prevSticky?.at ? prevSticky.at : nowIso,
        updatedAt: nowIso,
        key: key || prevSticky?.key || '',
      };
      this._lastStickyTouchAt.set(`${sid}::${nextEmail}`, now);
    }
  }

  // spread 模式下救回绑定在已失效/封禁/停用/待验证账号上的会话：按均衡池与当前负载逐个选新账号并同步更新对话级粘性
  // all=true：不管绑定是否已失效，把 from 上（未手动固定）的会话全部按负载均衡分回池里（页面「迁回均衡池」）
  rescueDeadAgentsSpreadLocked(state, { from = '', all = false } = {}) {
    const cfg = this.store.readConfig();
    const accounts = this.store.listAccounts();
    const now = this.now();
    const counts = liveCounts(state);
    const ids = [];
    let liveCount = 0;
    const targets = new Set();
    for (const [id, b] of Object.entries(state.agents || {})) {
      if (!b) continue;
      if (from && b.email !== from) continue;
      if (all ? b.pinned : !this.bindingDead(state, b, cfg, now)) continue;
      const choice = chooseAccountForAgent({
        accounts,
        state,
        cfg: sessionConfig(cfg, { model: b.model || '' }),
        now,
        liveCounts: counts,
        exclude: [b.email],
      });
      if (!choice.email || !choice.usable) continue;
      const prev = b.email;
      const alive = pidAlive(b.pid);
      if (alive && counts[prev] > 0) counts[prev] -= 1;
      b.email = choice.email;
      b.waiting = null;
      b.pinned = false;
      this.syncStickyOwnerLocked(state, { key: id, prevEmail: prev, nextEmail: choice.email, acpSession: b.acpSession, now });
      if (alive) {
        counts[choice.email] = (counts[choice.email] || 0) + 1;
        if (b.proxy) {
          b.pendingSwitchFrom = b.pendingSwitchFrom || b.runningEmail || prev;
          liveCount += 1;
        }
      } else {
        b.pendingSwitchFrom = null;
      }
      const targetAcc = this.store.getAccount(choice.email);
      if (targetAcc) {
        try { ensureShadow(this.store.paths, targetAcc); } catch { /* 下次会话启动时仍会准备 */ }
      }
      targets.add(choice.email);
      ids.push(id);
    }
    return { count: ids.length, liveCount, ids, targets: [...targets] };
  }

  // 负载均衡模式下把某个账号上的会话按均衡规则分回池里（池外账号上 fill 模式遗留的粘性会话、或手动减负）
  async rebalanceAgents(from) {
    const cfg = this.store.readConfig();
    if (cfg.assignMode !== 'spread') throw new Error('只有负载均衡模式才能迁回均衡池；集中使用模式请用「切到当前」');
    const key = String(from || '').toLowerCase();
    if (!this.store.getAccount(key)) throw new Error(`账号池里没有 ${key}`);
    return this.store.updateState(state => {
      const res = this.rescueDeadAgentsSpreadLocked(state, { from: key, all: true });
      if (res.count) {
        this.store.event('agent-move', `迁回均衡池：已将 ${key} 上的 ${res.count} 个会话均衡改绑到 ${res.targets.join(', ')}${res.liveCount ? `（${res.liveCount} 个在线会话将在下一轮开始前自动切换）` : ''}`, { from: key, targets: res.targets, count: res.count });
      }
      return { from: key, migrated: res.count, migratedLive: res.liveCount, targets: res.targets };
    });
  }

  async migrateAgentsTo(email, { from = '', includePinned = true, reason = '批量切到当前账号' } = {}) {
    return this.store.updateState(state => {
      const targetEmail = String(email || state.active || '').toLowerCase();
      if (!targetEmail) throw new Error('没有指定目标账号，且当前尚未设置默认账号');
      const account = this.store.getAccount(targetEmail);
      if (!account) throw new Error(`账号池里没有 ${targetEmail}`);
      if (account.disabled || state.meta[targetEmail]?.invalid || state.meta[targetEmail]?.verification || state.meta[targetEmail]?.suspended) {
        throw new Error(`${targetEmail} 当前不可用（停用 / 封禁 / 凭证失效 / 需要验证）`);
      }
      const res = this.migrateAgentsLocked(state, targetEmail, { from: String(from || '').toLowerCase(), onlyUnusable: false, includePinned });
      if (res.count) {
        this.store.event(
          'agent-move',
          `${reason}：已将 ${res.count} 个会话${from ? `（来自 ${from}）` : ''}改绑到 ${targetEmail}${res.liveCount ? `（其中 ${res.liveCount} 个在线会话将在下一轮开始前自动无缝切换）` : ''}`,
          { to: targetEmail, from: from || undefined, count: res.count },
        );
      }
      return { to: targetEmail, from: from || '', migrated: res.count, migratedLive: res.liveCount };
    });
  }

  async activate(email, { reason = 'manual', auto = false, rebindAgents = 'auto' } = {}) {
    return this.store.updateState(state => {
      // 先把凭证文件里最新的 token 收回账号池，再覆盖
      this.syncTokenFileLocked(state);
      const account = this.store.getAccount(email);
      if (!account) throw new Error(`账号池里没有 ${email}`);
      if (state.meta[email]?.suspended) throw new Error(`${email} 已被 Google ToS 封禁（申诉通过后请先手动启用或重新登录）`);
      if (account.disabled) throw new Error(`${email} 已停用（agy-rotate enable ${email} 恢复）`);
      if (state.meta[email]?.invalid) throw new Error(`${email} 凭证已失效，需要重新登录：agy-rotate login`);
      const cfg = this.store.readConfig();
      const shouldRebind = rebindAgents === true || rebindAgents === 'all' || (rebindAgents === 'auto' && cfg.assignMode === 'fill');
      const onlyUnusable = !shouldRebind && rebindAgents === 'auto';
      const skipAutoStrict = rebindAgents === 'auto' && isStrictSticky(cfg);
      // spread 模式下挂在失效/停用账号上的会话按负载均衡分到池里，而不是全部压到新的当前账号上
      // （2026-11-26：停用一个账号后切号，43 个会话全部改绑到了同一个新账号）
      const spreadRescue = onlyUnusable && cfg.assignMode === 'spread';
      let migrated = { count: 0, liveCount: 0, ids: [], targets: [] };
      if (rebindAgents !== false && !skipAutoStrict) {
        migrated = spreadRescue
          ? this.rescueDeadAgentsSpreadLocked(state)
          : this.migrateAgentsLocked(state, email, { onlyUnusable, includePinned: !auto || rebindAgents === 'all' });
      }
      const movedTo = spreadRescue && migrated.targets?.length ? `均衡改绑到 ${migrated.targets.join(', ')}` : '同步改绑';
      const from = state.active || null;
      const file = this.store.readTokenFile();
      if (from === email && file.email === email) {
        if (migrated.count) {
          this.store.event('agent-move', `已将 ${migrated.count} 个旧绑定会话${spreadRescue ? movedTo : `同步改绑到当前账号 ${email}`}${migrated.liveCount ? `（${migrated.liveCount} 个在线会话将在下一轮开始前自动生效）` : ''}`, { to: email, count: migrated.count });
        }
        return { changed: false, from, to: email, migrated: migrated.count, migratedLive: migrated.liveCount };
      }
      this.store.backupTokenFile('before-switch');
      state.tokenFileHash = this.store.writeTokenFile(account.tokenFile);
      state.tokenFileMissing = false;
      state.active = email;
      const at = new Date(this.now()).toISOString();
      state.meta[email] = { ...state.meta[email], lastActivatedAt: at };
      state.switches.push({ at, from, to: email, reason, auto });
      const migMsg = migrated.count
        ? `；已${movedTo} ${migrated.count} 个既有会话（${migrated.liveCount ? `${migrated.liveCount} 个在线会话将在下一轮开始前自动切换，` : ''}不中断进行中的任务）`
        : '';
      this.store.event('switch', `${auto ? '自动' : '手动'}切换：${from || '（无）'} → ${email}（${reason}）${migMsg}`, { from, to: email, auto, migrated: migrated.count });
      return { changed: true, from, to: email, migrated: migrated.count, migratedLive: migrated.liveCount };
    });
  }

  // ---------------------------------------------------------------- 自动轮换

  // 正在服务的账号按 busyCheckIntervalSec 读额度（参考 AsterGate：忙碌账号每分钟读一次，闲置的按巡检间隔），
  // 读数带出消耗速度，accountStatus 据此提前判到线。needTick = 当前账号刚查过且已不可用，调用方应立刻巡检换号
  async busyCheck() {
    const cfg = this.store.readConfig();
    // 旧版中间层进程（内存里是旧代码）不记 lastServedAt：有正在跑一轮的会话的账号由守护进程补记
    const nowIso = new Date(this.now()).toISOString();
    const before = this.store.readState();
    const running = new Set(Object.values(before.agents || {})
      .filter(b => b?.busy && pidAlive(b.pid)).map(b => b.runningEmail || b.email).filter(Boolean));
    const stale = [...running].filter(e => this.store.getAccount(e) && this.now() - (Date.parse(before.meta?.[e]?.lastServedAt || 0) || 0) > 60_000);
    if (stale.length) {
      await this.store.updateState(s => { for (const e of stale) s.meta[e] = { ...s.meta[e], lastServedAt: nowIso }; });
    }
    const state = this.store.readState();
    const checked = [];
    for (const account of this.store.listAccounts()) {
      const meta = state.meta[account.email];
      if (!isBusy(meta, this.now()) || account.disabled || meta?.invalid || meta?.suspended || meta?.verification) continue;
      const st = accountStatus({ account, meta, quota: state.quota[account.email], cfg, now: this.now() });
      if (st.reason === 'cooling') continue;
      // ±20% 抖动：固定的短周期读数是爬取特征（AsterGate P0-4）
      const last = Date.parse(state.quota[account.email]?.checkedAt || 0) || 0;
      if (this.now() - last < cfg.busyCheckIntervalSec * 1000 * (0.8 + 0.4 * Math.random())) continue;
      try {
        await this.checkAccount(account.email, { reason: 'busy' });
        checked.push(account.email);
      } catch { /* 下一轮再查 */ }
    }
    const after = this.store.readState();
    const active = this.store.getAccount(after.active);
    const needTick = Boolean(active && checked.includes(after.active)
      && !accountStatus({ account: active, meta: after.meta[after.active], quota: after.quota[after.active], cfg, now: this.now() }).usable);
    return { checked, needTick };
  }

  // 向单个闲置满额账号发一条极轻的真实推理请求，主动触发 Google 5h / 每周额度窗口开始计时。
  // auto 模式下发请求前必先实时查一次额度，确认没有在别的机器用过；manual（force=true）支持立即手动测试/触发。
  async warmupAccount(email, { group = '', reason = 'auto', force = false } = {}) {
    const key = String(email || '').toLowerCase();
    const inflight = this._warmups.get(key);
    if (inflight) return inflight;
    const run = (async () => {
      const account = this.store.getAccount(key);
      if (!account) throw new Error(`账号池里没有 ${key}`);
      const cfg = this.store.readConfig();
      let state = this.store.readState({ includeSticky: false });
      let meta = state.meta[key] || {};
      if (account.disabled) throw new Error(`${key} 已停用，无法预热`);
      if (meta.suspended) throw new Error(`${key} 已被 Google ToS 封禁，无法预热`);
      if (meta.invalid) throw new Error(`${key} 凭证已失效，请先重新登录`);
      if (meta.verification) throw new Error(`${key} 需要先完成 Google 验证`);

      const counts = liveCounts(state);
      let targetGroup = group || (Array.isArray(cfg.groups) && cfg.groups[0]) || 'gemini';
      if (!force) {
        const cand = warmupCandidate({ account, meta, quota: state.quota[key], cfg, now: this.now(), liveSessionsCount: counts[key] || 0 });
        if (!cand.due) return { action: 'skipped', email: key, reason: cand.reason };
        targetGroup = group || cand.group || targetGroup;
        if (cand.needsFreshCheck) {
          try { await this.checkAccount(key, { reason: `${reason}:warmup-pre` }); } catch (error) {
            return { action: 'check-failed', email: key, error: error.message };
          }
          state = this.store.readState({ includeSticky: false });
          meta = state.meta[key] || {};
          const postPre = warmupCandidate({ account, meta, quota: state.quota[key], cfg, now: this.now(), liveSessionsCount: counts[key] || 0 });
          if (!postPre.due) return { action: 'already-active', email: key, group: targetGroup, reason: postPre.reason };
        }
      } else if (!state.quota[key]?.checkedAt || !meta.project || !meta.models) {
        try { await this.checkAccount(key, { reason: `${reason}:warmup-pre` }); } catch { /* 下面单独解析 project */ }
        state = this.store.readState({ includeSticky: false });
        meta = state.meta[key] || {};
      }

      const beforeQuota = state.quota[key]?.groups?.[targetGroup] || null;
      const project = meta.project || await this.accountProject(key);
      if (!project) throw new Error(`${key} 缺少 Cloud Code 项目 ID，无法发起预热请求`);
      const model = pickWarmupModel(meta.models, targetGroup, cfg);
      const fetchImpl = this.fetchForAccount(key);
      const learnedUa = state.cliUserAgent || this._learnedUa || '';

      let token = await this.accessToken(key);
      const call = async fn => {
        try { return await fn(token); }
        catch (error) {
          if (error.status !== 401) throw error;
          const rejectedToken = token;
          token = await this.accessToken(key, { forceRefresh: true, rejectedToken });
          return fn(token);
        }
      };

      let reply;
      try {
        reply = await call(t => google.warmupGenerate(t, project, model, { fetchImpl, userAgent: learnedUa }));
      } catch (error) {
        const errAt = new Date(this.now()).toISOString();
        if ([400, 403, 429].includes(error.status)) {
          await this.reportOutcome(key, {
            ok: false,
            status: error.status,
            headers: error.headers,
            body: error.body,
            rawText: error.rawBody || error.message,
            message: error.message,
            group: targetGroup,
            model,
          }).catch(() => {});
        }
        await this.store.updateState(s => {
          const prev = s.meta[key] || {};
          s.meta[key] = {
            ...prev,
            warmup: { ...(prev.warmup || {}), lastErrorAt: errAt, lastError: String(error.message || error).slice(0, 200), lastModel: model, lastGroup: targetGroup },
          };
          this.store.event('warmup-failed', `${reason === 'manual' ? '手动' : '自动'}预热 ${key} 失败（${model}）：${error.message}`, { email: key, model, group: targetGroup });
        });
        if (force) throw error;
        return { action: 'failed', email: key, group: targetGroup, model, error: error.message };
      }

      // 等 Google 额度账本落账后立即刷一次额度，把锁定后的 resetAt 写回状态与历史
      if (this.fetchImpl === fetch) await new Promise(resolve => setTimeout(resolve, 1500));
      let afterQuota = null;
      try {
        const freshQ = await this.checkAccount(key, { reason: `${reason}:warmup-post` });
        afterQuota = freshQ?.groups?.[targetGroup] || null;
      } catch { /* 不影响本次预热成功记录 */ }

      const doneAt = new Date(this.now()).toISOString();
      const postWin = afterQuota?.fiveHour || afterQuota?.weekly || null;
      const winLabel = afterQuota?.fiveHour ? '5h' : (afterQuota?.weekly ? '每周' : '');
      const rstNote = postWin?.resetAt
        ? ` · ${winLabel} 窗口已启动（${new Date(postWin.resetAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })} 重置）`
        : '';
      const tokNote = reply.totalTokens ? ` · 消耗 ${reply.totalTokens} token` : '';
      await this.store.updateState(s => {
        const prev = s.meta[key] || {};
        const prevW = prev.warmup || {};
        const trackedReset = { ...(prevW.trackedReset || {}) };
        const unusedSince = { ...(prevW.unusedSince || {}) };
        delete unusedSince[targetGroup];
        if (postWin?.resetAt) trackedReset[targetGroup] = postWin.resetAt;
        const nextWarmup = {
          ...prevW,
          lastAt: doneAt,
          lastModel: reply.modelVersion || model,
          lastGroup: targetGroup,
          lastTokens: reply.totalTokens || 0,
          lastReason: reason,
          lastResult: 'ok',
          trackedReset,
          unusedSince,
        };
        delete nextWarmup.lastError;
        delete nextWarmup.lastErrorAt;
        s.meta[key] = { ...prev, warmup: nextWarmup };
        this.store.event('warmup', `${reason === 'manual' ? '手动' : '自动'}预热 ${key} 成功（${model}${tokNote}${rstNote}）`, { email: key, model, group: targetGroup, totalTokens: reply.totalTokens || 0 });
      });
      return {
        action: 'warmed',
        email: key,
        group: targetGroup,
        model,
        modelVersion: reply.modelVersion || model,
        totalTokens: reply.totalTokens || 0,
        text: reply.text || '',
        before: beforeQuota,
        after: afterQuota,
      };
    })();
    this._warmups.set(key, run);
    try { return await run; }
    finally { if (this._warmups.get(key) === run) this._warmups.delete(key); }
  }

  // 守护进程定时巡检：扫描启用了重置预热的账号，每次最多串行处理 limit 个（带错峰抖动，避免大池子并发打上游）
  async warmupTick({ limit = 2 } = {}) {
    const cfg = this.store.readConfig();
    const accounts = this.store.listAccounts();
    const enabled = accounts.filter(a => isWarmupEnabled(a, cfg));
    if (!enabled.length) return [];
    const state = this.store.readState({ includeSticky: false });
    const counts = liveCounts(state);
    const now = this.now();
    const dueList = [];
    for (const account of enabled) {
      const cand = warmupCandidate({
        account,
        meta: state.meta[account.email],
        quota: state.quota[account.email],
        cfg,
        now,
        liveSessionsCount: counts[account.email] || 0,
      });
      if (cand.due) dueList.push({ account, cand });
    }
    if (!dueList.length) return [];
    const results = [];
    const cap = Math.max(1, Number(limit) || 2);
    for (const { account, cand } of dueList.slice(0, cap)) {
      if (results.length && this.fetchImpl === fetch) {
        await new Promise(resolve => setTimeout(resolve, 1000 + Math.random() * 1500));
      }
      try {
        results.push(await this.warmupAccount(account.email, { group: cand.group, reason: 'auto', force: false }));
      } catch (error) {
        results.push({ action: 'failed', email: account.email, error: error.message });
      }
    }
    return results;
  }

  // 一键手动预热当前所有健康且满额未计时的账号（已在计时的账号自动跳过，不发多余请求）
  async warmupAll({ group = '' } = {}) {
    const cfg = this.store.readConfig();
    const accounts = this.store.listAccounts();
    const state = this.store.readState({ includeSticky: false });
    const targetGroup = group || (Array.isArray(cfg.groups) && cfg.groups[0]) || 'gemini';
    const items = [];
    let warmed = 0;
    let alreadyActive = 0;
    let failed = 0;
    let skipped = 0;

    for (const account of accounts) {
      const email = account.email;
      const meta = state.meta[email] || {};
      const skip = refreshSkipReason(account, meta, cfg);
      if (skip) {
        skipped += 1;
        items.push({ email, action: 'skipped', reason: skip });
        continue;
      }
      const st = accountStatus({ account, meta, quota: state.quota[email], cfg, now: this.now() });
      if (st.reason === 'cooling' || st.reason === 'exhausted') {
        skipped += 1;
        items.push({ email, action: 'skipped', reason: st.reason });
        continue;
      }
      // 先看当前缓存；若快照超过 2 分钟或未查过，先实时复查确认是否仍为满额未计时
      let curQuota = state.quota[email];
      const checkedMs = curQuota?.checkedAt ? (Date.parse(curQuota.checkedAt) || 0) : 0;
      const wCached = curQuota?.groups?.[targetGroup]?.fiveHour || curQuota?.groups?.[targetGroup]?.weekly;
      const wCachedName = curQuota?.groups?.[targetGroup]?.fiveHour ? 'fiveHour' : 'weekly';
      if (wCached && checkedMs > 0 && this.now() - checkedMs <= 120_000) {
        const u = isWindowUnused(wCached, wCachedName, { checkedAtMs: checkedMs, now: this.now() });
        if (!u.unused) {
          alreadyActive += 1;
          items.push({ email, action: 'already-active' });
          continue;
        }
      } else {
        if (items.length && this.fetchImpl === fetch) {
          await new Promise(resolve => setTimeout(resolve, 800 + Math.random() * 1200));
        }
        try {
          curQuota = await this.checkAccount(email, { reason: 'manual-all:warmup-pre' });
        } catch (error) {
          failed += 1;
          items.push({ email, action: 'failed', error: error.message });
          continue;
        }
        const liveWin = curQuota?.groups?.[targetGroup]?.fiveHour || curQuota?.groups?.[targetGroup]?.weekly;
        const liveName = curQuota?.groups?.[targetGroup]?.fiveHour ? 'fiveHour' : 'weekly';
        if (!liveWin || !isWindowUnused(liveWin, liveName, { checkedAtMs: Date.parse(curQuota.checkedAt) || this.now(), now: this.now() }).unused) {
          alreadyActive += 1;
          items.push({ email, action: 'already-active' });
          continue;
        }
      }
      if (warmed > 0 && this.fetchImpl === fetch) {
        await new Promise(resolve => setTimeout(resolve, 1000 + Math.random() * 1500));
      }
      try {
        const r = await this.warmupAccount(email, { group: targetGroup, reason: 'manual', force: true });
        warmed += 1;
        items.push(r);
      } catch (error) {
        failed += 1;
        items.push({ email, action: 'failed', error: error.message });
      }
    }
    return { warmed, alreadyActive, failed, skipped, items };
  }

  // 守护进程定时调用；也可以 agy-rotate check 手动触发一次。返回本轮做了什么
  async tick({ trigger = 'timer' } = {}) {
    await this.syncTokenFile();
    const cfg = this.store.readConfig();
    let state = this.store.readState();
    const accounts = this.store.listAccounts();
    if (!accounts.length) return { action: 'no-accounts' };
    if (!state.active) return { action: 'no-active' };

    // 需要验证的账号：按 AsterGate verificationhold 阶梯（30m → 2h → 6h → 24h）复查，验证通过后自动解除隔离
    for (const account of accounts) {
      const v = state.meta[account.email]?.verification;
      if (!v || account.disabled || state.meta[account.email]?.suspended) continue;
      const lvl = v.level || 1;
      let untilMs = v.until ? Date.parse(v.until) : 0;
      if (lvl === 1 && v.at) {
        const atUntil = (Date.parse(v.at) || 0) + 30 * 60_000;
        untilMs = untilMs ? Math.min(untilMs, atUntil) : atUntil;
      }
      if (Number.isFinite(untilMs) && untilMs > this.now()) continue;
      const last = Math.max(Date.parse(state.quota[account.email]?.errorAt || 0) || 0, Date.parse(v.at) || 0);
      if (!untilMs && this.now() - last < 30 * 60_000) continue;
      try { await this.checkAccount(account.email, { reason: `${trigger}:verify-recheck` }); } catch { /* 仍需验证 */ }
    }
    // 有 Paseo 会话在用的其他账号也顺带巡检（spread 模式或换号过渡期），跳过已停用/已失效/已封禁/冷却中的账号，快照过期才查
    const counts = liveCounts(state);
    for (const email of Object.keys(counts)) {
      const acc = this.store.getAccount(email);
      if (email === state.active || !acc || acc.disabled || state.meta[email]?.invalid || state.meta[email]?.suspended) continue;
      const st = accountStatus({ account: acc, meta: state.meta[email], quota: state.quota[email], cfg, now: this.now() });
      if (st.reason === 'cooling') continue;
      const checked = Date.parse(state.quota[email]?.checkedAt || 0) || 0;
      if (this.now() - checked < cfg.checkIntervalSec * 1000) continue;
      try { await this.checkAccount(email, { reason: `${trigger}:in-use` }); } catch { /* 下一轮 */ }
    }
    try {
      await this.checkAccount(state.active, { reason: trigger });
    } catch (error) {
      // 查不到额度不等于额度用尽：不切换，下一轮再看；但若触发了失效或 ToS 封禁则继续走切换
      const m = this.store.readState().meta[state.active];
      if (!m?.invalid && !m?.suspended && !m?.verification) return { action: 'check-failed', error: error.message };
    }
    state = this.store.readState();
    const now = this.now();
    const activeAccount = this.store.getAccount(state.active);
    const status = activeAccount
      ? accountStatus({ account: activeAccount, meta: state.meta[state.active], quota: state.quota[state.active], cfg, now })
      : { usable: false, reason: 'missing' };
    if (status.usable) {
      // spread 模式下当前账号上的会话也可能跑不了自己的模型（套餐降级），一并检查；fill 模式只能改绑到当前账号，跳过它
      const hasDeadBound = Object.values(state.agents || {}).some(b => {
        if (!b || (b.email === state.active && cfg.assignMode !== 'spread')) return false;
        return Boolean(this.bindingDead(state, b, cfg, now));
      });
      if (hasDeadBound) {
        if (isStrictSticky(cfg)) {
          await this.notice('sticky-hold:tick', 'sticky-hold', '巡检发现部分会话绑定的账号已不可用，因已开启强粘性锁（禁止自动换号），保留原绑定待手动改绑');
        } else {
          await this.store.updateState(s => {
            if (cfg.assignMode === 'spread') {
              const res = this.rescueDeadAgentsSpreadLocked(s);
              if (res.count) this.store.event('agent-move', `巡检清理：已将 ${res.count} 个绑定在失效/封禁/停用/套餐无此模型账号上的会话均衡改绑到健康池账号（${res.targets.join(', ')}）`, { targets: res.targets, count: res.count });
            } else {
              const res = this.migrateAgentsLocked(s, state.active, { onlyUnusable: true, includePinned: true });
              if (res.count) this.store.event('agent-move', `巡检清理：已将 ${res.count} 个绑定在失效/封禁/停用账号上的会话改绑到当前账号 ${state.active}`, { to: state.active, count: res.count });
            }
          });
        }
      }
      return { action: 'stay', email: state.active, status };
    }

    const blocked = rotationBlocked(state, cfg, now);
    if (blocked) {
      await this.notice(`blocked:${blocked}`, 'blocked', `当前账号 ${state.active} ${status.reason === 'exhausted' ? '额度用尽' : '不可用'}，但未自动切换：${blocked}`);
      return { action: 'blocked', reason: blocked, status };
    }

    let liveChecks = 0;
    const tried = [state.active];
    // 在线会话用到的模型：优先换到这些模型都能跑的账号（2026-11-26 曾自动切到套餐里没有 neon 的 Starter 账号，neon 会话随即全部失败）
    const liveModels = [...new Set(Object.values(state.agents || {}).filter(b => b?.model && pidAlive(b.pid)).map(b => b.model))];
    for (;;) {
      const ranked = rankCandidates({ accounts, state, cfg, now: this.now(), exclude: tried });
      const fits = ranked.filter(c => !liveModels.some(m => modelUnavailable(state.meta[c.email]?.models, m)));
      const candidates = fits.length ? fits : ranked;
      const next = candidates[0];
      if (!next) break;
      tried.push(next.email);
      if (!next.status.fresh) {
        if (liveChecks >= MAX_LIVE_CHECKS_PER_TICK) break;
        liveChecks += 1;
        try {
          await this.checkAccount(next.email, { reason: 'candidate' });
        } catch {
          continue;
        }
        state = this.store.readState();
        const fresh = accountStatus({ account: this.store.getAccount(next.email), meta: state.meta[next.email], quota: state.quota[next.email], cfg, now: this.now() });
        if (!fresh.usable) continue;
        // 现查可能刚拿到新目录（套餐降级）：原本是按模型挑出来的，就按新目录再核对一次
        if (candidates === fits && liveModels.some(m => modelUnavailable(state.meta[next.email]?.models, m))) continue;
      }
      const why = status.reason === 'exhausted' ? `${state.active} 额度用尽` : `${state.active} ${status.reason}`;
      // 模型池改变的是终端默认账号；不因此批量改绑其他运行中的 ACP 会话。
      const result = await this.activate(next.email, { reason: why, auto: true, rebindAgents: cfg.modelPoolModel ? false : 'auto' });
      return { action: 'switch', ...result };
    }

    state = this.store.readState();
    const waits = accounts.map(a => accountStatus({ account: a, meta: state.meta[a.email], quota: state.quota[a.email], cfg, now: this.now() }))
      .filter(s => s.reason === 'exhausted' && s.availableAt).map(s => s.availableAt);
    const earliest = waits.length ? Math.min(...waits) : null;
    const when = earliest ? `，最早 ${new Date(earliest).toLocaleString('zh-CN', { hour12: false })}（${fmtDuration(earliest - this.now())} 后）恢复` : '';
    await this.notice('none-available', 'none-available', `没有可切换的账号${liveChecks >= MAX_LIVE_CHECKS_PER_TICK ? '（本轮现查已达上限，下轮继续）' : ''}${when}`);
    return { action: 'none-available', availableAt: earliest };
  }

  // ---------------------------------------------------------------- Paseo 会话（agy acp）按会话绑定账号

  // agy-acp 启动器调用：为这个 agent 选账号、准备影子目录，返回 --app-data-dir 参数。不发网络请求，保证启动快
  async assignAgent({ agentId = '', sessionId = '', pid = 0, cwd = '', paseo = Boolean(agentId), proxy = false } = {}) {
    const key = agentId || `proc-${pid}`;
    return this.store.updateState(state => {
      state.agents ??= {};
      state.sessionSticky ??= {};
      const cfg = this.store.readConfig();
      const accounts = this.store.listAccounts();
      if (!accounts.length) throw new Error('账号池为空');
      const now = this.now();
      const choice = chooseAccountForAgent({ accounts, state, cfg, now, agentId: key, sessionId, liveCounts: liveCounts(state) });
      if (cfg.modelPoolModel && !choice.usable) throw new Error('当前模型池没有可分配的账号');
      if (!choice.email) throw new Error('没有可分配的账号（全部停用或失效）');
      const account = this.store.getAccount(choice.email);
      ensureShadow(this.store.paths, account);
      const prev = state.agents[key];
      const at = new Date(now).toISOString();
      state.agents[key] = { ...prev, email: choice.email, runningEmail: choice.email, pendingSwitchFrom: null, pid, agyPid: null, cwd: cwd || prev?.cwd || '', startedAt: at, lastActivityAt: at, assignedReason: choice.reason, ...(sessionId ? { acpSession: sessionId } : {}), paseo, proxy };
      if (sessionId) {
        const prevSticky = state.sessionSticky[sessionId];
        state.sessionSticky[sessionId] = { email: choice.email, at: prevSticky?.at || at, updatedAt: at, key };
      }
      if (prev?.email && prev.email !== choice.email) {
        this.store.event('agent-assign', `会话 ${key.slice(0, 8)} 改用 ${choice.email}（原 ${prev.email}，${choice.reason}）`, { agentId: key, email: choice.email });
      }
      // 清理：按进程分配的绑定（proc-）进程退出即删；其余进程已退出且超过粘性 TTL（最少保留 7 天）的删（按最近活跃时间算，避免老会话误删）
      const retainMs = cfg.stickyTtlHours === 0 ? Infinity : Math.max(7 * 86400_000, cfg.stickyTtlHours * 3600_000);
      for (const [id, b] of Object.entries(state.agents)) {
        if (id === key || pidAlive(b.pid)) continue;
        const lastSeen = Math.max(
          b.lastActivityAt ? (Date.parse(b.lastActivityAt) || 0) : 0,
          b.lastPromptAt ? (Date.parse(b.lastPromptAt) || 0) : 0,
          b.startedAt ? (Date.parse(b.startedAt) || 0) : 0,
        );
        if (id.startsWith('proc-') || (Number.isFinite(retainMs) && now - lastSeen > retainMs)) delete state.agents[id];
      }
      state.sessionSticky = pruneSessionSticky(state.sessionSticky, cfg, now);
      return { key, email: choice.email, reason: choice.reason, usable: choice.usable, appDataDir: appDataDirArg(this.store.paths, choice.email) };
    });
  }

  // 查询某个 ACP 对话 ID 当前有效的粘性归属账号（跨进程续聊 / session/load 时调用）
  stickyAccountForSession(sessionId, { model = '', exclude = [], allowUnusable = false } = {}) {
    if (!sessionId) return null;
    const cfg = sessionConfig(this.store.readConfig(), { model });
    if (cfg.stickySessions === false) return null;
    const state = this.store.readState();
    const rec = state.sessionSticky?.[sessionId];
    if (!rec?.email || exclude.includes(rec.email)) return null;
    const now = this.now();
    if (!isStickyValid(rec, cfg, now)) return null;
    const account = this.store.getAccount(rec.email);
    if (!account) return null;
    if (allowUnusable) return rec.email;
    const st = accountStatus({ account, meta: state.meta?.[rec.email], quota: state.quota?.[rec.email], cfg, now });
    return st.usable ? rec.email : null;
  }

  // 记录或刷新对话级（ACP sessionId）粘性归属；同一 (sessionId, email) 60s 内去抖避免频繁写盘
  async touchSessionSticky(sessionId, email, { key = '', force = false } = {}) {
    if (!sessionId || !email) return false;
    const normEmail = String(email).toLowerCase();
    const now = this.now();
    const cacheKey = `${sessionId}::${normEmail}`;
    if (!force && now - (this._lastStickyTouchAt.get(cacheKey) || 0) < 60_000) return false;
    this._lastStickyTouchAt.set(cacheKey, now);
    if (this._lastStickyTouchAt.size > 4000) this._lastStickyTouchAt.clear();
    await this.store.updateState(state => {
      state.sessionSticky ??= {};
      const cfg = this.store.readConfig();
      const nowIso = new Date(now).toISOString();
      const prev = state.sessionSticky[sessionId];
      state.sessionSticky[sessionId] = {
        email: normEmail,
        at: prev?.email === normEmail && prev?.at ? prev.at : nowIso,
        updatedAt: nowIso,
        key: key || prev?.key || '',
      };
      if (key && state.agents?.[key]) {
        state.agents[key].acpSession = sessionId;
      }
      state.sessionSticky = pruneSessionSticky(state.sessionSticky, cfg, now);
    });
    return true;
  }

  // 守护进程定期调用：影子目录里 agy 刷新过的 token 收回账号池，被 rename 替换的根目录文件带回主目录
  async syncShadows() {
    const found = scanShadows(this.store.paths);
    if (!found.length) return 0;
    let updated = 0;
    await this.store.withLock(() => {
      const now = this.now();
      for (const { email, tokenFile } of found) {
        const account = this.store.getAccount(email);
        if (!account || account.tokenFile?.token?.refresh_token !== tokenFile.token?.refresh_token) continue;
        const shadowExp = Date.parse(tokenFile.token?.expiry || '') || 0;
        const vaultExp = Date.parse(account.access?.expiresAt || account.tokenFile?.token?.expiry || '') || 0;
        if (shadowExp <= vaultExp) continue;
        // 多个同账号 agy 进程常在整点前后相隔几秒各自刷新 token：若保险箱 token 仍充裕（剩余 >10 分钟）且差距 <60s，跳过重复落盘
        if (account.access?.token && vaultExp - now > 10 * 60_000 && shadowExp - vaultExp < 60_000) continue;
        account.tokenFile = tokenFile;
        account.access = { token: tokenFile.token.access_token, expiresAt: new Date(shadowExp).toISOString() };
        this.store.saveAccount(account);
        updated += 1;
      }
    });
    return updated;
  }

  // ---------------------------------------------------------------- 会话换号的公共步骤（守护进程与 ACP 中间层共用）

  // 账号是否因额度用尽、冷却中、需要验证、ToS 封禁、凭证失效或已停用而不能用：
  // 静态不可用状态和活跃冷却直接判不可用；其余 maxAgeMs 内查过就用缓存，否则现查
  // model：会话用的模型（只看它所属的额度组）；quotaHint：agy 刚报过额度错误（阈值放宽，见 QUOTA_HINT_THRESHOLD）
  // modelHint：agy 刚报过 404 NOT_FOUND（多半是套餐里没有这个模型了）：现查套餐与模型目录，同一账号 1 分钟内只查一次
  async accountUnusable(email, { maxAgeMs = 60_000, reason = 'agent', model = '', quotaHint = false, modelHint = false } = {}) {
    let state = this.store.readState();
    const account = this.store.getAccount(email);
    const baseCfg = sessionConfig(this.store.readConfig(), { model, quotaHint });
    const fast = accountStatus({ account: account || { email }, meta: state.meta[email], quota: state.quota[email], cfg: baseCfg, now: this.now() });
    if (['disabled', 'invalid', 'suspended', 'verify', 'cooling', 'model'].includes(fast.reason)) return true;
    const quota = state.quota[email];
    const refreshModels = modelHint && Boolean(model) && this.now() - (Date.parse(state.meta[email]?.models?.checkedAt || 0) || 0) > 60_000;
    if (refreshModels || !quota?.checkedAt || this.now() - Date.parse(quota.checkedAt) > maxAgeMs) {
      try { await this.checkAccount(email, { reason, refreshModels }); } catch { /* 用缓存判断 */ }
      state = this.store.readState();
    }
    const status = accountStatus({ account: this.store.getAccount(email) || { email }, meta: state.meta[email], quota: state.quota[email], cfg: baseCfg, now: this.now() });
    return UNUSABLE_REASONS.includes(status.reason);
  }

  // 为会话挑一个替换账号（排除当前绑定的）；候选快照过期就现查。没有可用账号返回 null
  async pickReplacement(key, { model = '' } = {}) {
    const cfg = sessionConfig(this.store.readConfig(), { model });
    let state = this.store.readState();
    const binding = state.agents?.[key];
    if (!binding) return null;
    // fill 模式下先让全局当前账号轮换，新旧会话都落到同一个账号上
    if (cfg.assignMode === 'fill' && state.active === binding.email) {
      try { await this.tick({ trigger: 'agent-recover' }); } catch { /* 轮换失败不影响下面单独选 */ }
      state = this.store.readState();
    }
    const accounts = this.store.listAccounts();
    const pick = () => chooseAccountForAgent({ accounts, state, cfg, now: this.now(), liveCounts: liveCounts(state), exclude: [binding.email] });
    let choice = pick();
    if (choice.usable && !accountStatus({ account: this.store.getAccount(choice.email), meta: state.meta[choice.email], quota: state.quota[choice.email], cfg, now: this.now() }).fresh) {
      try { await this.checkAccount(choice.email, { reason: 'agent-candidate' }); } catch { /* 用缓存 */ }
      state = this.store.readState();
      choice = pick();
    }
    return choice.usable ? choice.email : null;
  }

  // 改绑账号并准备影子目录，返回 --app-data-dir
  async rebindAgent(key, email, { resume = false, applied = false, pinned = undefined, pendingFrom = undefined, sessionIds = [] } = {}) {
    return this.store.updateState(state => {
      const b = state.agents?.[key];
      if (!b) throw new Error(`没有会话绑定：${key}`);
      const account = this.store.getAccount(email);
      if (!account) throw new Error(`账号池里没有 ${email}`);
      ensureShadow(this.store.paths, account);
      const alreadyTarget = b.email === email;
      const nowIso = new Date(this.now()).toISOString();
      b.email = email;
      b.waiting = null;
      b.lastActivityAt = nowIso;
      if (pinned !== undefined) b.pinned = Boolean(pinned);
      // applied=true 或代理进程执行 swap 时（b.email 已提前被改成目标账号）：清掉待切换标记并更新实际运行账号
      if (applied || (alreadyTarget && pendingFrom === undefined)) {
        b.pendingSwitchFrom = null;
        b.runningEmail = email;
      } else if (pendingFrom !== undefined) {
        b.pendingSwitchFrom = pendingFrom;
      }
      if (resume) b.resumes = [...(b.resumes || []), nowIso].slice(-20);
      // 同步提交对话级粘性归属，确保故障转移/手动改绑后不再回弹到旧账号
      const sids = new Set([...(sessionIds || []), ...(b.acpSession ? [b.acpSession] : [])].filter(Boolean));
      if (!b.acpSession && sessionIds?.length) b.acpSession = sessionIds[0];
      if (sids.size) {
        state.sessionSticky ??= {};
        for (const sid of sids) {
          const prevSticky = state.sessionSticky[sid];
          state.sessionSticky[sid] = {
            email,
            at: prevSticky?.email === email && prevSticky?.at ? prevSticky.at : nowIso,
            updatedAt: nowIso,
            key,
          };
          this._lastStickyTouchAt.set(`${sid}::${email}`, this.now());
        }
      }
      return appDataDirArg(this.store.paths, email);
    });
  }

  // 管理页面手动改绑：经中间层的会话在下一轮开始前换号；不经中间层的 Paseo 会话立即 reload
  async moveAgent(key, email) {
    const state = this.store.readState();
    const binding = state.agents?.[key];
    if (!binding) throw new Error(`没有会话绑定：${key}`);
    const account = this.store.getAccount(email);
    if (!account) throw new Error(`账号池里没有 ${email}`);
    if (account.disabled || state.meta[email]?.invalid || state.meta[email]?.verification || state.meta[email]?.suspended) throw new Error(`${email} 当前不可用（停用 / 封禁 / 凭证失效 / 需要验证）`);
    if (binding.email === email) return { action: 'unchanged' };
    const liveProxy = Boolean(binding.proxy && pidAlive(binding.pid));
    await this.rebindAgent(key, email, {
      pinned: email !== state.active,
      pendingFrom: liveProxy ? (binding.pendingSwitchFrom || binding.runningEmail || binding.email) : null,
    });
    this.store.event('agent-move', `会话 ${key.slice(0, 8)} 手动改绑：${binding.email} → ${email}${binding.proxy ? '（下一轮开始前生效）' : ''}`, { agentId: key, from: binding.email, to: email });
    if (!binding.proxy && binding.paseo && pidAlive(binding.pid) && this.paseo?.available) {
      await this.paseo.reload(key);
      return { action: 'reloaded', from: binding.email, to: email };
    }
    return { action: liveProxy ? 'next-turn' : 'rebound', from: binding.email, to: email };
  }

  // 清除已退出会话的绑定记录
  async forgetAgent(key) {
    return this.store.updateState(state => {
      const binding = state.agents?.[key];
      if (!binding) return false;
      if (pidAlive(binding.pid)) throw new Error('会话还在运行，不能清除');
      delete state.agents[key];
      return true;
    });
  }

  async updateAgent(key, patch) {
    return this.store.updateState(state => {
      if (state.agents?.[key]) Object.assign(state.agents[key], patch);
    });
  }

  async markWaiting(key, trigger) {
    let already = false;
    await this.store.updateState(s => {
      const b = s.agents?.[key];
      if (!b) return;
      already = Boolean(b.waiting);
      b.waiting = b.waiting || { since: new Date(this.now()).toISOString(), trigger };
    });
    return already;
  }

  // 会话疑似因额度停下（agy 日志 429 / Paseo turn_failed / 等待中重试）：
  // 确认它绑定的账号确实用尽 → 改绑有额度的账号 → paseo agent reload（启动器按新绑定起 agy）→ 发「继续」
  // quotaHint：触发它的是额度报错（agy 日志 / Paseo turn_failed 的错误文本），判定用尽时放宽阈值
  async recoverAgent(agentId, { trigger = 'manual', force = false, quotaHint = false, deadTransport = false } = {}) {
    const cfg = this.store.readConfig();
    let state = this.store.readState();
    const binding = state.agents?.[agentId];
    if (!binding) return { action: 'unknown-agent' };
    if (!binding.paseo) return { action: 'not-paseo' };
    const alive = pidAlive(binding.pid);
    // 经 ACP 中间层且中间层进程仍存活的会话，由中间层在同一轮里换号/重启继续；守护进程只接手它放弃后记为等待、或中间层进程已死掉的。
    // 旧版中间层（判定逻辑落后，比如额度汇总滞后时不换号）例外：守护进程按非中间层的办法处理，reload 时顺带升级它
    if (binding.proxy && alive && !binding.waiting && !force && (binding.proxyVersion || 1) >= PROXY_HANDLES_SINCE) return { action: 'proxy-handles' };
    if (!this.paseo?.available) return { action: 'no-paseo' };
    const deadProxyRecovery = Boolean(deadTransport && !alive);
    // 额度没用尽且不是中间层进程意外死亡导致断链：说明是别的错误，不插手
    const exhausted = await this.accountUnusable(binding.email, { reason: `agent:${trigger}`, model: binding.model || '', quotaHint });
    state = this.store.readState();
    const current = { usable: !exhausted };
    if (current.usable && !binding.waiting && !force && !deadProxyRecovery) return { action: 'not-exhausted' };
    const blocked = force ? null : resumeBlocked(binding, cfg, this.now());
    if (blocked) {
      // 只是离上次太近：记为等待，下一轮巡检再试；到了每日上限则只提示
      const gap = blocked.includes('不足');
      if (gap) await this.markWaiting(agentId, trigger);
      await this.notice(`resume-blocked:${agentId}:${blocked}`, 'resume-blocked', `会话 ${agentId.slice(0, 8)} 暂不自动继续：${blocked}${gap ? '（稍后巡检时重试）' : ''}`);
      return { action: 'blocked', reason: blocked };
    }

    let info;
    try {
      info = await this.paseo.inspect(agentId);
    } catch (error) {
      return { action: 'inspect-failed', error: error.message };
    }
    if (info?.Archived) return { action: 'archived' };
    if (info?.Status === 'closed') return { action: 'closed' };
    if (info?.Status === 'running' && !force) return { action: 'still-running' };
    if (!force && !deadProxyRecovery && this.inspectActivity(binding, { now: this.now(), logWindowMs: 180_000 }).active) return { action: 'still-running' };

    let target = binding.email;
    if (!current.usable) {
      if (!force && isStrictSticky(cfg)) {
        const already = await this.markWaiting(agentId, 'strict-sticky');
        if (!already) this.store.event('sticky-hold', `会话 ${agentId.slice(0, 8)}（${binding.email}）处于强粘性模式（禁止自动换号），请手动改绑账号或待原账号恢复`, { agentId, email: binding.email });
        return { action: 'sticky-locked', email: binding.email };
      }
      target = await this.pickReplacement(agentId, { model: binding.model || '' });
      if (!target) {
        const already = await this.markWaiting(agentId, trigger);
        if (!already) this.store.event('agent-waiting', `会话 ${agentId.slice(0, 8)}（${binding.email}）额度用尽且没有可用账号，额度恢复后自动继续`, { agentId });
        return { action: 'waiting' };
      }
    }
    await this.rebindAgent(agentId, target, { resume: true });
    const prompt = (deadProxyRecovery && current.usable) ? cfg.retryPrompt : cfg.resumePrompt;
    try {
      await this.paseo.reload(agentId);
      await this.paseo.send(agentId, prompt);
    } catch (error) {
      this.store.event('resume-failed', `会话 ${agentId.slice(0, 8)} 自动继续失败：${error.message}`, { agentId });
      return { action: 'resume-failed', error: error.message };
    }
    this.store.event('resume', `会话 ${agentId.slice(0, 8)}${info?.Name ? `「${String(info.Name).slice(0, 30)}」` : ''} ${target === binding.email ? `继续用 ${target}` : `${binding.email} → ${target}`}，已重启 agy 并发送继续（${trigger}）`, { agentId, from: binding.email, to: target });
    return { action: 'resumed', from: binding.email, to: target };
  }

  // 运行旧版中间层的会话：守护进程定时（proxyAutoUpgrade）或用户手动触发，在确认完全空闲后让 Paseo 重新拉起。
  // 会检查 agy 子进程与近期执行日志，防止主轮次结束但后台子代理/定时任务仍在运行时误杀整棵级联树（ForceStopCascadeTree）。
  // limit：本次最多 reload 几个（自动升级分批，避免几十个会话同时重启）
  async upgradeProxies({ only = '', idleMs = 300_000, force = false, limit = Infinity, logWindowMs = 0 } = {}) {
    const state = this.store.readState();
    const results = [];
    let reloaded = 0;
    for (const [key, b] of Object.entries(state.agents || {})) {
      if (only && key !== only) continue;
      if (reloaded >= limit) break;
      if (!b.proxy || !pidAlive(b.pid) || (b.proxyVersion || 1) >= PROXY_VERSION) continue;
      if (!b.paseo || !this.paseo?.available || b.paseoMissing) {
        results.push({ key, action: 'manual' }); // 编辑器等客户端、Paseo 里已经没有的孤儿进程：只能由用户重启
        continue;
      }
      const last = Math.max(0, ...[b.lastActivityAt, b.lastTurnEndAt, b.lastPromptAt, b.startedAt].map(t => Date.parse(t || '') || 0));
      if (!force && (b.busy || (!only && this.now() - last < idleMs))) {
        results.push({ key, action: 'busy' });
        continue;
      }
      // 等额度的会话由巡检负责继续，升级会打断它
      if (!force && !only && b.waiting) {
        results.push({ key, action: 'waiting' });
        continue;
      }
      if (!force) {
        const bg = this.inspectActivity(b, { now: this.now(), logWindowMs: logWindowMs || Math.max(idleMs, 600_000) });
        if (bg?.active) {
          results.push({ key, action: 'bg-active', detail: bg.reason || '检测到 agy 后台任务或子代理仍在运行' });
          continue;
        }
      }
      // 巡检与页面手动可能同时触发；reload 后新进程写入新版本前也还显示旧版：5 分钟内不重复 reload
      this.upgrading ??= new Map();
      if (this.now() - (this.upgrading.get(key) || 0) < 300_000) {
        results.push({ key, action: 'upgrading' });
        continue;
      }
      this.upgrading.set(key, this.now());
      let skip = '';
      try {
        const info = await this.paseo.inspect(key);
        const infoUpdated = Date.parse(info?.UpdatedAt || info?.updatedAt || '') || 0;
        if (info?.Archived) skip = 'archived';
        else if (info?.Status === 'closed') skip = 'closed';
        else if (!force && info?.Status === 'running') skip = 'busy';
        else if (!only && !force && infoUpdated && this.now() - infoUpdated < idleMs) skip = 'busy';
        else await this.paseo.reload(key);
      } catch (error) {
        // Paseo 里已经没有这个会话（Paseo 守护进程重启前留下的中间层进程）：记下来，之后不再重试
        if (/AGENT_NOT_FOUND|Agent not found/i.test(error.message)) {
          this.upgrading.delete(key);
          await this.updateAgent(key, { paseoMissing: true }).catch(() => {});
          results.push({ key, action: 'not-found' });
          continue;
        }
        if (only) this.upgrading.delete(key); // 巡检失败保留 5 分钟退避，不反复 reload；手动指定允许重试
        results.push({ key, action: 'failed', error: error.message });
        continue;
      }
      if (skip) {
        this.upgrading.delete(key); // 没有 reload：下次还可以试
        results.push({ key, action: skip });
        continue;
      }
      this.store.event('proxy-upgrade', `会话 ${key.slice(0, 8)} 的中间层是旧版（v${b.proxyVersion || 1}），${only ? '' : '空闲后自动'}让 Paseo 重新拉起（v${PROXY_VERSION}，原会话自动加载）`, { agentId: key });
      results.push({ key, action: 'reloaded' });
      reloaded += 1;
    }
    return results;
  }

  // 巡检时：等待额度的会话逐个重试
  async retryWaitingAgents() {
    const state = this.store.readState();
    const results = [];
    for (const [id, b] of Object.entries(state.agents || {})) {
      if (b.waiting) results.push({ id, ...(await this.recoverAgent(id, { trigger: 'waiting-retry' })) });
    }
    return results;
  }

  // 同类提示一小时内只记一次，避免每轮巡检刷屏
  async notice(key, type, message) {
    const fire = await this.store.updateState(state => {
      const last = state.notices?.[key];
      if (last && this.now() - Date.parse(last) < 3600_000) return false;
      state.notices = { ...state.notices, [key]: new Date(this.now()).toISOString() };
      return true;
    });
    if (fire) this.store.event(type, message);
  }

  // 逐个查一遍（中间随机隔 1–3s，不并发打 Google）
  // scope：healthy（默认）只刷新没停用、没封禁、没异常的账号，跳过的带 skipped 原因返回；all 刷新全部（含停用）
  async refreshAll({ scope = 'healthy', includeDisabled = false } = {}) {
    const all = scope === 'all' || includeDisabled;
    const state = this.store.readState();
    const cfg = this.store.readConfig();
    const results = [];
    let queried = 0;
    for (const account of this.store.listAccounts()) {
      const skip = all ? '' : refreshSkipReason(account, state.meta[account.email], cfg);
      if (skip) {
        results.push({ email: account.email, skipped: skip });
        continue;
      }
      if (queried++) await new Promise(resolve => setTimeout(resolve, 1000 + Math.random() * 2000));
      try {
        await this.checkAccount(account.email, { reason: 'refresh-all' });
        results.push({ email: account.email, ok: true });
      } catch (error) {
        results.push({ email: account.email, ok: false, error: error.message });
      }
    }
    return results;
  }

  // ---------------------------------------------------------------- 故障观测、自动冷却与账号配置（参考 AsterGate）

  async reportOutcome(email, outcome = {}) {
    const key = String(email || '').toLowerCase();
    if (!key || !this.store.getAccount(key)) return { action: 'unknown' };
    const now = outcome.now ?? this.now();
    const group = outcome.group || modelGroup(outcome.model || '') || '';

    if (outcome.ok) {
      const state0 = this.store.readState();
      const meta0 = state0.meta?.[key] || {};
      const hasTransient = Boolean(meta0.failureBursts && Object.keys(meta0.failureBursts).length);
      const hasCooldown = Boolean(meta0.cooldown || (group && (meta0.groupCooldowns?.[group] || meta0.quotaHolds?.[group])));
      const recentWrite = now - (this._lastSuccessWriteAt.get(key) || 0) < 60_000;
      if (!hasTransient && !hasCooldown && recentWrite) return { action: 'noop' };
      this._lastSuccessWriteAt.set(key, now);
      await this.store.updateState(s => {
        const res = applySuccessToMeta({ meta: s.meta[key] || {}, group, now, inference: Boolean(outcome.inference) });
        if (res.changed) s.meta[key] = res.meta;
      });
      return { action: 'ok' };
    }

    // 出网链路故障所有账号共用，冷却某个账号无济于事，反而把健康账号冷却掉
    if (outcome.egress || google.isEgressError(`${outcome.message || ''} ${outcome.error || ''} ${outcome.rawText || ''}`)) return { action: 'egress' };
    const failure = outcome.failure || google.classifyUpstreamError({
      status: outcome.status,
      headers: outcome.headers,
      body: outcome.body,
      rawText: outcome.rawText,
      message: outcome.message || outcome.error,
      now,
    });
    if (!failure) return { action: 'ignored' };
    if (outcome.verificationUrl && !failure.url) failure.url = outcome.verificationUrl;

    return this.store.updateState(state => {
      const cfg = this.store.readConfig();
      const accounts = this.store.listAccounts();
      const poolList = cfg.assignMode === 'spread' ? spreadPoolAccounts(accounts, cfg) : accounts;
      const scope = poolList.length ? poolList : accounts;
      let healthyOthers = 0;
      let alreadyCooling = 0;
      for (const acc of scope) {
        const st = accountStatus({ account: acc, meta: state.meta[acc.email], quota: state.quota[acc.email], cfg, now });
        if (st.reason === 'cooling') alreadyCooling += 1;
        if (acc.email !== key && st.usable) healthyOthers += 1;
      }
      // 防雪崩保护（对标 AsterGate MaxPoolCooldownRatio & healthgate stranded floor）：
      // L5 瞬时故障绝不把池里最后一个可用账号也锁进冷却
      const allowTransientCooldown = healthyOthers >= 1 && (scope.length < 3 || alreadyCooling / scope.length < 0.5);
      const res = applyFailureToMeta({
        email: key,
        meta: state.meta[key] || {},
        failure,
        group,
        cfg,
        now,
        allowTransientCooldown,
      });
      if (!res.changed) return { action: 'unchanged', kind: failure.kind };
      state.meta[key] = res.meta;
      if (res.autoDisable) {
        const acc = this.store.getAccount(key);
        if (acc && !acc.disabled) {
          acc.disabled = true;
          this.store.saveAccount(acc);
        }
      }
      if (res.event) {
        this.store.event(res.event.type, res.event.message, { email: key, kind: failure.kind, ...(group ? { group } : {}) });
      }
      if (res.rescueSessions) {
        if (isStrictSticky(cfg)) {
          const boundCount = Object.values(state.agents || {}).filter(b => b?.email === key).length;
          if (boundCount) {
            this.store.event('sticky-hold', `账号 ${key} 不可用，但已开启强粘性锁（禁止自动换号），保留其 ${boundCount} 个会话待手动改绑`, { email: key, count: boundCount });
          }
        } else if (cfg.assignMode === 'spread') {
          const mig = this.rescueDeadAgentsSpreadLocked(state, { from: key });
          if (mig.count) {
            this.store.event('agent-move', `故障隔离：已将 ${mig.count} 个绑定在 ${key} 的会话均衡改绑到 ${mig.targets.join(', ')}`, { from: key, targets: mig.targets, count: mig.count });
          }
        } else {
          const fallbackCandidates = rankCandidates({
            accounts,
            state,
            cfg,
            now,
            exclude: [key],
          });
          const target = (state.active && state.active !== key && fallbackCandidates.some(c => c.email === state.active))
            ? state.active
            : fallbackCandidates[0]?.email;
          if (target) {
            const mig = this.migrateAgentsLocked(state, target, { from: key, onlyUnusable: true, includePinned: true });
            if (mig.count) {
              this.store.event('agent-move', `故障隔离：已将 ${mig.count} 个绑定在 ${key} 的会话自动改绑到 ${target}`, { from: key, to: target, count: mig.count });
            }
          }
        }
      }
      return { action: res.cooled ? 'cooled' : 'recorded', kind: failure.kind, autoDisabled: Boolean(res.autoDisable) };
    });
  }

  // 旧版中间层（PROXY_VERSION < 17）收到 agy 心跳 200 就会删掉 groupCooldowns，而它们换号只认 groupCooldowns：
  // 硬限流（quotaHolds）未到期却没有对应冷却时补回去。守护进程每 5 秒调一次，没有要补的就不写盘
  async reassertQuotaHolds() {
    const now = this.now();
    const lacking = st => Object.entries(st.meta || {}).flatMap(([email, m]) => Object.entries(m?.quotaHolds || {})
      .filter(([g, h]) => Date.parse(h?.until || 0) > now && !(Date.parse(m.groupCooldowns?.[g]?.until || 0) >= Date.parse(h.until)))
      .map(([g, h]) => [email, g, h]));
    if (!lacking(this.store.readState()).length) return 0;
    return this.store.updateState(state => {
      const list = lacking(state);
      for (const [email, g, h] of list) {
        const m = state.meta[email];
        m.groupCooldowns = { ...(m.groupCooldowns || {}), [g]: { until: h.until, at: h.at, kind: 'quota_exhausted', reason: '额度耗尽', detail: h.detail || '', level: 1, hinted: true } };
      }
      return list.length;
    });
  }

  // 旧版中间层会把出网链路故障（本地代理 502 / CONNECT 断开）记成账号的连续网络失败并冷却账号：
  // 守护进程每 5 秒清掉这类冷却。没有要清的就不写盘
  async clearEgressCooldowns() {
    const now = this.now();
    const hit = st => Object.entries(st.meta || {}).filter(([, m]) => m?.cooldown?.kind === 'network'
      && Date.parse(m.cooldown.until || 0) > now && google.isEgressError(m.cooldown.detail)).map(([email]) => email);
    if (!hit(this.store.readState()).length) return [];
    return this.store.updateState(state => {
      const list = hit(state);
      for (const email of list) delete state.meta[email].cooldown;
      return list;
    });
  }

  async clearCooldown(email, { group = '', includeVerify = false, includeSuspended = false } = {}) {
    const key = String(email || '').toLowerCase();
    return this.store.updateState(state => {
      if (!this.store.getAccount(key)) throw new Error(`账号池里没有 ${key}`);
      const meta = state.meta[key] || {};
      let cleared = false;
      if (!group) {
        if (meta.cooldown) { delete meta.cooldown; cleared = true; }
        if (meta.groupCooldowns && Object.keys(meta.groupCooldowns).length) { meta.groupCooldowns = {}; cleared = true; }
        if (meta.failureBursts && Object.keys(meta.failureBursts).length) { meta.failureBursts = {}; cleared = true; }
        if (meta.quotaHolds && Object.keys(meta.quotaHolds).length) { meta.quotaHolds = {}; cleared = true; }
      } else {
        if (meta.groupCooldowns?.[group]) { delete meta.groupCooldowns[group]; cleared = true; }
        if (meta.quotaHolds?.[group]) { delete meta.quotaHolds[group]; cleared = true; }
        if (meta.failureBursts?.[`${group}:transient`]) { delete meta.failureBursts[`${group}:transient`]; cleared = true; }
      }
      if (includeVerify && meta.verification) { delete meta.verification; cleared = true; }
      if (includeSuspended && meta.suspended) { delete meta.suspended; cleared = true; }
      state.meta[key] = meta;
      if (cleared) {
        this.store.event('cooldown-clear', `手动清除 ${key}${group ? `（${group}）` : ''} 的冷却状态`, { email: key, ...(group ? { group } : {}) });
      }
      return { email: key, cleared };
    });
  }

  async updateAccountSettings(email, patch = {}) {
    const key = String(email || '').toLowerCase();
    return this.store.withLock(() => {
      const account = this.store.getAccount(key);
      if (!account) throw new Error(`账号池里没有 ${key}`);
      const changes = [];
      if (patch.proxyUrl !== undefined) {
        const raw = String(patch.proxyUrl ?? '').trim();
        const currentMasked = maskProxyUrl(account.proxyUrl || '');
        // 界面回传未改动的脱敏值（含 ***@）时保留原带密码代理
        if (!(raw && raw === currentMasked && raw.includes('***@'))) {
          const nextProxy = normalizeProxyUrl(raw, { strict: true });
          if ((account.proxyUrl || '') !== nextProxy) {
            account.proxyUrl = nextProxy;
            this._agentRegistry.retireAccount(key);
            changes.push(`代理=${maskProxyUrl(nextProxy) || '跟随默认'}`);
          }
        }
      }
      if (patch.maxSessions !== undefined) {
        const n = Math.max(0, Math.round(Number(patch.maxSessions) || 0));
        account.maxSessions = n;
        changes.push(`并发上限=${n || '不限'}`);
      }
      if (patch.weight !== undefined) {
        const w = Number(patch.weight);
        if (!Number.isFinite(w) || w < 0.1 || w > 100) throw new Error('账号权重必须在 0.1 到 100 之间');
        account.weight = Math.round(w * 10) / 10;
        changes.push(`权重=${account.weight}`);
      }
      if (patch.note !== undefined) {
        account.note = String(patch.note || '').slice(0, 200);
        changes.push('备注已更新');
      }
      if (patch.autoWarmup !== undefined) {
        if (patch.autoWarmup === null || patch.autoWarmup === '' || patch.autoWarmup === 'inherit') {
          delete account.autoWarmup;
          changes.push('重置预热=跟随全局');
        } else {
          account.autoWarmup = Boolean(patch.autoWarmup);
          changes.push(`重置预热=${account.autoWarmup ? '开启' : '关闭'}`);
        }
      }
      this.store.saveAccount(account);
      if (patch.inSpreadPool !== undefined) {
        const cfg = this.store.readConfig();
        const set = new Set(cfg.spreadAccounts || []);
        const want = Boolean(patch.inSpreadPool);
        if (want) set.add(key);
        else set.delete(key);
        this.store.writeConfig({ spreadAccounts: [...set] });
        changes.push(want ? '加入均衡池' : '移出均衡池');
      }
      if (changes.length) {
        this.store.event('account-settings', `更新账号 ${key} 配置：${changes.join('，')}`, { email: key });
      }
      return publicAccount(account);
    });
  }

  // ---------------------------------------------------------------- 账号管理

  async setDisabled(email, disabled) {
    return this.store.updateState(state => {
      const account = this.store.getAccount(email);
      if (!account) throw new Error(`账号池里没有 ${email}`);
      account.disabled = disabled;
      this.store.saveAccount(account);
      // 手动重新启用已申诉通过的 ToS 封禁账号时，一并解除 suspended 标记
      if (!disabled && state.meta[email]?.suspended) delete state.meta[email].suspended;
      this.store.event(disabled ? 'disable' : 'enable', `${disabled ? '停用' : '启用'} ${email}`, { email });
    });
  }

  async remove(email) {
    return this.store.updateState(state => {
      if (state.active === email) throw new Error(`${email} 是当前账号，先切到别的账号再删除`);
      this.store.removeAccount(email);
      delete state.quota[email];
      delete state.meta[email];
      const cfg = this.store.readConfig();
      if ((cfg.spreadAccounts || []).includes(email)) {
        this.store.writeConfig({ spreadAccounts: cfg.spreadAccounts.filter(e => e !== email) });
      }
      this.store.event('remove', `从账号池删除 ${email}（Google 侧的授权未吊销，如需吊销请到 Google 账号安全设置里移除 Antigravity）`, { email });
    });
  }

  async setNote(email, note) {
    return this.store.withLock(() => {
      const account = this.store.getAccount(email);
      if (!account) throw new Error(`账号池里没有 ${email}`);
      account.note = String(note || '').slice(0, 200);
      this.store.saveAccount(account);
    });
  }

  // 给 CLI / 网页的只读视图，不含任何 token 或代理密码
  snapshot() {
    const cfg = this.store.readConfig();
    // 家目录可能是软链接（会话目录记的是真实路径）：两种写法都给页面，用来把目录缩写成 ~
    const homes = [...new Set([os.homedir(), (() => { try { return fs.realpathSync(os.homedir()); } catch { return os.homedir(); } })()])];
    const state = this.store.readState();
    const file = this.store.readTokenFile();
    const now = this.now();
    const counts = liveCounts(state);
    const childMap = scanChildPids();
    const spreadSet = new Set(cfg.spreadAccounts || []);
    const strictSticky = isStrictSticky(cfg);
    const agents = Object.entries(state.agents || {}).map(([id, b]) => {
      const alive = pidAlive(b.pid);
      const bg = alive && b.agyPid ? this.inspectActivity(b, { now, logWindowMs: 180_000, childMap }) : null;
      const stickyActive = Boolean(b.pinned || (cfg.assignMode === 'spread' && isStickyValid(b, cfg, now)));
      return { id, ...b, alive, stickyActive, strictSticky: Boolean(stickyActive && strictSticky), bgActive: Boolean(bg?.active), bgReason: bg?.reason || '', childCount: bg?.childPids?.length || 0 };
    })
      .sort((a, b) => (b.alive - a.alive) || String(b.startedAt).localeCompare(String(a.startedAt)));
    const stickyCount = Object.values(state.sessionSticky || {}).filter(rec => isStickyValid(rec, cfg, now)).length;
    const accounts = this.store.listAccounts().map((account, index) => {
      const effProxy = resolveEffectiveProxy({ account, cfg, env: process.env });
      return {
        sessions: counts[account.email] || 0,
        index: index + 1,
        ...publicAccount(account),
        inSpreadPool: spreadSet.has(account.email),
        effectiveWarmup: isWarmupEnabled(account, cfg),
        isRamping: isRamping(account, cfg, now),
        effectiveMaxSessions: effectiveMaxSessions(account, cfg, now),
        effectiveProxyDisplay: effProxy.value ? maskProxyUrl(effProxy.value) : (effProxy.envDisplay || ''),
        effectiveProxySource: effProxy.source,
        active: account.email === state.active,
        inTokenFile: account.email === file.email,
        status: accountStatus({ account, meta: state.meta[account.email], quota: state.quota[account.email], cfg, now }),
        quota: state.quota[account.email] || null,
        meta: state.meta[account.email] || {},
      };
    });
    const publicConfig = {
      ...cfg,
      spreadProxyUrl: maskProxyUrl(cfg.spreadProxyUrl || ''),
      spreadProxyDisplay: maskProxyUrl(cfg.spreadProxyUrl || ''),
      hasSpreadProxy: Boolean(cfg.spreadProxyUrl),
    };
    return {
      now: new Date(now).toISOString(),
      homes,
      proxyVersion: PROXY_VERSION,
      cliUserAgent: state.cliUserAgent || '',
      stickyCount,
      config: publicConfig,
      active: state.active || null,
      tokenFileEmail: file.email || null,
      tokenFileMissing: !file.exists,
      login: state.login || null,
      switches: state.switches.slice(-20).reverse(),
      writebacks: state.writebacks || 0,
      daemon: state.daemon || null,
      blocked: state.active ? rotationBlocked(state, cfg, now) : null,
      // 下一个新会话会分到哪个号（与 assignAgent 同一套规则，只算不写）：调度视图据此提示
      nextPick: (() => {
        try {
          const r = chooseAccountForAgent({ accounts: this.store.listAccounts(), state, cfg, now, liveCounts: counts });
          return r?.email ? { email: r.email, reason: r.reason || '', usable: Boolean(r.usable) } : null;
        } catch { return null; }
      })(),
      accounts,
      agents,
    };
  }
}
