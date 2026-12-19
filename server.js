#!/usr/bin/env node
// 守护进程：盯 agy 凭证文件（老进程写回时恢复当前账号）、扫 agy 日志里的额度报错、定时巡检当前账号额度并自动轮换；
// 同时提供本机管理页面与 API（只监听 127.0.0.1，/api 需要 x-agy-rotate-token）。

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimateAccount, estimatePool, quotaSeries } from './capacity.js';
import { isQuotaLogLine, isQuotaMessage } from './core.js';
import { isTosLogLine } from './google.js';
import { findKeyringRefresh, restoreAfterKeyringRefresh } from './keyring-recovery.js';
import { makePaseo } from './paseo.js';
import { maskProxyUrl, normalizeProxyUrl } from './proxy-transport.js';
import { Rotator, pidAlive } from './service.js';
import { shadowDir, shadowLogDirs } from './shadow.js';
import { RANGES, pageRequests, summarize } from './stats.js';
import { Store, defaultPaths } from './store.js';
import { createSwarmCache, discoverSwarmIds, getMemberTranscript, getSwarmDetail, isValidSwarmId, listSwarms } from './swarm.js';
import { applyUpdate, checkUpdate, detectInstallMode, readPackageMeta, scheduleDaemonRestart } from './updater.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const TOKEN_HEADER = 'x-agy-rotate-token';
const TOKEN_POLL_MS = 5_000;
const LOG_POLL_MS = 15_000;
// 忙碌账号额度读数的检查粒度：实际间隔由 busyCheckIntervalSec 决定
const BUSY_POLL_MS = 15_000;
const UPGRADE_POLL_MS = 60_000;
const WARMUP_POLL_MS = 120_000;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

export function createDaemon({ paths = defaultPaths(), fetchImpl = fetch, port, host, paseo = makePaseo(), updater = null, enableAutoUpdateTimer = null, keyringRefreshDetector = findKeyringRefresh } = {}) {
  const store = new Store(paths);
  const rotator = new Rotator({ store, fetchImpl, paseo });
  const token = store.controlToken();
  const cfg = store.readConfig();
  const listenPort = port ?? Number(process.env.AGY_ROTATE_PORT || cfg.port);
  const timers = [];
  let tickRunning = null;
  let nextTickAt = null;
  let lastTick = null;
  let lastLogTriggerAt = 0;
  let stopped = false;
  let observedToken = null;
  const logOffsets = new Map();

  // 自动更新状态与串行锁：默认仅在真实守护进程（fetchImpl === fetch）中启用后台定时检查
  const upd = { checkUpdate, applyUpdate, readPackageMeta, detectInstallMode, scheduleDaemonRestart, ...(updater || {}) };
  const pkg = upd.readPackageMeta(__dirname);
  const installMode = upd.detectInstallMode(__dirname);
  const shouldScheduleUpdate = enableAutoUpdateTimer ?? (fetchImpl === fetch);
  const savedUpdate = store.readState().update || {};
  let updateState = {
    mode: installMode.mode,
    packageName: pkg.name,
    currentVersion: pkg.version,
    latestVersion: savedUpdate.latestVersion || pkg.version,
    currentCommit: savedUpdate.currentCommit || '',
    latestCommit: savedUpdate.latestCommit || '',
    latestSubject: savedUpdate.latestSubject || '',
    branch: savedUpdate.branch || '',
    defaultBranch: savedUpdate.defaultBranch || '',
    dirty: Boolean(savedUpdate.dirty),
    ahead: Number(savedUpdate.ahead) || 0,
    behind: Number(savedUpdate.behind) || 0,
    updateAvailable: false,
    canAutoApply: false,
    blockReason: '',
    checking: false,
    updating: false,
    restarting: false,
    checkedAt: savedUpdate.checkedAt || null,
    lastUpdatedAt: savedUpdate.lastUpdatedAt || null,
    lastError: '',
    nextCheckAt: null,
  };
  let updateRunning = null;
  let updateErrorBackoffUntil = 0;

  async function persistUpdateState() {
    try {
      await store.updateState(state => {
        state.update = {
          mode: updateState.mode,
          packageName: updateState.packageName,
          registry: updateState.registry,
          registrySource: updateState.registrySource,
          global: updateState.global,
          currentVersion: updateState.currentVersion,
          latestVersion: updateState.latestVersion,
          currentCommit: updateState.currentCommit,
          latestCommit: updateState.latestCommit,
          latestSubject: updateState.latestSubject,
          branch: updateState.branch,
          defaultBranch: updateState.defaultBranch,
          dirty: updateState.dirty,
          ahead: updateState.ahead,
          behind: updateState.behind,
          updateAvailable: updateState.updateAvailable,
          canAutoApply: updateState.canAutoApply,
          blockReason: updateState.blockReason,
          checkedAt: updateState.checkedAt,
          lastUpdatedAt: updateState.lastUpdatedAt,
          lastError: updateState.lastError,
        };
      });
    } catch (error) {
      log('persist update state failed', error.message);
    }
  }

  async function doApplyUpdate(trigger) {
    updateState.updating = true;
    updateState.lastError = '';
    try {
      const res = await upd.applyUpdate({
        rootDir: __dirname,
        restartService: false,
      });
      if (res.action === 'updated') {
        const desc = res.fromCommit || res.toCommit
          ? `${res.fromCommit || '?'} → ${res.toCommit || '?'}（v${res.toVersion}）`
          : `v${res.fromVersion} → v${res.toVersion}`;
        updateState = {
          ...updateState,
          mode: res.mode || updateState.mode,
          packageName: res.packageName || updateState.packageName,
          currentVersion: res.toVersion || updateState.currentVersion,
          latestVersion: res.toVersion || updateState.latestVersion,
          currentCommit: res.toCommit || updateState.currentCommit,
          latestCommit: res.toCommit || updateState.latestCommit,
          latestSubject: res.latestSubject || updateState.latestSubject,
          updateAvailable: false,
          canAutoApply: false,
          blockReason: '',
          checking: false,
          updating: false,
          restarting: true,
          lastUpdatedAt: res.updatedAt || new Date().toISOString(),
          lastError: '',
        };
        store.event('update', `${trigger === 'manual' ? '手动更新' : '自动更新'}：${desc}，正在重启守护进程`, {
          trigger, mode: res.mode, fromVersion: res.fromVersion, toVersion: res.toVersion,
          fromCommit: res.fromCommit, toCommit: res.toCommit,
        });
        log('self-update applied', trigger, JSON.stringify(res));
        await persistUpdateState();
        upd.scheduleDaemonRestart({ delayMs: 400 });
        return { ...res, restarting: true, update: { ...updateState } };
      }
      updateState = {
        ...updateState,
        ...res,
        checking: false,
        updating: false,
        restarting: false,
        lastError: '',
      };
      await persistUpdateState();
      return { ...res, update: { ...updateState } };
    } catch (error) {
      updateState.updating = false;
      updateState.restarting = false;
      updateState.lastError = error.message;
      updateErrorBackoffUntil = Date.now() + 30 * 60_000;
      log('self-update failed', trigger, error.message);
      await persistUpdateState();
      if (trigger === 'manual') throw error;
      return { action: 'error', error: error.message, update: { ...updateState } };
    }
  }

  async function runUpdateCheck(trigger = 'manual', { allowAutoApply = false } = {}) {
    if (updateRunning) return updateRunning;
    updateRunning = (async () => {
      updateState.checking = true;
      updateState.lastError = '';
      try {
        const info = await upd.checkUpdate({ rootDir: __dirname });
        updateState = {
          ...updateState,
          ...info,
          checking: false,
          updating: false,
          lastError: '',
        };
        await persistUpdateState();
        if (allowAutoApply && store.readConfig().autoUpdate && info.updateAvailable && info.canAutoApply && Date.now() >= updateErrorBackoffUntil) {
          return await doApplyUpdate(trigger);
        }
        return { action: info.updateAvailable ? 'update-available' : 'up-to-date', ...info, update: { ...updateState } };
      } catch (error) {
        updateState.checking = false;
        updateState.lastError = error.message;
        updateState.checkedAt = new Date().toISOString();
        log('update check failed', trigger, error.message);
        await persistUpdateState();
        if (trigger === 'manual') throw error;
        return { action: 'error', error: error.message, update: { ...updateState } };
      }
    })().finally(() => { updateRunning = null; });
    return updateRunning;
  }

  async function runUpdateApply(trigger = 'manual') {
    if (updateRunning) return updateRunning;
    updateRunning = doApplyUpdate(trigger).finally(() => { updateRunning = null; });
    return updateRunning;
  }

  function scheduleUpdateCheck() {
    if (stopped || !shouldScheduleUpdate) return;
    const intervalMs = Math.max(300, store.readConfig().updateCheckIntervalSec || 3600) * 1000;
    const delay = Math.round(intervalMs * (0.9 + Math.random() * 0.2));
    updateState.nextCheckAt = new Date(Date.now() + delay).toISOString();
    const timer = setTimeout(async () => {
      if (stopped) return;
      await runUpdateCheck('timer', { allowAutoApply: true });
      scheduleUpdateCheck();
    }, delay);
    timer.unref?.();
    timers.push(timer);
  }
  // Paseo 会话的名字 / 状态 / 模型：页面打开时按需刷新（最多 20 秒一次），调 paseo CLI。
  // paseo ls 默认最多返回 200 条：超出上限的活跃/归档会话会从列表里掉出，因此按 ID 用 paseo inspect 补齐并保留已知名称缓存。
  const paseoInfo = { at: 0, byId: {}, missing: new Map(), inspecting: new Set(), refreshing: null };
  function formatPaseoModel(model, thinking) {
    const m = String(model || '').trim();
    const t = String(thinking || '').trim();
    if (!m) return '';
    return t && !m.endsWith(`-${t}`) ? `${m}-${t}` : m;
  }
  function refreshPaseoInfo() {
    if (paseoInfo.refreshing || !paseo?.available) return paseoInfo.refreshing;
    paseoInfo.refreshing = paseo.ls().then(list => {
      const now = Date.now();
      for (const a of Array.isArray(list) ? list : []) {
        if (!a?.id) continue;
        paseoInfo.missing.delete(a.id);
        paseoInfo.byId[a.id] = {
          name: a.name || paseoInfo.byId[a.id]?.name || '',
          status: a.status || '',
          model: String(a.provider || '').split('/')[1] || paseoInfo.byId[a.id]?.model || '',
          created: a.created || paseoInfo.byId[a.id]?.created || '',
          seenAt: now,
        };
      }
      paseoInfo.at = now;
    }).catch(error => log('paseo ls failed', error.message)).finally(() => { paseoInfo.refreshing = null; });
    return paseoInfo.refreshing;
  }
  function inspectMissingPaseo(ids) {
    if (!paseo?.available || typeof paseo.inspect !== 'function' || !ids.length) return Promise.resolve();
    const now = Date.now();
    const queue = ids.filter(id => {
      if (!id || paseoInfo.inspecting.has(id)) return false;
      const missAt = paseoInfo.missing.get(id);
      if (missAt && now - missAt < 300_000) return false;
      return true;
    }).slice(0, 12);
    if (!queue.length) return Promise.resolve();
    for (const id of queue) paseoInfo.inspecting.add(id);
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const id = queue.shift();
        try {
          const info = await paseo.inspect(id);
          if (info && !info.error && (info.Id || info.Name || info.Status)) {
            paseoInfo.missing.delete(id);
            paseoInfo.byId[id] = {
              name: info.Name || paseoInfo.byId[id]?.name || '',
              status: info.Status || paseoInfo.byId[id]?.status || '',
              model: formatPaseoModel(info.Model, info.Thinking) || paseoInfo.byId[id]?.model || '',
              created: info.CreatedAt || paseoInfo.byId[id]?.created || '',
              archived: Boolean(info.Archived),
              seenAt: Date.now(),
            };
          } else {
            paseoInfo.missing.set(id, Date.now());
          }
        } catch {
          paseoInfo.missing.set(id, Date.now());
        } finally {
          paseoInfo.inspecting.delete(id);
        }
      }
    });
    return Promise.all(workers);
  }
  async function withPaseoInfo(agents) {
    const paseoAgents = agents.filter(a => a.paseo);
    if (paseoAgents.length) {
      const now = Date.now();
      const stale = now - paseoInfo.at > 20_000;
      // 第一次没有缓存时最多等 4 秒，之后都在后台刷新
      if (stale && !paseoInfo.at) await Promise.race([refreshPaseoInfo(), new Promise(r => setTimeout(r, 4000))]);
      else if (stale) refreshPaseoInfo();
      const needInspect = [];
      let hasUnresolved = false;
      for (const a of paseoAgents) {
        const cached = paseoInfo.byId[a.id];
        if (!cached) {
          needInspect.push(a.id);
          hasUnresolved = true;
        } else if (a.alive && now - (cached.seenAt || 0) > 60_000) {
          needInspect.push(a.id);
        }
      }
      if (needInspect.length) {
        const p = inspectMissingPaseo(needInspect);
        if (hasUnresolved) await Promise.race([p, new Promise(r => setTimeout(r, 2500))]);
      }
    }
    return agents.map(a => ({ ...a, paseoInfo: a.paseo ? paseoInfo.byId[a.id] || null : null }));
  }

  // 请求记录里的会话标识 → 显示名（Paseo 标题 / 客户端名 / 目录）；已结束的会话只剩标识
  async function sessionNames(keys) {
    const agents = store.readState().agents || {};
    const wanted = [...new Set(keys)];
    // 绑定已清掉的会话：按标识形态猜是否来自 Paseo（per-process 的是 proc-<pid>），Paseo 列表里还能查到名字
    const list = await withPaseoInfo(wanted.map(k => ({ id: k, ...(agents[k] || { paseo: !k.startsWith('proc-'), gone: true }) })));
    const out = {};
    for (const a of list) out[a.id] = { name: a.paseoInfo?.name || '', client: a.client || '', cwd: a.cwd || '', paseo: Boolean(a.paseo), gone: Boolean(a.gone) };
    return out;
  }

  // 网页登录会话只放内存：PKCE verifier 不落盘，10 分钟过期
  const loginSessions = new Map();
  // 蜂群看板解析缓存（按文件 mtimeMs + size 命中）及 /api/status 5s 摘要缓存（避免高频轮询反复扫盘阻塞主线程）
  const swarmCache = createSwarmCache();
  let swarmSummaryCache = { at: 0, value: null };

  // 把 requests.jsonl 里的 acpSession → key 映射并与在线/Paseo 会话信息关联
  async function buildSwarmSessionMap(agentsSnapshot = null, onlyAcpIds = null) {
    const records = store.readRequests();
    const filterSet = onlyAcpIds ? new Set(onlyAcpIds) : null;
    const byAcp = new Map();
    for (const r of records) {
      if (!r?.acpSession || !r?.key) continue;
      if (filterSet && !filterSet.has(r.acpSession)) continue;
      byAcp.set(r.acpSession, { key: r.key, account: r.account || '', model: r.model || '', lastAt: r.at || '' });
    }
    if (!byAcp.size) return new Map();

    const agentsById = new Map();
    if (Array.isArray(agentsSnapshot)) {
      for (const a of agentsSnapshot) agentsById.set(a.id, a);
    } else {
      const stateAgents = store.readState().agents || {};
      const keys = [...new Set([...byAcp.values()].map(v => v.key))];
      const list = await withPaseoInfo(keys.map(k => {
        const b = stateAgents[k];
        if (!b) return { id: k, paseo: !k.startsWith('proc-'), alive: false, gone: true };
        return { id: k, ...b, alive: pidAlive(b.pid) };
      }));
      for (const a of list) agentsById.set(a.id, a);
    }

    const out = new Map();
    for (const [acpId, rec] of byAcp) {
      const a = agentsById.get(rec.key);
      const rawName = a?.paseoInfo?.name || paseoInfo.byId[rec.key]?.name || '';
      const name = rawName ? (rawName.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s+/i, '') || rawName) : '';
      out.set(acpId, {
        key: rec.key,
        acpSession: acpId,
        name,
        account: a?.email || rec.account || '',
        model: a?.model || a?.paseoInfo?.model || rec.model || '',
        cwd: a?.cwd || '',
        paseo: Boolean(a ? a.paseo : !rec.key.startsWith('proc-')),
        client: a?.client || '',
        alive: a ? Boolean(a.alive) : false,
        busy: Boolean(a?.busy),
        bgActive: Boolean(a?.bgActive),
        paseoStatus: a?.paseoInfo?.status || '',
      });
    }
    return out;
  }

  async function runTick(trigger) {
    if (tickRunning) return tickRunning;
    tickRunning = (async () => {
      const started = Date.now();
      try {
        const result = await rotator.tick({ trigger });
        lastTick = { at: new Date(started).toISOString(), trigger, ms: Date.now() - started, ...result };
        if (result.action !== 'stay') log('tick', trigger, JSON.stringify(result));
        for (const r of await rotator.retryWaitingAgents()) if (r.action !== 'waiting') log('waiting agent', JSON.stringify(r));
      } catch (error) {
        lastTick = { at: new Date(started).toISOString(), trigger, action: 'error', error: error.message };
        log('tick error', error.stack || error.message);
      } finally {
        tickRunning = null;
      }
      await publishDaemonState();
      return lastTick;
    })();
    return tickRunning;
  }

  function scheduleTick() {
    const interval = store.readConfig().checkIntervalSec * 1000;
    const delay = Math.round(interval * (0.9 + Math.random() * 0.2));
    nextTickAt = Date.now() + delay;
    const timer = setTimeout(async () => {
      await runTick('timer');
      scheduleTick();
    }, delay);
    timer.unref?.();
    timers.push(timer);
    publishDaemonState();
  }

  async function publishDaemonState() {
    try {
      await store.updateState(state => {
        state.daemon = { pid: process.pid, port: listenPort, startedAt: state.daemon?.pid === process.pid ? state.daemon.startedAt : new Date().toISOString(), nextCheckAt: nextTickAt ? new Date(nextTickAt).toISOString() : null, lastTick, heartbeatAt: new Date().toISOString() };
      });
    } catch (error) {
      log('publish state failed', error.message);
    }
  }

  function rememberTokenFile() {
    const file = store.readTokenFile();
    const state = store.readState();
    observedToken = file.exists && file.email && file.email === state.active && file.hash === state.tokenFileHash
      ? { active: state.active, hash: file.hash, at: Date.now() } : null;
  }

  async function pollTokenFile() {
    try {
      const n = await rotator.syncShadows();
      if (n) log('shadow tokens synced', n);
    } catch (error) {
      log('shadow sync error', error.message);
    }
    try {
      const n = await rotator.reassertQuotaHolds();
      if (n) log('quota holds reasserted', n);
      const cleared = await rotator.clearEgressCooldowns();
      if (cleared.length) log('egress cooldowns cleared', cleared.join(','));
    } catch (error) {
      log('cooldown maintenance error', error.message);
    }
    try {
      const file = store.readTokenFile();
      const state = store.readState();
      if (file.exists && file.hash === state.tokenFileHash && !state.tokenFileMissing) { rememberTokenFile(); return; }
      if (!file.exists) {
        const observed = observedToken;
        observedToken = null; // 每次消失最多尝试一次，不能复用旧刷新信号。
        if (observed && store.readConfig().keyringRefreshRecovery) {
          try {
            const signal = keyringRefreshDetector({ logDir: paths.agyLogDir, historyFile: path.join(paths.agyDir, 'history.jsonl'), observedAt: observed.at });
            const recovery = await restoreAfterKeyringRefresh({ store, observed, signal });
            if (recovery.restored) { rememberTokenFile(); log('token file restored after keyring refresh'); return; }
          } catch (error) { log('keyring refresh recovery failed', error.message); }
        }
        if (state.tokenFileMissing) return;
      }
      const result = await rotator.syncTokenFile();
      if (!['unchanged', 'partial'].includes(result.action)) log('token file', JSON.stringify(result));
      if (file.exists) rememberTokenFile();
    } catch (error) {
      log('token poll error', error.message);
    }
  }

  // 自动继续串行执行：同一时刻只重启一个会话，同一会话排队中不重复入队
  let recoverChain = Promise.resolve();
  const recoverPending = new Set();
  // agy 日志里的额度报错常在一轮还没结束时出现（Paseo 仍显示 running）：隔 20 秒再试，最多 15 次（约 5 分钟）
  function enqueueRecover(agentId, trigger, { quotaHint = false, deadTransport = false, attempt = 0 } = {}) {
    if (!agentId || recoverPending.has(agentId)) return recoverChain;
    recoverPending.add(agentId);
    recoverChain = recoverChain.then(async () => {
      try {
        const result = await rotator.recoverAgent(agentId, { trigger, quotaHint, deadTransport });
        if (result.action !== 'proxy-handles' || attempt === 0) log('recover', agentId, trigger, JSON.stringify(result));
        if (result.action === 'still-running' && attempt < 15 && !stopped) {
          const timer = setTimeout(() => enqueueRecover(agentId, trigger, { quotaHint, deadTransport, attempt: attempt + 1 }), 20_000);
          timer.unref?.();
          timers.push(timer);
        }
        return result;
      } catch (error) {
        log('recover error', agentId, error.stack || error.message);
        return { action: 'error', error: error.message };
      } finally {
        recoverPending.delete(agentId);
      }
    });
    return recoverChain;
  }

  // agy 的 acp 日志名是 acp-server-<时间>-<pid>.log：影子目录里命中额度报错 → 按 pid 找到会话
  function agentByPid(pid) {
    const agents = store.readState().agents || {};
    return Object.entries(agents).find(([, b]) => b.pid === pid || b.agyPid === pid)?.[0] || null;
  }

  function scanLogs({ prime = false } = {}) {
    const mainHit = scanDir(paths.agyLogDir, prime).length > 0;
    for (const dir of shadowLogDirs(paths)) {
      const hits = scanDir(dir, prime, { withLines: true });
      if (!hits.length) continue;
      const email = store.listAccounts().map(a => a.email).find(e => path.join(shadowDir(paths, e), 'log') === dir);
      for (const { name, line, kind } of hits) {
        const pid = Number(name.match(/-(\d+)\.log$/)?.[1]);
        const agentId = pid ? agentByPid(pid) : null;
        // ToS 封禁（影子封只在真实生成时报 403 TOS_VIOLATION）：按账号上报，标封禁、自动停用并迁走会话
        if (kind === 'tos') {
          if (email) rotator.reportOutcome(email, { ok: false, status: 403, message: line }).catch(error => log('report tos failed', error.message));
          continue;
        }
        // 带恢复时间的硬限流（「Resets in 4h19m51s」）直接按账号记冷却：额度汇总在限流后会显示接近满额，
        // 只复查汇总的话旧版中间层上的会话会反复被分回这个号
        if (email && /\bResets in\s+\d|quota will reset after\s+\d/i.test(line)) {
          const model = agentId ? store.readState().agents?.[agentId]?.model || '' : '';
          rotator.reportOutcome(email, { ok: false, message: line, model }).catch(error => log('report quota hold failed', error.message));
        }
        if (agentId) enqueueRecover(agentId, 'agy-log', { quotaHint: true });
      }
    }
    return mainHit;
  }

  // Paseo 守护进程日志（pino JSON）：antigravity 会话的 turn_failed → 尝试自动继续
  let paseoLogPos = null;
  function tailPaseoLog({ prime = false } = {}) {
    let stat;
    try { stat = fs.statSync(paths.paseoLog); } catch { return []; }
    if (prime || !paseoLogPos || paseoLogPos.ino !== stat.ino || stat.size < paseoLogPos.size) {
      // 首次 / 轮转：首次从末尾开始，轮转后从头读
      const fromStart = !prime && paseoLogPos !== null;
      paseoLogPos = { ino: stat.ino, size: fromStart ? 0 : stat.size };
      if (!fromStart) return [];
    }
    if (stat.size <= paseoLogPos.size) return [];
    const length = Math.min(stat.size - paseoLogPos.size, 8 * 1024 * 1024);
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(paths.paseoLog, 'r');
    try { fs.readSync(fd, buf, 0, length, stat.size - length); } finally { fs.closeSync(fd); }
    paseoLogPos.size = stat.size;
    const failed = [];
    const providerName = store.readConfig().paseoProvider || 'antigravity';
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.includes('turn_failed') || !line.includes(providerName)) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.msg === 'handleStreamEvent: turn_failed' && String(entry.provider || '').startsWith(providerName) && entry.agentId) {
          const errMsg = String(entry.error || '');
          failed.push(entry.agentId);
          log('paseo turn_failed', entry.agentId, errMsg.slice(0, 200));
          enqueueRecover(entry.agentId, 'paseo-turn-failed', {
            quotaHint: isQuotaMessage(errMsg),
            deadTransport: /ACP agent exited unexpectedly|acp session is closed/i.test(errMsg),
          });
        }
      } catch { /* 半行 */ }
    }
    return failed;
  }

  // withLines：返回 { name, line }（命中的那一行），否则只返回文件名
  function scanDir(dir, prime, { withLines = false } = {}) {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter(n => n.endsWith('.log'));
    } catch {
      return [];
    }
    const hits = [];
    const cutoff = Date.now() - 6 * 3600_000;
    for (const name of names) {
      const file = path.join(dir, name);
      let stat;
      try { stat = fs.statSync(file); } catch { continue; }
      const offset = logOffsets.get(file);
      // 启动时已有的日志从末尾开始看；之后新出现的日志从头看
      if (prime) { logOffsets.set(file, stat.size); continue; }
      if (stat.mtimeMs < cutoff) continue;
      const from = offset ?? 0;
      if (stat.size <= from) { logOffsets.set(file, stat.size); continue; }
      const length = Math.min(stat.size - from, 4 * 1024 * 1024);
      const buf = Buffer.alloc(length);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, buf, 0, length, stat.size - length); } finally { fs.closeSync(fd); }
      logOffsets.set(file, stat.size);
      let quotaHit = false;
      let tosHit = false;
      for (const line of buf.toString('utf8').split('\n')) {
        if (!quotaHit && isQuotaLogLine(line)) {
          quotaHit = true;
          hits.push(withLines ? { name, line, kind: 'quota' } : name);
          log('quota error in agy log', file, line.slice(0, 200));
        }
        if (withLines && !tosHit && isTosLogLine(line)) {
          tosHit = true;
          hits.push({ name, line, kind: 'tos' });
          log('tos violation in agy log', file, line.slice(0, 200));
        }
        if (quotaHit && (tosHit || !withLines)) break;
      }
    }
    return hits;
  }


  // ---------------------------------------------------------------- HTTP

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024) throw Object.assign(new Error('请求体过大'), { status: 413 });
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return text ? JSON.parse(text) : {};
  }

  // 进行中的轮次（中间层在绑定里记 busy / live；旧版中间层只有 busy 和 lastPromptAt，没有 token）
  function liveTurns() {
    const out = [];
    for (const [key, b] of Object.entries(store.readState().agents || {})) {
      if (!b.busy || !pidAlive(b.pid)) continue;
      const l = b.live || {};
      out.push({ key, account: l.account || b.email, model: l.model || b.model || '', startedAt: l.startedAt || b.lastPromptAt || b.startedAt, attempt: l.attempt || 1, tokens: l.tokens ?? null, modelCalls: l.modelCalls ?? null, toolCalls: l.toolCalls ?? null, updatedAt: l.updatedAt || null, paseo: Boolean(b.paseo), client: b.client || '' });
    }
    return out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  }

  // 容量估算按两个文件的大小与修改时间缓存，最多 60 秒重算一次
  let capacityCache = null;
  function capacity(accounts) {
    const live = liveTurns();
    const stamp = f => { try { const st = fs.statSync(f); return `${st.size}:${st.mtimeMs}`; } catch { return '-'; } };
    const key = [stamp(paths.requestsFile), stamp(paths.quotaHistoryFile), live.map(l => `${l.key}:${l.startedAt}:${l.tokens}`).join(','), accounts.map(a => `${a.email}:${a.status.usable}:${a.disabled}`).join(',')].join('|');
    if (capacityCache && capacityCache.key === key && Date.now() - capacityCache.at < 60_000) return capacityCache.value;
    const value = estimatePool({
      accounts: accounts.map(a => ({ email: a.email, tier: a.meta?.paidTier || a.meta?.tierName || '', usable: Boolean(a.status?.usable) && !a.disabled })),
      history: store.readQuotaHistory(),
      records: store.readRequests(),
      live,
    });
    capacityCache = { key, at: Date.now(), value };
    return value;
  }

  function send(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  function serveStatic(res, name) {
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
    const file = path.join(__dirname, 'public', name);
    if (!file.startsWith(path.join(__dirname, 'public') + path.sep)) return send(res, 404, { error: 'not found' });
    fs.readFile(file, (error, data) => {
      if (error) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
      res.end(data);
    });
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveStatic(res, 'index.html');
    if (req.method === 'GET' && /^\/(app\.js|styles\.css)$/.test(p)) return serveStatic(res, p.slice(1));
    if (req.method === 'GET' && p === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (p === '/api/health') return send(res, 200, { ok: true, version: pkg.version, pid: process.pid, nextCheckAt: nextTickAt && new Date(nextTickAt).toISOString() });
    if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    // 令牌在 0600 的 control.token 里：同机其他用户拿不到，也就看不到账号列表、不能切号
    if (req.headers[TOKEN_HEADER] !== token) return send(res, 401, { error: `需要 ${TOKEN_HEADER}（agy-rotate web 打印带令牌的地址）` });

    if (req.method === 'GET' && p === '/api/status') {
      const snap = rotator.snapshot();
      snap.agents = await withPaseoInfo(snap.agents);
      try { snap.capacity = capacity(snap.accounts); } catch (error) { snap.capacity = { error: error.message }; }
      let swarms = swarmSummaryCache.value || { total: 0, active: 0, running: 0, items: [], byKey: {} };
      if (!swarmSummaryCache.value || Date.now() - swarmSummaryCache.at > 5_000) {
        try {
          const sList = listSwarms(paths, { sessionMap: await buildSwarmSessionMap(snap.agents), cache: swarmCache });
          const byKey = {};
          for (const s of sList) {
            if (s.session?.key && !byKey[s.session.key]) {
              byKey[s.session.key] = { id: s.id, title: s.title, status: s.status, active: s.active, working: s.counts.working, waiting: s.counts.waiting, boardCount: s.boardCount };
            }
          }
          swarms = {
            total: sList.length,
            active: sList.filter(s => s.active).length,
            running: sList.filter(s => s.status === 'running').length,
            items: sList.slice(0, 20).map(s => ({
              id: s.id, title: s.title, status: s.status, active: s.active,
              working: s.counts.working, waiting: s.counts.waiting, boardCount: s.boardCount,
              updatedAt: s.updatedAt, sessionKey: s.session?.key || '', sessionName: s.session?.name || '',
            })),
            byKey,
          };
          swarmSummaryCache = { at: Date.now(), value: swarms };
        } catch (error) { log('swarms scan error', error.message); }
      }
      return send(res, 200, { ...snap, version: pkg.version, update: { ...updateState }, swarms, events: store.readEvents(Number(url.searchParams.get('events') || 40)), daemon: { pid: process.pid, port: listenPort, nextCheckAt: nextTickAt && new Date(nextTickAt).toISOString(), lastTick, tickRunning: Boolean(tickRunning) } });
    }
    if (req.method === 'GET' && p === '/api/swarms') {
      const sessionMap = await buildSwarmSessionMap(null, discoverSwarmIds(paths));
      return send(res, 200, { items: listSwarms(paths, { sessionMap, cache: swarmCache }) });
    }
    const smt = p.match(/^\/api\/swarms\/([^/]+)\/members\/([^/]+)\/transcript$/);
    if (req.method === 'GET' && smt) {
      const swarmId = decodeURIComponent(smt[1]);
      const memberName = decodeURIComponent(smt[2]);
      if (!isValidSwarmId(swarmId)) return send(res, 400, { error: '无效的蜂群 ID' });
      const data = getMemberTranscript(paths, swarmId, memberName, { limit: Number(url.searchParams.get('limit')) || 80 });
      if (!data) return send(res, 404, { error: `未找到蜂群 ${swarmId} 或成员 ${memberName}` });
      return send(res, 200, data);
    }
    const sm = p.match(/^\/api\/swarms\/([^/]+)$/);
    if (req.method === 'GET' && sm) {
      const swarmId = decodeURIComponent(sm[1]);
      if (!isValidSwarmId(swarmId)) return send(res, 400, { error: '无效的蜂群 ID' });
      const afterSeq = Number(url.searchParams.get('afterSeq')) || 0;
      const sessionMap = await buildSwarmSessionMap(null, [swarmId]);
      const detail = getSwarmDetail(paths, swarmId, { afterSeq, sessionMap, cache: swarmCache });
      if (!detail) return send(res, 404, { error: `未找到蜂群 ${swarmId}` });
      return send(res, 200, detail);
    }
    if (req.method === 'GET' && p === '/api/requests') {
      const q = Object.fromEntries(url.searchParams);
      const records = store.readRequests();
      const since = RANGES[q.range] ? Date.now() - RANGES[q.range].span : 0;
      const page = pageRequests(records, { account: q.account, outcome: q.outcome, kind: q.kind, model: q.model, key: q.key, since, before: q.before }, Math.min(500, Number(q.limit) || 100));
      const facets = { models: [...new Set(records.map(r => r.model).filter(Boolean))].sort(), accounts: [...new Set(records.map(r => r.account).filter(Boolean))].sort() };
      const live = liveTurns().filter(l => (!q.account || l.account === q.account) && (!q.key || l.key === q.key) && (!q.model || l.model === q.model));
      return send(res, 200, { ...page, live, facets, recordedSince: records[0]?.at || null, sessions: await sessionNames([...page.items.map(r => r.key), ...live.map(l => l.key), ...(q.key ? [q.key] : [])]) });
    }
    if (req.method === 'GET' && p === '/api/stats') {
      const range = RANGES[url.searchParams.get('range')] ? url.searchParams.get('range') : '24h';
      const records = store.readRequests();
      const account = String(url.searchParams.get('account') || '').toLowerCase();
      const stats = summarize(account ? records.filter(r => r.account === account) : records, { range });
      const live = liveTurns().filter(l => !account || l.account === account);
      const body = { ...stats, live, recordedSince: records[0]?.at || null, sessions: await sessionNames([...stats.bySession.map(s => s.key), ...live.map(l => l.key)]) };
      // 按账号看时附上额度走势与容量估算
      if (account) {
        const history = store.readQuotaHistory();
        body.account = account;
        body.quotaSeries = quotaSeries({ email: account, history, range });
        body.estimate = estimateAccount({ email: account, history, records, live });
        body.quotaSince = history.find(s => s.email === account)?.at || null;
      }
      return send(res, 200, body);
    }
    if (req.method === 'POST' && p === '/api/check') return send(res, 200, await runTick('manual'));
    if (req.method === 'POST' && p === '/api/update/check') return send(res, 200, await runUpdateCheck('manual', { allowAutoApply: false }));
    if (req.method === 'POST' && p === '/api/update/apply') return send(res, 200, await runUpdateApply('manual'));
    if (req.method === 'POST' && p === '/api/agents/rebalance') {
      const body = await readBody(req).catch(() => ({}));
      return send(res, 200, await rotator.rebalanceAgents(body.from));
    }
    if (req.method === 'POST' && p === '/api/agents/migrate') {
      const body = await readBody(req).catch(() => ({}));
      return send(res, 200, await rotator.migrateAgentsTo(body.to, { from: body.from || '', includePinned: body.includePinned !== false }));
    }
    const am = p.match(/^\/api\/agents\/([^/]+)(?:\/(resume|move|upgrade))?$/);
    if (am) {
      const agentId = decodeURIComponent(am[1]);
      if (req.method === 'POST' && am[2] === 'upgrade') {
        const body = await readBody(req).catch(() => ({}));
        return send(res, 200, (await rotator.upgradeProxies({ only: agentId, force: Boolean(body.force) }))[0] || { action: 'current' });
      }
      if (req.method === 'POST' && am[2] === 'resume') return send(res, 200, await rotator.recoverAgent(agentId, { trigger: 'manual', force: true }));
      if (req.method === 'POST' && am[2] === 'move') return send(res, 200, await rotator.moveAgent(agentId, String((await readBody(req)).email || '').toLowerCase()));
      if (req.method === 'DELETE' && !am[2]) return send(res, 200, { ok: await rotator.forgetAgent(agentId) });
    }
    if (req.method === 'POST' && p === '/api/refresh-all') {
      const body = await readBody(req).catch(() => ({}));
      return send(res, 200, await rotator.refreshAll({ scope: body.scope === 'all' ? 'all' : 'healthy' }));
    }
    if (req.method === 'POST' && p === '/api/warmup-all') {
      const body = await readBody(req).catch(() => ({}));
      return send(res, 200, await rotator.warmupAll({ group: body.group || '' }));
    }
    if (req.method === 'POST' && p === '/api/login/start') {
      const body = await readBody(req);
      for (const [id, session] of loginSessions) if (Date.parse(session.expiresAt) <= Date.now()) loginSessions.delete(id);
      if (loginSessions.size >= 5) loginSessions.delete(loginSessions.keys().next().value);
      const session = rotator.startLogin({ loginHint: String(body.loginHint || '').trim() });
      loginSessions.set(session.id, session);
      return send(res, 200, { id: session.id, authorizationUrl: session.authorizationUrl, redirectUri: session.redirectUri, expiresAt: session.expiresAt });
    }
    if (req.method === 'POST' && p === '/api/login/complete') {
      const body = await readBody(req);
      const session = loginSessions.get(String(body.id || ''));
      if (!session) return send(res, 400, { error: '登录会话不存在或已过期（守护进程重启也会清掉），请重新生成登录链接' });
      const result = await rotator.completeLogin(session, body.callback, { activate: Boolean(body.activate) });
      loginSessions.delete(session.id);
      return send(res, 200, result);
    }
    if (req.method === 'PUT' && p === '/api/config') {
      const body = await readBody(req);
      const allowed = [
        'autoRotate', 'keyringRefreshRecovery', 'groups', 'threshold', 'fiveHourThreshold', 'weeklyThreshold',
        'checkIntervalSec', 'busyCheckIntervalSec', 'minSwitchIntervalSec', 'maxSwitchesPerDay', 'candidateFreshSec',
        'assignMode', 'spreadMaxAccounts', 'spreadAccounts', 'spreadProxyUrl',
        'stickySessions', 'stickyFailover', 'stickyTtlHours',
        'rampHours', 'rampMaxSessions', 'cooldownEnabled', 'tosAutoDisable', 'scheduleStarter',
        'autoResume', 'resumePrompt', 'resumeMinGapSec', 'maxResumesPerDay',
        'maxRetriesPerTurn', 'retryDelaySec', 'retryPrompt',
        'proxyAutoUpgrade', 'autoUpdate', 'updateCheckIntervalSec',
        'autoWarmup', 'warmupIdleMin',
      ];
      const patch = Object.fromEntries(Object.entries(body).filter(([k]) => allowed.includes(k)));
      if (patch.spreadProxyUrl !== undefined) {
        const curRaw = store.readConfig().spreadProxyUrl || '';
        const curMasked = maskProxyUrl(curRaw);
        const incoming = String(patch.spreadProxyUrl ?? '').trim();
        if (incoming && incoming === curMasked && incoming.includes('***@')) {
          delete patch.spreadProxyUrl;
        } else {
          patch.spreadProxyUrl = normalizeProxyUrl(incoming, { strict: true });
        }
      }
      const next = await store.withLock(() => store.writeConfig(patch));
      const logPatch = patch.spreadProxyUrl !== undefined ? { ...patch, spreadProxyUrl: maskProxyUrl(patch.spreadProxyUrl) } : patch;
      store.event('config', `修改设置：${JSON.stringify(logPatch)}`);
      return send(res, 200, { ...next, spreadProxyUrl: maskProxyUrl(next.spreadProxyUrl || ''), spreadProxyDisplay: maskProxyUrl(next.spreadProxyUrl || ''), hasSpreadProxy: Boolean(next.spreadProxyUrl) });
    }
    const cd = p.match(/^\/api\/accounts\/([^/]+)\/cooldown\/clear$/);
    if (req.method === 'POST' && cd) {
      const email = decodeURIComponent(cd[1]).toLowerCase();
      if (!store.getAccount(email)) return send(res, 404, { error: `账号池里没有 ${email}` });
      const body = await readBody(req).catch(() => ({}));
      return send(res, 200, await rotator.clearCooldown(email, { group: body.group || '', includeVerify: Boolean(body.includeVerify), includeSuspended: Boolean(body.includeSuspended) }));
    }
    const m = p.match(/^\/api\/accounts\/([^/]+)(?:\/(use|check|enable|disable|note|settings|proxy|warmup))?$/);
    if (m) {
      const email = decodeURIComponent(m[1]).toLowerCase();
      if (!store.getAccount(email)) return send(res, 404, { error: `账号池里没有 ${email}` });
      const action = m[2];
      if (req.method === 'DELETE' && !action) return send(res, 200, (await rotator.remove(email)) || { ok: true });
      if (req.method === 'POST' && action === 'use') return send(res, 200, await rotator.activate(email, { reason: '网页手动切换' }));
      if (req.method === 'POST' && action === 'check') return send(res, 200, await rotator.checkAccount(email, { reason: 'manual' }));
      if (req.method === 'POST' && action === 'warmup') {
        const body = await readBody(req).catch(() => ({}));
        return send(res, 200, await rotator.warmupAccount(email, { group: body.group || '', reason: 'manual', force: body.force !== false }));
      }
      if (req.method === 'POST' && action === 'enable') return send(res, 200, (await rotator.setDisabled(email, false)) || { ok: true });
      if (req.method === 'POST' && action === 'disable') return send(res, 200, (await rotator.setDisabled(email, true)) || { ok: true });
      if (req.method === 'POST' && action === 'note') return send(res, 200, (await rotator.setNote(email, (await readBody(req)).note)) || { ok: true });
      if ((req.method === 'PUT' || req.method === 'POST') && (action === 'settings' || action === 'proxy')) {
        const body = await readBody(req);
        return send(res, 200, await rotator.updateAccountSettings(email, body));
      }
    }
    return send(res, 404, { error: 'not found' });
  }

  // 监听地址：默认只有 127.0.0.1；config.listen 可再加内网地址（逐个绑定，不监听所有网卡）
  const hosts = host ? [host] : cfg.listen;
  const handler = (req, res) => {
    route(req, res).catch(error => send(res, error.status || 500, { error: error.message }));
  };
  const servers = hosts.map(() => http.createServer(handler));
  const server = servers[0];

  async function start() {
    await rotator.syncTokenFile();
    rememberTokenFile();
    scanLogs({ prime: true });
    tailPaseoLog({ prime: true });
    for (const [i, h] of hosts.entries()) {
      await new Promise((resolve, reject) => {
        servers[i].once('error', reject);
        servers[i].listen(i === 0 ? listenPort : server.address().port, h, resolve);
      });
    }
    log(`agy-rotate 守护进程已启动 ${hosts.map(h => `http://${h}:${server.address().port}/`).join(' ')} pid=${process.pid}`);
    const tokenTimer = setInterval(pollTokenFile, TOKEN_POLL_MS);
    const logTimer = setInterval(() => {
      try { tailPaseoLog(); } catch (error) { log('paseo log error', error.message); }
      if (!scanLogs()) return;
      const gap = store.readConfig().logTriggerMinGapSec * 1000;
      if (Date.now() - lastLogTriggerAt < gap) return;
      lastLogTriggerAt = Date.now();
      runTick('agy-log');
    }, LOG_POLL_MS);
    const heartbeat = setInterval(publishDaemonState, 60_000);
    // 正在服务的账号每分钟左右读一次额度；当前账号到线（或按消耗速度预计到线）就立刻巡检换号
    let busyRunning = false;
    const busyTimer = setInterval(async () => {
      if (busyRunning) return;
      busyRunning = true;
      try {
        const r = await rotator.busyCheck();
        if (r.needTick) await runTick('busy');
      } catch (error) {
        log('busy check error', error.message);
      } finally {
        busyRunning = false;
      }
    }, BUSY_POLL_MS);
    // 旧版中间层的会话空闲后自动升级：每分钟最多 2 个，条件见 core.js proxyAutoUpgrade
    let upgradeRunning = false;
    const upgradeTimer = setInterval(async () => {
      if (upgradeRunning || !store.readConfig().proxyAutoUpgrade) return;
      upgradeRunning = true;
      try {
        for (const r of await rotator.upgradeProxies({ idleMs: 600_000, logWindowMs: 900_000, limit: 2 })) {
          if (['reloaded', 'failed'].includes(r.action)) log('proxy upgrade', JSON.stringify(r));
        }
      } catch (error) {
        log('proxy upgrade error', error.message);
      } finally {
        upgradeRunning = false;
      }
    }, UPGRADE_POLL_MS);
    let warmupRunning = false;
    const runWarmupSweep = async () => {
      if (warmupRunning || stopped) return;
      warmupRunning = true;
      try {
        for (const r of await rotator.warmupTick({ limit: 2 })) {
          if (r && r.action && !['skipped', 'waiting'].includes(r.action)) log('warmup', JSON.stringify(r));
        }
      } catch (error) {
        log('warmup error', error.message);
      } finally {
        warmupRunning = false;
      }
    };
    const warmupTimer = setInterval(runWarmupSweep, WARMUP_POLL_MS);
    timers.push(tokenTimer, logTimer, heartbeat, busyTimer, upgradeTimer, warmupTimer);
    // 启动后先等一小段再首查，避免和 systemd 重启风暴叠在一起
    const first = setTimeout(async () => {
      await runTick('startup');
      scheduleTick();
    }, 3_000 + Math.random() * 7_000);
    timers.push(first);
    const firstWarmup = setTimeout(() => {
      if (!stopped) runWarmupSweep();
    }, 35_000);
    firstWarmup.unref?.();
    timers.push(firstWarmup);
    if (shouldScheduleUpdate) {
      const firstUpdate = setTimeout(async () => {
        if (stopped) return;
        await runUpdateCheck('startup', { allowAutoApply: true });
        scheduleUpdateCheck();
      }, 45_000);
      firstUpdate.unref?.();
      timers.push(firstUpdate);
    }
    await publishDaemonState();
  }

  async function stop() {
    stopped = true;
    for (const t of timers) { clearTimeout(t); clearInterval(t); }
    await Promise.all(servers.map(srv => new Promise(resolve => srv.close(() => resolve()))));
    if (tickRunning) await tickRunning.catch(() => {});
    if (updateRunning) await updateRunning.catch(() => {});
  }

  return { start, stop, server, store, rotator, runTick, runUpdateCheck, runUpdateApply, scanLogs, tailPaseoLog, pollTokenFile, enqueueRecover, get recoverIdle() { return recoverChain; }, get token() { return token; }, get port() { return server.address()?.port ?? listenPort; } };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  // 某个后台任务漏掉的 Promise 拒绝不该让整个守护进程退出：记下来继续跑
  process.on('unhandledRejection', error => log('未处理的 Promise 拒绝', error?.stack || String(error)));
  process.on('uncaughtException', error => { log('未捕获的异常，退出（systemd 会重启）', error?.stack || String(error)); process.exit(1); });
  const daemon = createDaemon();
  daemon.start().catch(error => {
    console.error(error.stack || error.message);
    process.exit(1);
  });
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, async () => {
      log(`收到 ${sig}，退出`);
      await daemon.stop();
      process.exit(0);
    });
  }
}
