// ACP 中间层：客户端 ↔ 本进程 ↔ agy acp（stdio，换行分隔的 JSON-RPC）。
// 平时原样转发（agy 发给客户端的请求重新编号，换号前后不会撞号）。一轮对话报错、或 agy 日志里出现额度报错时：
// 现查绑定的账号 → 确实用尽 → 换到有额度的账号重启 agy → initialize + session/load 原会话（吞掉重放的历史）
// → 恢复模型 / 模式 → 发「继续」→ 把这轮结果当作原来那轮的回应交给客户端。客户端只看到这一轮变长了。
// 下一轮开始前若绑定的账号已用尽（且没有在途的轮次），先换号再转发。

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { ensureLoopbackNoProxy, hasCloudCodeEndpointArg, startCloudCodeProxy } from './ccpa-proxy.js';
import { neutralizeGeminiEnv } from './proxy-transport.js';
import { UNUSABLE_REASONS, accountStatus, isModelNotFoundMessage, isQuotaLogLine, isQuotaMessage, isRegionMessage, isStrictSticky, isTransientMessage, resumeBlocked, sessionConfig, summarizeError } from './core.js';
import { shadowDir } from './shadow.js';

// 中间层版本：行为有变化（比如开始记请求）时加 1。已在运行的中间层进程不会加载新代码，
// 守护进程按绑定里记的版本找出旧进程，空闲时让 Paseo 重新拉起（见 Rotator.upgradeProxies）
export const PROXY_VERSION = 24;
// 从这个版本起中间层自己处理轮内与轮外（后台任务唤醒期）换号继续，守护进程不再接手
export const PROXY_HANDLES_SINCE = 7;
// 一轮进行中最多每隔这么久检查一次运行账号是否到线（每个模型请求前读一次状态文件，节流）
const HOP_CHECK_MS = 10_000;

const PRIVATE = 'agy-rotate:';
const SYNTHETIC = 'agy-rotate-oot:';
const OUT_ID_BASE = 1_000_000_000;
const PRIVATE_TIMEOUT_MS = 180_000;
const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'canceled']);
const ACTIVE_TRANSCRIPT_TYPES = new Set(['SYSTEM_MESSAGE', 'GENERIC', 'CHECKPOINT', 'USER_INPUT']);

// agy 上游 API 报错都是英文系统文案（「⚠ CODE (code N): …」「⚠ Individual quota reached…」「⚠ There was a network issue…」）；
// 排除普通回复正文与中文提示（如「⚠ 注意：…」），避免把正常回复误判为失败或误触发换号
export function isAgyErrorMessage(text) {
  const s = String(text || '').trim();
  if (!s.startsWith('⚠')) return false;
  if (isQuotaMessage(s) || isTransientMessage(s)) return true;
  return /^⚠\s*(?:[A-Z][A-Z0-9_]{3,}\b|\(code \d{3}\)|[A-Za-z][^\n]{4,})/.test(s) && !/[\u4e00-\u9fff]/.test(s.slice(0, 40));
}

// 报错里带明确的恢复时间（「Resets in 3h33m45s」）：这是 Google 的硬限流，直接记冷却，不必等额度汇总确认
// （2026-11-26 实测限流后汇总会显示接近满额，等它确认就永远不换号）
const hasResetHint = text => /\bResets in\s+\d|quota will reset after\s+\d/i.test(String(text || ''));

function isDaemonUpdate(u) {
  for (const obj of [u?.rawInput, u?.args, u?.input]) {
    if (!obj || typeof obj !== 'object') continue;
    for (const k of ['IsDaemon', 'isDaemon', 'is_daemon']) {
      if (obj[k] === true || obj[k] === 'true') return true;
    }
  }
  return false;
}

export function createAcpProxy({
  rotator, key, email, appDataDir, agyBin, agyArgs = [],
  input, output, env = process.env, log = () => {},
  logPollMs = 2000, killGraceMs = 3000, retryDelayMs = null,
  replayQuietMs = 400, replayMaxMs = 4000,
  bgSettleMs = 5000, bgErrorSettleMs = 600, bgIdleTimeoutMs = 15 * 60_000,
  respawnDelayMs = 1500, maxUnexpectedRespawns = 3, crashWindowMs = 5 * 60_000,
  cloudCodeEndpoint = '', onAccountChange = null, onClose = null, tokenEmail = null,
}) {
  const store = rotator.store;
  const sessions = new Map(); // sessionId → { cwd, mcpServers, modelId, modeId }
  const pendingNew = new Map(); // 客户端 session/new 的 id → { cwd, mcpServers }
  const clientLoads = new Map(); // 客户端 session/load 的 id → sessionId
  const clientReplaying = new Map(); // 客户端主动 session/load 重放窗口：sessionId → { pending, quietTimer, maxTimer, settled, resolveSettled }
  const inflight = new Map(); // 客户端 session/prompt 的 id（或 SYNTHETIC 轮外恢复 id）→ { sessionId, cancelled, synthetic, bgHold, retryTimer }
  const agentReqs = new Map(); // 转发给客户端的编号 → { gen, id }
  const privates = new Map(); // 本进程自己发给 agy 的请求 id → { fn, timer, genN, kind }
  const loading = new Set(); // 本进程换号时 session/load 的会话：吞掉它重放的 session/update
  // 真实 agy 在 session/load 返回之后还会继续推一段历史（2026-11-22 实测），所以加载完要等安静期再发继续，
  // 否则重放尾巴会落到新一轮里：客户端重复显示旧消息，旧报错还会被当成这一轮的错误。
  let lastAgentUpdateAt = 0;
  let lastActivityNotedAt = 0;
  const turns = new Map(); // inflight key → 本轮记录（换号继续/自动重试时 attempt +1）
  const sessionError = new Map(); // sessionId → 本轮 agy 发出的「⚠ CODE (code N): …」错误消息
  const pendingWarns = new Map(); // sessionId → 暂存的 ⚠ 错误通知（自动恢复接管时丢弃，否则交还客户端）
  const sessionTools = new Map(); // sessionId → Map<toolCallId, { startedAt, status, isDaemon, name }>
  const outOfTurnTimers = new Map(); // sessionId → 轮外 ⚠ 错误防抖定时器
  const crashTimestamps = []; // agy 异常退出时间戳（滑窗限频，防止死循环）
  let nextOut = 0;
  let nextPrivate = 0;
  let nextSynthetic = 0;
  let genCounter = 0;
  let initParams = null;
  let gen = null;
  let swapping = null;
  let respawnTimer = null;
  let respawnWake = null;
  let clientClosed = false;
  let closed = false;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  let clientChain = Promise.resolve();

  const send = obj => { if (!closed) output.write(`${JSON.stringify(obj)}\n`); };
  const replayed = sessionId => Boolean(sessionId) && loading.has(sessionId);
  const toAgent = obj => { if (gen && !gen.exited) gen.child.stdin.write(`${JSON.stringify(obj)}\n`); };

  function flushWarns(sessionId) {
    const list = pendingWarns.get(sessionId);
    if (!list?.length) return;
    pendingWarns.delete(sessionId);
    for (const m of list) send(m);
  }

  function dropWarns(sessionId) {
    pendingWarns.delete(sessionId);
  }

  function clearBgHold(entry) {
    if (!entry?.bgHold) return;
    clearTimeout(entry.bgHold.settleTimer);
    clearTimeout(entry.bgHold.errorTimer);
    clearTimeout(entry.bgHold.idleTimer);
    entry.bgHold = null;
  }

  function clearClientReplay(sessionId) {
    const r = clientReplaying.get(sessionId);
    if (!r) return;
    clearTimeout(r.quietTimer);
    clearTimeout(r.maxTimer);
    clientReplaying.delete(sessionId);
    r.resolveSettled();
  }

  function clearAllClientReplays() {
    for (const sid of [...clientReplaying.keys()]) clearClientReplay(sid);
    clientLoads.clear();
  }

  function startClientReplay(sessionId, reqId) {
    if (!sessionId) return;
    clearClientReplay(sessionId);
    let resolveSettled;
    const settled = new Promise(resolve => { resolveSettled = resolve; });
    clientReplaying.set(sessionId, { pending: reqId !== undefined, quietTimer: null, maxTimer: null, settled, resolveSettled });
    if (reqId !== undefined) clientLoads.set(reqId, sessionId);
  }

  function finishClientLoadResponse(sessionId, hasError) {
    const r = clientReplaying.get(sessionId);
    if (!r) return;
    if (hasError) { clearClientReplay(sessionId); return; }
    r.pending = false;
    clearTimeout(r.quietTimer);
    clearTimeout(r.maxTimer);
    r.maxTimer = setTimeout(() => clearClientReplay(sessionId), replayMaxMs);
    r.maxTimer.unref?.();
    r.quietTimer = setTimeout(() => clearClientReplay(sessionId), replayQuietMs);
    r.quietTimer.unref?.();
  }

  function touchClientReplay(sessionId) {
    const r = clientReplaying.get(sessionId);
    if (!r || r.pending) return;
    clearTimeout(r.quietTimer);
    r.quietTimer = setTimeout(() => clearClientReplay(sessionId), replayQuietMs);
    r.quietTimer.unref?.();
  }

  function cancelRespawnWait() {
    if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
    if (respawnWake) { const w = respawnWake; respawnWake = null; w(); }
  }

  function failPrivatesForGen(genN, reason) {
    for (const [pid, p] of [...privates]) {
      if (p.genN !== genN) continue;
      privates.delete(pid);
      if (p.timer) clearTimeout(p.timer);
      if (p.kind === 'call') p.fn({ error: { code: -32603, message: reason } });
    }
  }

  function finish(code) {
    if (closed) return;
    closed = true;
    cancelRespawnWait();
    note({ busy: false, live: null });
    clearInterval(logTimer);
    for (const entry of inflight.values()) {
      clearBgHold(entry);
      if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
    }
    for (const t of outOfTurnTimers.values()) clearTimeout(t);
    outOfTurnTimers.clear();
    clearAllClientReplays();
    pendingWarns.clear();
    for (const [pid, p] of [...privates]) {
      privates.delete(pid);
      if (p.timer) clearTimeout(p.timer);
      p.fn({ error: { code: -32603, message: 'agy-rotate: 已退出' } });
    }
    try { onClose?.(); } catch { /* 忽略 */ }
    resolveDone(code);
  }

  // 实际发请求的账号：一轮中途换号后 ccpa 用新账号的凭证，agy 进程还在原账号上（下一轮开始前才切）。
  // 报错归因、恢复判断都要看它，否则会去查 agy 进程的账号，认为「没问题」把报错交还客户端（2026-11-27 实测）
  const servingEmail = () => (typeof tokenEmail === 'function' && tokenEmail()) || gen.email;

  function startAgent(dir, account) {
    const n = ++genCounter;
    sessionTools.clear();
    for (const t of outOfTurnTimers.values()) clearTimeout(t);
    outOfTurnTimers.clear();
    clearAllClientReplays();
    try { onAccountChange?.(account); } catch { /* 忽略 */ }
    const extraArgs = cloudCodeEndpoint && !hasCloudCodeEndpointArg(agyArgs) ? ['--cloud_code_endpoint', cloudCodeEndpoint] : [];
    const baseChildEnv = typeof rotator.childProxyEnv === 'function'
      ? rotator.childProxyEnv(account, env, { ensureLoopback: Boolean(extraArgs.length) })
      : (extraArgs.length ? ensureLoopbackNoProxy(env) : env);
    const child = spawn(agyBin, ['acp', '--app-data-dir', dir, ...extraArgs, ...agyArgs], { stdio: ['pipe', 'pipe', 'inherit'], env: baseChildEnv });
    const g = { n, child, pid: child.pid, email: account, quotaSeen: false, logFile: null, logPos: 0, exited: false };
    child.stdin.on('error', () => {});
    readline.createInterface({ input: child.stdout }).on('line', line => onAgentLine(g, line));
    child.on('error', error => log('agy 启动失败', error.message));
    child.on('exit', (code, signal) => {
      g.exited = true;
      const reason = signal ? `signal ${signal}` : `code ${code ?? 0}`;
      failPrivatesForGen(g.n, `agy 进程已退出（${reason}）`);
      // 换号/重启时主动结束的旧进程不影响客户端
      if (gen !== g) return;
      // 换号或拉起阶段新进程立刻退出：由 swap() 的 catch 接管，不在这里吞掉上下文
      if (swapping) return;
      // 客户端已断开、或尚未建立过会话（初始化阶段失败）：按原行为退出
      if (closed || clientClosed || !sessions.size) {
        finish(code ?? (signal ? 1 : 0));
        return;
      }
      scheduleCrashRespawn(g, code, signal);
    });
    rotator.updateAgent(key, { agyPid: child.pid, runningEmail: account, pendingSwitchFrom: null }).catch(() => {});
    return g;
  }

  function stopAgent(g) {
    if (!g || g.exited) return;
    try { g.child.stdin.end(); } catch { /* 已关闭 */ }
    g.child.kill('SIGTERM');
    setTimeout(() => { if (!g.exited) g.child.kill('SIGKILL'); }, killGraceMs).unref?.();
  }

  function privateCall(method, params) {
    const id = `${PRIVATE}${++nextPrivate}`;
    const g = gen;
    if (!g || g.exited) return Promise.resolve({ error: { code: -32603, message: `${method}：agy 未运行` } });
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        privates.delete(id);
        resolve({ error: { code: -32603, message: `${method} 超时` } });
      }, PRIVATE_TIMEOUT_MS);
      timer.unref?.();
      privates.set(id, { fn: resolve, timer, genN: g.n, kind: 'call' });
      toAgent({ jsonrpc: '2.0', id, method, params });
    });
  }

  // agy 1.5.x（2026-11-26 在 darwin arm64 / ACP 1.5.15 实测）在全新 app-data-dir 上，即使影子目录里
  // 已有合法 OAuth token 文件，session/new 仍回 -32000 "Authentication required"；必须先在同一条 ACP
  // 连接上成功调用一次 authenticate(oauth-personal) 完成激活。成功后该目录被持久化激活，之后新进程往往
  // 不再需要这一步。这里对每个 agy 世代最多补一次该握手并缓存结果；fake/旧版 agy 回 -32601、超时或网络
  // 失败都不阻断，继续把 session/new 透传给 agy，由它自行决定（已激活的目录会直接放行）。
  const AUTH_CALL_TIMEOUT_MS = 25_000;
  function ensureGenAuth(g = gen) {
    if (!g || g.exited) return Promise.resolve(false);
    if (g.authOnce) return g.authOnce;
    g.authOnce = (async () => {
      let timer;
      try {
        const guard = new Promise(resolve => { timer = setTimeout(() => resolve({ __authTimeout: true }), AUTH_CALL_TIMEOUT_MS); timer.unref?.(); });
        const r = await Promise.race([privateCall('authenticate', { methodId: 'oauth-personal' }), guard]);
        if (timer) clearTimeout(timer);
        if (r && !r.error && !r.__authTimeout) { g.authDone = true; return true; }
        if (r?.__authTimeout) log('自动 authenticate(oauth-personal) 超时（继续透传 session/new）');
        else if (r?.error) log('自动 authenticate(oauth-personal) 返回错误（继续透传）', String(r.error.message || r.error).slice(0, 160));
        return false;
      } catch (error) {
        if (timer) clearTimeout(timer);
        log('自动 authenticate(oauth-personal) 异常（继续透传）', String(error?.message || error).slice(0, 160));
        return false;
      }
    })();
    return g.authOnce;
  }

  // 跟踪仍在运行中的工具调用（排除 IsDaemon: true 守护进程），用来识别 agy 在后台任务仍在跑时提前发出的 end_turn
  function trackTool(sessionId, u) {
    if (!sessionId || !u?.toolCallId) return;
    let map = sessionTools.get(sessionId);
    if (!map) { map = new Map(); sessionTools.set(sessionId, map); }
    const status = String(u.status || (u.sessionUpdate === 'tool_call' ? 'pending' : '')).toLowerCase();
    if (TERMINAL_TOOL_STATUSES.has(status)) {
      map.delete(u.toolCallId);
      return;
    }
    const prev = map.get(u.toolCallId);
    const isDaemon = Boolean(prev?.isDaemon || isDaemonUpdate(u));
    map.set(u.toolCallId, {
      startedAt: prev?.startedAt || Date.now(),
      status: status || prev?.status || 'pending',
      isDaemon,
      name: u.name || u.title || prev?.name || '',
    });
  }

  function pendingBgTools(sessionId) {
    const map = sessionTools.get(sessionId);
    if (!map) return [];
    return [...map.values()].filter(t => !t.isDaemon && t.status === 'in_progress');
  }

  // 兜底检查 agy 的 transcript.jsonl 末尾：若最后一条是 SYSTEM_MESSAGE / GENERIC / 带 tool_calls 的 PLANNER_RESPONSE，
  // 说明后台任务刚结束并已触发新一轮唤醒、模型还在思考，不能把这一轮提前判为结束
  function transcriptStillRunning(sessionId) {
    if (!sessionId) return false;
    const candidates = [
      path.join(store.paths.agyDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'),
      ...(gen?.email ? [path.join(shadowDir(store.paths, gen.email), 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')] : []),
    ];
    for (const file of candidates) {
      let stat;
      try { stat = fs.statSync(file); } catch { continue; }
      if (!stat.size) return false;
      const len = Math.min(stat.size, 64 * 1024);
      const buf = Buffer.alloc(len);
      let fd;
      try {
        fd = fs.openSync(file, 'r');
        fs.readSync(fd, buf, 0, len, stat.size - len);
      } catch {
        return false;
      } finally {
        if (fd !== undefined) try { fs.closeSync(fd); } catch { /* 忽略 */ }
      }
      const lines = buf.toString('utf8').split('\n').filter(l => l.trim());
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const entry = JSON.parse(lines[i]);
          if (ACTIVE_TRANSCRIPT_TYPES.has(entry.type)) return true;
          if (entry.type === 'PLANNER_RESPONSE') return Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0;
          return false;
        } catch { /* 跳过半行 */ }
      }
      return false;
    }
    return false;
  }

  function findInflightForSession(sessionId) {
    for (const [cid, entry] of inflight) if (entry.sessionId === sessionId) return [cid, entry];
    return null;
  }

  function noteActivity() {
    const now = Date.now();
    if (now - lastActivityNotedAt < 15_000) return;
    lastActivityNotedAt = now;
    note({ lastActivityAt: new Date(now).toISOString() });
  }

  // ---------------------------------------------------------------- agy → 客户端

  function onAgentLine(g, line) {
    if (g !== gen) return; // 换号后旧进程的输出不再转发
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method !== undefined) {
      if (msg.id !== undefined) {
        const outId = OUT_ID_BASE + (++nextOut);
        agentReqs.set(outId, { gen: g.n, id: msg.id });
        send({ ...msg, id: outId });
      } else if (msg.method === 'session/update' && replayed(msg.params?.sessionId)) {
        // 换号时 session/load 重放的历史：吞掉，等安静期结束（见 settleReplay）
        lastAgentUpdateAt = Date.now();
      } else if (msg.method === 'session/update' && clientReplaying.has(msg.params?.sessionId)) {
        // 客户端主动 session/load 重放的历史：原样转给客户端，但不污染报错 / 工具 / 活动时间
        lastAgentUpdateAt = Date.now();
        touchClientReplay(msg.params.sessionId);
        send(msg);
      } else {
        // agy 遇到 API 错误不回 JSON-RPC 错误，而是发一条「⚠ …」消息再正常结束本轮
        if (msg.method === 'session/update') lastAgentUpdateAt = Date.now();
        const sid = msg.params?.sessionId;
        const u = msg.params?.update;
        if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') trackTool(sid, u);
        if (u?.sessionUpdate === 'usage_update' || u?.sessionUpdate === 'tool_call') trackProgress(sid, u);
        // 收到新的成功 usage_update 说明后续模型调用已经成功：清掉早先轮中瞬时 429 留下的日志标记
        if (u?.sessionUpdate === 'usage_update' && sid && !sessionError.get(sid)) {
          pollAgentLog({ ignore: true });
          g.quotaSeen = false;
        }
        // 收到后续工具调用或思考说明模型仍在继续执行：此前的 ⚠ 只是回复正文，不是终结本轮的系统报错
        if ((u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'agent_thought_chunk') && sid) {
          flushWarns(sid);
          sessionError.delete(sid);
        }
        if (u?.sessionUpdate && ['tool_call', 'tool_call_update', 'agent_thought_chunk', 'agent_message_chunk', 'usage_update'].includes(u.sessionUpdate)) noteActivity();
        const isWarn = u?.sessionUpdate === 'agent_message_chunk' && isAgyErrorMessage(u.content?.text);
        if (isWarn && isQuotaMessage(u.content?.text)) g.quotaSeen = true;
        if (isWarn) sessionError.set(sid, u.content.text.trim().slice(0, 300));
        // 开启自动继续且非地区限制时，先暂存 ⚠ 错误消息：若本轮随即由换号或重试接管则丢弃，不向客户端泄露误导性报错横幅
        const holdWarn = isWarn && sid && !swapping && (Boolean(findInflightForSession(sid)) || sessions.has(sid)) && store.readConfig().autoResume && !isRegionMessage(u.content?.text);
        if (holdWarn) {
          const arr = pendingWarns.get(sid) || [];
          arr.push(msg);
          pendingWarns.set(sid, arr);
        } else {
          send(msg);
        }
        if (msg.method === 'session/update' && sid && u) onLiveSessionUpdate(sid, u, isWarn);
      }
      return;
    }
    if (typeof msg.id === 'string' && msg.id.startsWith(PRIVATE)) {
      const p = privates.get(msg.id);
      privates.delete(msg.id);
      if (p) {
        if (p.timer) clearTimeout(p.timer);
        p.fn(msg);
      }
      return;
    }
    if (pendingNew.has(msg.id)) {
      const params = pendingNew.get(msg.id);
      pendingNew.delete(msg.id);
      if (msg.result?.sessionId) {
        sessions.set(msg.result.sessionId, { ...params, currentModel: msg.result.models?.currentModelId || '' });
        rotator.touchSessionSticky?.(msg.result.sessionId, gen.email, { key }).catch(() => {});
      }
    }
    if (clientLoads.has(msg.id)) {
      const sid = clientLoads.get(msg.id);
      clientLoads.delete(msg.id);
      finishClientLoadResponse(sid, Boolean(msg.error));
    }
    if (inflight.has(msg.id)) {
      onPromptEnd(msg.id, msg);
      return;
    }
    send(msg);
  }

  function armBgIdle(clientId) {
    const entry = inflight.get(clientId);
    if (!entry?.bgHold) return;
    clearTimeout(entry.bgHold.idleTimer);
    entry.bgHold.idleTimer = setTimeout(() => {
      const e = inflight.get(clientId);
      if (!e?.bgHold || closed) return;
      log('后台任务等待超时，释放本轮', e.sessionId);
      // 清除仍挂着的未标 IsDaemon 的工具，避免后续轮次再次被同一个常驻进程卡住
      sessionTools.delete(e.sessionId);
      releaseBgHold(clientId, e.bgHold.lastEndMsg);
    }, bgIdleTimeoutMs);
    entry.bgHold.idleTimer.unref?.();
  }

  function armBgSettle(clientId) {
    const entry = inflight.get(clientId);
    if (!entry?.bgHold) return;
    clearTimeout(entry.bgHold.settleTimer);
    entry.bgHold.settleTimer = setTimeout(() => {
      const e = inflight.get(clientId);
      if (!e?.bgHold || closed) return;
      const sid = e.sessionId;
      pollAgentLog();
      if (gen?.quotaSeen || sessionError.get(sid)) {
        const lastEndMsg = e.bgHold.lastEndMsg;
        clearBgHold(e);
        onPromptEnd(clientId, lastEndMsg);
        return;
      }
      if (pendingBgTools(sid).length > 0) {
        e.bgHold.phase = 'waiting_bg';
        armBgIdle(clientId);
        return;
      }
      if (transcriptStillRunning(sid)) {
        e.bgHold.phase = 'awaiting_llm';
        armBgIdle(clientId);
        return;
      }
      releaseBgHold(clientId, e.bgHold.lastEndMsg);
    }, bgSettleMs);
    entry.bgHold.settleTimer.unref?.();
  }

  function releaseBgHold(clientId, msg) {
    const entry = inflight.get(clientId);
    if (!entry) return;
    clearBgHold(entry);
    finishTurn(clientId, msg);
  }

  function onLiveSessionUpdate(sid, u, isWarn) {
    const hit = findInflightForSession(sid);
    if (hit) {
      const [clientId, entry] = hit;
      const hold = entry.bgHold;
      if (!hold) return;
      armBgIdle(clientId);
      if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
        clearTimeout(hold.settleTimer);
        hold.settleTimer = null;
        hold.phase = pendingBgTools(sid).length > 0 ? 'running_tools' : 'awaiting_llm';
        return;
      }
      if (u.sessionUpdate === 'agent_thought_chunk') {
        clearTimeout(hold.settleTimer);
        hold.settleTimer = null;
        hold.phase = 'awaiting_llm';
        return;
      }
      if (u.sessionUpdate === 'agent_message_chunk') {
        const text = u.content?.text || '';
        if (isWarn) {
          clearTimeout(hold.settleTimer);
          hold.settleTimer = null;
          clearTimeout(hold.errorTimer);
          hold.errorTimer = setTimeout(() => {
            const e = inflight.get(clientId);
            if (!e?.bgHold || closed) return;
            const lastEndMsg = e.bgHold.lastEndMsg;
            clearBgHold(e);
            onPromptEnd(clientId, lastEndMsg);
          }, bgErrorSettleMs);
          hold.errorTimer.unref?.();
        } else if (text) {
          hold.phase = 'emitted_message';
          armBgSettle(clientId);
        }
        return;
      }
      if (u.sessionUpdate === 'usage_update' && hold.phase === 'emitted_message') {
        armBgSettle(clientId);
      }
      return;
    }
    // 轮外（没有在途 session/prompt，例如 subagent / schedule 唤醒期）出现 ⚠ 错误：防抖后走与轮内相同的换号 / 重试逻辑
    if (isWarn && !swapping && sessions.has(sid)) {
      scheduleOutOfTurnRecover(sid);
    }
  }

  function scheduleOutOfTurnRecover(sid) {
    clearTimeout(outOfTurnTimers.get(sid));
    const timer = setTimeout(() => {
      outOfTurnTimers.delete(sid);
      recoverOutOfTurn(sid).catch(error => log('轮外恢复失败', error.stack || error.message));
    }, bgErrorSettleMs);
    timer.unref?.();
    outOfTurnTimers.set(sid, timer);
  }

  // 明确是网络/5xx 临时错误且无额度信号时，仅在本地缓存已标不可用时才换号，避免断网期间多卡 20 秒去查 Google 额度接口
  function shouldTrySwap(errorText, { quotaHint = false, hasRpcError = false, model = '' } = {}) {
    const nonAuthTransient = !quotaHint && !hasRpcError && isTransientMessage(errorText) && !/UNAUTHENTICATED|\(code 401\)/i.test(errorText);
    if (!nonAuthTransient) return true;
    const st = store.readState();
    const acc = store.getAccount(gen.email);
    const s = acc
      ? accountStatus({ account: acc, meta: st.meta[gen.email], quota: st.quota[gen.email], cfg: sessionConfig(store.readConfig(), { model }), now: Date.now() })
      : { reason: 'missing' };
    return UNUSABLE_REASONS.includes(s.reason);
  }

  async function recoverOutOfTurn(sid) {
    if (closed || swapping || findInflightForSession(sid) || !sessions.has(sid)) return;
    pollAgentLog({ force: true });
    const errorText = sessionError.get(sid) || '';
    sessionError.delete(sid);
    const quotaHint = Boolean(gen?.quotaSeen) || isQuotaMessage(errorText);
    const seen = Boolean(gen?.quotaSeen);
    if (gen) gen.quotaSeen = false;
    if (!errorText && !quotaHint) return;
    const synthId = `${SYNTHETIC}${++nextSynthetic}`;
    const model = sessionModel(sid);
    const now = Date.now();
    inflight.set(synthId, { sessionId: sid, cancelled: false, synthetic: true, bgHold: null, retryTimer: null });
    turns.set(synthId, { turnId: crypto.randomBytes(6).toString('hex'), sessionId: sid, attempt: 1, attemptStartedAt: now, account: gen.email, model, promptChars: 0, steps: [], liveTokens: 0, toolCalls: 0, bgHeld: false });
    note({ busy: true, lastActivityAt: new Date(now).toISOString() });
    recordAttempt(synthId, { result: { stopReason: 'end_turn' } }, seen, errorText);
    if (!isRegionMessage(errorText)) {
      const failedEmail = servingEmail();
      if (typeof rotator.reportOutcome === 'function' && errorText && (!quotaHint || hasResetHint(errorText))) {
        await rotator.reportOutcome(failedEmail, { ok: false, message: errorText, model }).catch(() => {});
      }
      if (await checkAuthOrSwap(errorText, { quotaHint, hasRpcError: false, model })) {
        try {
          if (await tryRecover('out-of-turn', { model, quotaHint, modelHint: isModelNotFoundMessage(errorText) })) {
            if (typeof rotator.reportOutcome === 'function' && errorText && quotaHint && !hasResetHint(errorText)) {
              rotator.reportOutcome(failedEmail, { ok: false, message: errorText, model }).catch(() => {});
            }
            dropWarns(sid);
            return;
          }
        } catch (error) {
          log('轮外换号继续失败', error.stack || error.message);
        }
      }
      if (isTransientMessage(errorText) && retryTransient(synthId, errorText)) {
        dropWarns(sid);
        return;
      }
    }
    flushWarns(sid);
    inflight.delete(synthId);
    turns.delete(synthId);
    if (!inflight.size) note({ busy: false, live: null, lastActivityAt: new Date(now).toISOString() });
  }

  // 明确是网络/5xx 临时错误且无额度信号时，仅在本地缓存已标不可用时才换号；
  // 401 认证错误先快速刷新一次 access_token：刷成功则确认账号未失效、无需查额度直接短等重试；若 invalid_grant 则立即触发换号
  async function checkAuthOrSwap(errorText, { quotaHint = false, hasRpcError = false, model = '' } = {}) {
    const isAuthBlip = !quotaHint && /UNAUTHENTICATED|\(code 401\)/i.test(String(errorText || ''));
    if (isAuthBlip) {
      try {
        await rotator.accessToken(gen.email, { forceRefresh: true });
        return false;
      } catch (error) {
        return error.code === 'invalid_grant' || Boolean(store.readState().meta?.[gen.email]?.invalid);
      }
    }
    return shouldTrySwap(errorText, { quotaHint, hasRpcError, model });
  }

  // 一轮进行中的用量：agy 每次模型调用后发 usage_update，used = 这次调用的 token 数（2026-11-23 实测各次之和等于本轮 totalTokens），
  // 没有缓存读 / 输出的拆分。累计进绑定（最多 15 秒写一次），页面据此显示进行中的轮次；结束时连同每次调用的时间写进请求记录
  function trackProgress(sessionId, u) {
    let turn = null;
    for (const t of turns.values()) if (t.sessionId === sessionId) { turn = t; break; }
    if (!turn) return;
    if (u.sessionUpdate === 'tool_call') turn.toolCalls += 1;
    else if (Number(u.used) > 0) {
      turn.liveTokens += Number(u.used);
      // 收到新的模型调用用量说明当前尝试已推进成功，重置连续重试计数（避免长轮次里零星网络抖动耗尽额度）
      turn.consecutiveRetries = 0;
      turn.steps.push([Math.round((Date.now() - turn.attemptStartedAt) / 1000), Number(u.used)]);
    }
    if (Date.now() - (turn.notedAt || 0) >= 15_000) noteLive(turn);
  }
  function noteLive(turn) {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    turn.notedAt = now;
    lastActivityNotedAt = now;
    note({ lastActivityAt: nowIso, live: { turnId: turn.turnId, attempt: turn.attempt, startedAt: new Date(turn.attemptStartedAt).toISOString(), account: turn.account, model: turn.model || '', tokens: turn.liveTokens, modelCalls: turn.steps.length, toolCalls: turn.toolCalls, updatedAt: nowIso } });
  }

  // 每一次发给 agy 的轮次写一条请求记录（原始一轮与换号后的继续各一条，用 turnId 关联）
  function recordAttempt(clientId, msg, quotaSeen, errorText = '') {
    const turn = turns.get(clientId);
    if (!turn) return;
    const now = Date.now();
    const rawUsage = msg.result?.usage || null;
    let usage = rawUsage && {
      input: Number(rawUsage.inputTokens) || 0,
      cachedRead: Number(rawUsage.cachedReadTokens) || 0,
      output: Number(rawUsage.outputTokens) || 0,
      thought: Number(rawUsage.thoughtTokens) || 0,
      total: Number(rawUsage.totalTokens) || 0,
    };
    // 后台任务保持期间会有额外的 usage_update：按原 token 比例补足总量，避免容量估算低估
    if (usage && turn.bgHeld && turn.liveTokens > usage.total && usage.total > 0) {
      const ratio = turn.liveTokens / usage.total;
      usage = {
        input: Math.round(usage.input * ratio),
        cachedRead: Math.round(usage.cachedRead * ratio),
        output: Math.round(usage.output * ratio),
        thought: Math.round(usage.thought * ratio),
        total: turn.liveTokens,
      };
    } else if (!usage && turn.liveTokens > 0) {
      // 取消 / 中断 / 异常退出时 agy 常不返回最终 usage，但期间每次模型调用的 usage_update 已汇总在 liveTokens 里，保留总量避免统计和容量估算漏算
      usage = { input: 0, cachedRead: 0, output: 0, thought: 0, total: turn.liveTokens, estimated: true };
    }
    const stopReason = msg.result?.stopReason || '';
    let outcome = 'ok';
    let errorCode = '';
    let error = '';
    if (msg.error) {
      outcome = 'error';
      error = String(msg.error.message || '').slice(0, 300);
      errorCode = error.match(/\b([A-Z][A-Z_]{4,})\b/)?.[1] || String(msg.error.code || '');
    } else if (stopReason === 'cancelled') {
      outcome = 'cancelled';
    } else if (errorText) {
      // agy 把上游错误作为一条消息发出再正常结束本轮
      outcome = 'error';
      error = errorText;
      // 只认全大写的错误码（「⚠ RESOURCE_EXHAUSTED (code 429)」）；「⚠ Individual quota reached」这类文案没有码
      errorCode = errorText.match(/⚠\s*([A-Z][A-Z_]{3,})\b/)?.[1] || '';
    } else if (quotaSeen) {
      // 消息里看不出来，但本轮期间 agy 日志有额度报错
      outcome = 'error';
      error = 'agy 日志里有额度报错';
      errorCode = 'RESOURCE_EXHAUSTED';
    }
    const binding = store.readState().agents?.[key] || {};
    try {
      store.appendRequest({
        at: new Date(now).toISOString(),
        startedAt: new Date(turn.attemptStartedAt).toISOString(),
        durationMs: now - turn.attemptStartedAt,
        turnId: turn.turnId,
        attempt: turn.attempt,
        key,
        acpSession: turn.sessionId,
        source: binding.paseo ? 'paseo' : (binding.client || 'acp'),
        account: servingEmail(),
        model: turn.model || '',
        outcome,
        stopReason,
        errorCode,
        error,
        promptChars: turn.attempt === 1 ? turn.promptChars : 0,
        resumeReason: turn.attempt > 1 ? turn.resumeReason || 'swap' : '',
        modelCalls: turn.steps.length,
        toolCalls: turn.toolCalls,
        // [距开始的秒数, 这次调用的 token]：额度估算按实际发生时间分配用量；太长只留最后 1000 次
        steps: turn.steps.slice(-1000),
        usage,
      });
    } catch (e) {
      log('写请求记录失败', e.message);
    }
  }

  function finishTurn(clientId, msg, { recorded = false } = {}) {
    const entry = inflight.get(clientId);
    if (!recorded) recordAttempt(clientId, msg, false, '');
    inflight.delete(clientId);
    turns.delete(clientId);
    if (entry && !entry.synthetic) send({ ...msg, id: clientId });
    if (!inflight.size) {
      const nowIso = new Date().toISOString();
      lastActivityNotedAt = Date.now();
      note({ busy: false, live: null, lastTurnEndAt: nowIso, lastActivityAt: nowIso });
    }
  }

  async function onPromptEnd(clientId, msg) {
    const entry = inflight.get(clientId);
    if (!entry) return;
    pollAgentLog(); // 本轮刚结束时日志可能还没被轮询到
    const turn = turns.get(clientId);
    const errorText = (turn && sessionError.get(turn.sessionId)) || '';
    if (turn) sessionError.delete(turn.sessionId);
    const quotaHint = gen.quotaSeen || isQuotaMessage(msg.error?.message) || isQuotaMessage(errorText);
    // agy 把上游错误写成一条 ⚠ 消息就正常结束本轮，Paseo 不会当作失败；这种轮次也要查一次额度，
    // 没真用尽 accountUnusable 会返回 false，原样把错误交还客户端。
    const suspicious = Boolean(msg.error) || gen.quotaSeen || Boolean(errorText);
    const cancelled = entry.cancelled || msg.result?.stopReason === 'cancelled';

    // agy 在非守护后台任务仍在 in_progress 时会提前返回 end_turn，后续唤醒全走轮外通知；
    // 此时先扣住 end_turn，等后台任务完成且后续唤醒安静后再把本轮交还客户端。
    if (!suspicious && !cancelled && pendingBgTools(entry.sessionId).length > 0) {
      if (turn) turn.bgHeld = true;
      entry.bgHold = { phase: 'waiting_bg', lastEndMsg: msg, settleTimer: null, errorTimer: null, idleTimer: null };
      armBgIdle(clientId);
      return;
    }

    recordAttempt(clientId, msg, gen.quotaSeen, errorText);
    gen.quotaSeen = false;
    const errStr = errorText || msg.error?.message || '';
    if (suspicious && !entry.cancelled) {
      const model = turns.get(clientId)?.model || '';
      const failedEmail = servingEmail();
      // 非 429/额度类错误（如 403 ToS / 验证 / 503 过载 / 网络）先同步记入故障观测（L5 单次不冷却，不会误触发换号；
      // 命中 ToS/验证/爆发冷却时立即生效，让紧随其后的 checkAuthOrSwap / tryRecover 能马上自动切换到池内其他健康账号）；
      // 429/额度类错误先由 tryRecover 经 Google 额度接口核实，确认为真不可用或带有明确重置提示时再冷却，避免误冷却健康账号
      if (typeof rotator.reportOutcome === 'function' && errStr && (!quotaHint || hasResetHint(errStr))) {
        await rotator.reportOutcome(failedEmail, { ok: false, message: errStr, model }).catch(() => {});
      }
      if (!isRegionMessage(errStr)) {
        let swapped = false;
        if (await checkAuthOrSwap(errorText, { quotaHint, hasRpcError: Boolean(msg.error), model })) {
          try {
            swapped = await tryRecover(msg.error ? 'prompt-error' : 'agy-log', { model, quotaHint, modelHint: isModelNotFoundMessage(errStr) });
          } catch (error) {
            log('换号继续失败', error.stack || error.message);
          }
        }
        if (swapped) {
          if (typeof rotator.reportOutcome === 'function' && errStr && quotaHint && !hasResetHint(errStr)) {
            rotator.reportOutcome(failedEmail, { ok: false, message: errStr, model }).catch(() => {});
          }
          dropWarns(entry.sessionId);
          return; // 换号继续，结果稍后以原 id 返回
        }
        if (isTransientMessage(errStr) && retryTransient(clientId, errStr)) {
          dropWarns(entry.sessionId);
          return;
        }
      }
    } else if (!suspicious && !cancelled) {
      if (typeof rotator.reportOutcome === 'function') {
        const model = turns.get(clientId)?.model || '';
        rotator.reportOutcome(servingEmail(), { ok: true, inference: true, model }).catch(() => {});
      }
      if (entry.sessionId) rotator.touchSessionSticky?.(entry.sessionId, gen.email, { key }).catch(() => {});
    }
    flushWarns(entry.sessionId);
    finishTurn(clientId, msg, { recorded: true });
  }

  // 临时性错误：不换号，等 agy 刷新 token / 网络恢复后在同一轮里发继续，客户端只看到继续后的结果。
  // 连续失败按 maxRetriesPerTurn 限流；只要新一轮里收到 usage_update 推进成功就会重置连续计数，
  // 同时保留整轮总上限防止极端死循环。退避上限 60s（4 次即覆盖 ~3 分钟 VPN 恢复窗口）。
  function retryTransient(clientId, errorText) {
    const cfg = store.readConfig();
    const entry = inflight.get(clientId);
    const turn = turns.get(clientId);
    const maxConsecutive = cfg.maxRetriesPerTurn;
    const maxTotal = maxConsecutive > 0 ? Math.max(maxConsecutive * 3, 10) : 0;
    if (!cfg.autoResume || !entry || !turn || maxConsecutive <= 0) return false;
    if ((turn.consecutiveRetries || 0) >= maxConsecutive || (turn.totalRetries || 0) >= maxTotal) return false;
    turn.consecutiveRetries = (turn.consecutiveRetries || 0) + 1;
    turn.totalRetries = (turn.totalRetries || 0) + 1;
    turn.retries = turn.totalRetries;
    const g = gen;
    const baseDelay = retryDelayMs ?? cfg.retryDelaySec * 1000;
    const isAuthBlip = /UNAUTHENTICATED|\(code 401\)/i.test(String(errorText || ''));
    // 401 已由 checkAuthOrSwap 提前确认刷新成功且非 invalid_grant，首次重试只需极短等待即可让新轮次拿到新 token
    const rawDelay = (retryDelayMs === null && isAuthBlip && turn.consecutiveRetries === 1)
      ? Math.min(baseDelay, 1_500)
      : baseDelay * turn.consecutiveRetries;
    const delay = retryDelayMs !== null ? rawDelay : Math.min(rawDelay, 60_000);
    const countLabel = turn.consecutiveRetries === turn.totalRetries
      ? `本轮第 ${turn.totalRetries} 次`
      : `本轮连续第 ${turn.consecutiveRetries} 次，共第 ${turn.totalRetries} 次`;
    store.event('retry', `会话 ${key.slice(0, 8)} 这一轮因临时错误结束（${summarizeError(errorText, 90)}），${Math.round(delay / 1000)} 秒后自动继续（${countLabel}）`, { agentId: key, email: g.email });
    const timer = setTimeout(() => {
      const cur = inflight.get(clientId);
      if (!cur) return;
      cur.retryTimer = null;
      // 等待期间客户端取消了、或者换号 / 退出了：按取消结束这一轮
      if (closed || cur.cancelled || g !== gen || g.exited) {
        finishTurn(clientId, { jsonrpc: '2.0', id: clientId, result: { stopReason: 'cancelled' } }, { recorded: true });
        return;
      }
      const id = `${PRIVATE}${++nextPrivate}`;
      privates.set(id, { fn: m => onPromptEnd(clientId, m), timer: null, genN: gen.n, kind: 'prompt' });
      sessionError.delete(cur.sessionId);
      pollAgentLog({ ignore: true });
      gen.quotaSeen = false;
      Object.assign(turn, { attempt: turn.attempt + 1, attemptStartedAt: Date.now(), steps: [], liveTokens: 0, toolCalls: 0, bgHeld: false, resumeReason: 'retry' });
      noteLive(turn);
      toAgent({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: cur.sessionId, prompt: [{ type: 'text', text: cfg.retryPrompt }] } });
    }, delay);
    timer.unref?.();
    entry.retryTimer = timer;
    return true;
  }

  // 会话当前的模型：客户端设置过的 > session/new 时 agy 给的默认 > 绑定里记的
  function sessionModel(sessionId) {
    const s = sessions.get(sessionId);
    return s?.modelId || s?.currentModel || store.readState().agents?.[key]?.model || '';
  }

  // 给管理页面看的会话信息（客户端名、模型、是否在跑、最近活动），写失败不影响转发
  function note(patch) {
    rotator.updateAgent(key, patch).catch(() => {});
  }

  async function tryRecover(trigger, { model = '', quotaHint = false, modelHint = false } = {}) {
    if (swapping) return swapping; // 已经在换号：它会把所有在途轮次一起接上
    const binding = store.readState().agents?.[key];
    if (!binding) return false;
    const failing = servingEmail();
    if (!(await rotator.accountUnusable(failing, { reason: `proxy:${trigger}`, model, quotaHint, modelHint }))) return false;
    const cfg = store.readConfig();
    if (isStrictSticky(cfg)) {
      await rotator.markWaiting(key, 'strict-sticky');
      await rotator.notice(`sticky-hold:${key}`, 'sticky-hold', `会话 ${key.slice(0, 8)} 处于强粘性锁模式（禁止自动换号），原账号 ${gen.email} 不可用，请手动改绑账号或待其恢复`);
      return false;
    }
    const blocked = resumeBlocked(binding, cfg, Date.now());
    if (blocked) {
      await rotator.notice(`resume-blocked:${key}:${blocked}`, 'resume-blocked', `会话 ${key.slice(0, 8)} 暂不自动继续：${blocked}`);
      return false;
    }
    // 故障隔离（ToS 封禁、凭证失效等）可能已经把绑定改到了健康账号：直接换过去。
    // pickReplacement 会排除当前绑定的账号，不先处理的话会误判为没有可用账号
    const fresh = store.readState().agents?.[key];
    if (fresh?.email && fresh.email !== gen.email && fresh.email !== failing && !(await rotator.accountUnusable(fresh.email, { reason: `proxy:${trigger}`, model }))) {
      return swap(trigger, { resume: true, model, target: fresh.email });
    }
    return swap(trigger, { resume: true, model });
  }

  // 换号：起新 agy → initialize → 逐个 session/load → 恢复模型 / 模式；resume 时给每个在途轮次发「继续」
  // 等 agy 把 load 的重放推完：连续 replayQuietMs 没有新 update 就认为结束，最多等 replayMaxMs
  async function settleReplay(sessionId) {
    const started = Date.now();
    while (Date.now() - started < replayMaxMs) {
      if (Date.now() - lastAgentUpdateAt >= replayQuietMs) return;
      await new Promise(r => setTimeout(r, 50));
    }
    log('重放迟迟没有安静，按超时继续', sessionId);
  }

  async function performSwap(trigger, { resume, target = '', model = '', sameAccount = false, promptKind = 'swap' }) {
    const from = gen.email;
    const to = target || await rotator.pickReplacement(key, { model });
    if (!to) {
      const already = await rotator.markWaiting(key, trigger);
      if (!already) store.event('agent-waiting', `会话 ${key.slice(0, 8)}（${from}）额度用尽且没有可用账号${resume ? '，本轮报错交还客户端' : ''}`, { agentId: key });
      return false;
    }
    const dir = await rotator.rebindAgent(key, to, { resume: Boolean(resume && !sameAccount), applied: true, sessionIds: [...sessions.keys()] });
    if (closed || clientClosed) return false;
    const old = gen;
    for (const entry of inflight.values()) {
      clearBgHold(entry);
      if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
    }
    gen = startAgent(dir, to);
    lastAgentUpdateAt = Date.now();
    stopAgent(old);
    for (const [outId, r] of agentReqs) if (r.gen === old.n) agentReqs.delete(outId);
    try {
      const init = await privateCall('initialize', initParams || { protocolVersion: 1, clientCapabilities: {} });
      if (init.error) throw new Error(`initialize：${init.error.message}`);
      // 新 gen 是全新 agy 进程，先补 oauth 激活再 session/load，否则可能 Authentication required
      await ensureGenAuth(gen);
      for (const [sessionId, s] of sessions) {
        loading.add(sessionId);
        try {
          const r = await privateCall('session/load', { sessionId, cwd: s.cwd, mcpServers: s.mcpServers || [] });
          if (r.error) throw new Error(`session/load ${sessionId}：${r.error.message}`);
        } finally {
          // 先等重放安静再解除吞消息：load 返回后 agy 还会继续推一段历史
          await settleReplay(sessionId);
          loading.delete(sessionId);
        }
        if (s.modelId) await privateCall('session/set_model', { sessionId, modelId: s.modelId });
        if (s.modeId) await privateCall('session/set_mode', { sessionId, modeId: s.modeId });
        for (const [configId, value] of s.configOptions || []) {
          await privateCall('session/set_config_option', { sessionId, configId, value });
        }
      }
    } catch (error) {
      const actionLabel = promptKind === 'respawn' ? '异常退出后重新拉起' : `换号到 ${to} 后恢复`;
      store.event('resume-failed', `会话 ${key.slice(0, 8)} ${actionLabel}失败：${error.message}`, { agentId: key });
      for (const [clientId, entry] of inflight) {
        if (!entry.synthetic) send({ jsonrpc: '2.0', id: clientId, error: { code: -32603, message: `agy-rotate: ${actionLabel}会话失败：${error.message}` } });
      }
      inflight.clear();
      turns.clear();
      note({ busy: false, live: null });
      if (gen.exited) finish(1);
      return true;
    }
    const cfg = store.readConfig();
    let continued = 0;
    if (resume) {
      const promptText = promptKind === 'respawn' ? cfg.retryPrompt : cfg.resumePrompt;
      const reasonTag = promptKind === 'respawn' ? 'respawn' : 'swap';
      for (const [clientId, entry] of [...inflight]) {
        if (entry.cancelled) {
          finishTurn(clientId, { jsonrpc: '2.0', id: clientId, result: { stopReason: 'cancelled' } }, { recorded: true });
          continue;
        }
        const id = `${PRIVATE}${++nextPrivate}`;
        privates.set(id, { fn: msg => onPromptEnd(clientId, msg), timer: null, genN: gen.n, kind: 'prompt' });
        sessionError.delete(entry.sessionId);
        pollAgentLog({ ignore: true });
        gen.quotaSeen = false;
        const turn = turns.get(clientId);
        if (turn) Object.assign(turn, { attempt: turn.attempt + 1, attemptStartedAt: Date.now(), account: to, steps: [], liveTokens: 0, toolCalls: 0, bgHeld: false, consecutiveRetries: 0, resumeReason: reasonTag });
        if (turn) noteLive(turn);
        toAgent({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: entry.sessionId, prompt: [{ type: 'text', text: promptText }] } });
        continued += 1;
      }
    }
    if (promptKind === 'respawn') {
      store.event('respawn', `会话 ${key.slice(0, 8)} 的 agy 进程异常退出（${trigger.replace(/^crash:/, '')}），已自动重新拉起（${to}）并恢复 ${sessions.size} 个会话${continued ? `，${continued} 轮已发送继续` : ''}`, { agentId: key, email: to });
    } else {
      store.event(resume ? 'resume' : 'agent-assign', `会话 ${key.slice(0, 8)} ${from} → ${to}，已重启 agy 并恢复 ${sessions.size} 个会话${resume ? `，${continued} 轮已发送继续` : '（下一轮开始前换号）'}（${trigger}）`, { agentId: key, from, to });
    }
    return true;
  }

  function swap(trigger, opts) {
    if (swapping) return swapping;
    swapping = performSwap(trigger, opts);
    return swapping.finally(() => { swapping = null; });
  }

  // agy 子进程意外退出（但客户端管道仍开着）：短暂退避后自动重新拉起并加载会话，避免 Paseo 陷入 acp session is closed。
  // 立即占用 swapping 槽位，保证等待与恢复期间到来的客户端消息有序排队，不写进已死进程。
  function scheduleCrashRespawn(deadGen, code, signal) {
    if (swapping) return;
    const reason = signal ? `signal ${signal}` : `code ${code ?? 0}`;
    swapping = (async () => {
      if (respawnDelayMs > 0) {
        await new Promise(resolve => {
          respawnWake = resolve;
          respawnTimer = setTimeout(() => { respawnTimer = null; respawnWake = null; resolve(); }, respawnDelayMs);
          respawnTimer.unref?.();
        });
      }
      if (closed || clientClosed || gen !== deadGen) return false;
      const now = Date.now();
      while (crashTimestamps.length && now - crashTimestamps[0] > crashWindowMs) crashTimestamps.shift();
      if (crashTimestamps.length >= maxUnexpectedRespawns) {
        store.event('crash-limit', `会话 ${key.slice(0, 8)} 的 agy 在 ${Math.max(1, Math.round(crashWindowMs / 60_000))} 分钟内连续异常退出 ${crashTimestamps.length} 次（最近：${reason}），停止自动拉起`, { agentId: key, email: deadGen.email });
        finish(code ?? (signal ? 1 : 0));
        return false;
      }
      crashTimestamps.push(now);
      for (const [clientId, entry] of [...inflight]) {
        const hadRetryTimer = Boolean(entry.retryTimer);
        const bgUsage = entry.bgHold?.lastEndMsg?.result?.usage || null;
        clearBgHold(entry);
        if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
        dropWarns(entry.sessionId);
        // 若正处于临时错误退避等待期，上一次失败的 attempt 已经写过记录，不再重复记同一 attempt
        if (!hadRetryTimer) {
          recordAttempt(clientId, { error: { code: -32603, message: `ACP agent exited unexpectedly (${reason})` }, ...(bgUsage ? { result: { usage: bgUsage } } : {}) }, false, '');
        }
      }
      const cfg = store.readConfig();
      const state = store.readState();
      const acc = store.getAccount(deadGen.email);
      const canReuse = isStrictSticky(cfg) || (acc && !acc.disabled && !state.meta?.[deadGen.email]?.invalid && !state.meta?.[deadGen.email]?.suspended);
      const target = canReuse ? deadGen.email : (await rotator.pickReplacement(key)) || deadGen.email;
      const shouldResume = Boolean(cfg.autoResume) && inflight.size > 0;
      const ok = await performSwap(`crash:${reason}`, {
        resume: shouldResume,
        target,
        sameAccount: target === deadGen.email,
        promptKind: 'respawn',
      });
      if (!ok || gen.exited) {
        finish(code ?? (signal ? 1 : 0));
        return false;
      }
      // 自动继续关闭时仍保持复活后的会话可用，但把中断的在途轮次报错交还客户端，避免客户端永久挂起
      if (!shouldResume && inflight.size > 0) {
        for (const [clientId, entry] of [...inflight]) {
          inflight.delete(clientId);
          turns.delete(clientId);
          if (!entry.synthetic) send({ jsonrpc: '2.0', id: clientId, error: { code: -32603, message: `agy-rotate: agy 进程异常退出（${reason}），会话已重新拉起` } });
        }
        note({ busy: false, live: null });
      }
      return true;
    })().catch(error => {
      log('agy 异常退出后自动拉起失败', error.stack || error.message);
      finish(code ?? (signal ? 1 : 0));
      return false;
    }).finally(() => { swapping = null; });
  }

  // 下一轮开始前：绑定的账号已用尽（缓存或此前记为等待）且没有在途轮次 → 先换号
  async function maybeSwapBeforePrompt(model = '') {
    if (inflight.size) return;
    const state = store.readState();
    const binding = state.agents?.[key];
    const account = store.getAccount(gen.email);
    if (!binding || !account) return;
    // 管理页面改绑或切换当前账号已更新 binding.email：本轮开始前换过去
    if (binding.email && binding.email !== gen.email && store.getAccount(binding.email)) {
      await swap('manual-move', { resume: false, target: binding.email });
      return;
    }
    const baseCfg = store.readConfig();
    const effCfg = sessionConfig(baseCfg, { model });
    // fill 模式跟进全局当前账号；选定模型池时，已有会话继续按自己的模型和绑定运行。
    if (baseCfg.assignMode === 'fill' && !baseCfg.modelPoolModel && !binding.pinned && state.active && state.active !== gen.email) {
      const activeAcc = store.getAccount(state.active);
      if (activeAcc && accountStatus({ account: activeAcc, meta: state.meta[state.active], quota: state.quota[state.active], cfg: effCfg, now: Date.now() }).usable) {
        await swap('follow-active', { resume: false, target: state.active });
        return;
      }
    }
    // spread 模式实行强会话粘性：健康绑定绝不因改白名单/权重/并发上限而中途踢走；
    // 当原账号真正不可用时：默认（stickyFailover=true）自动切到均衡池其他健康账号；
    // 若开启了强粘性锁（stickyFailover=false），禁止自动换号，保留原绑定等待手动改绑或原账号恢复。
    const status = accountStatus({ account, meta: state.meta[gen.email], quota: state.quota[gen.email], cfg: effCfg, now: Date.now() });
    if (!UNUSABLE_REASONS.includes(status.reason) && !binding.waiting) return;
    if (!(await rotator.accountUnusable(gen.email, { reason: 'proxy:before-prompt', model }))) {
      if (binding.waiting) await rotator.updateAgent(key, { waiting: null });
      return;
    }
    if (isStrictSticky(baseCfg)) {
      await rotator.notice(`sticky-hold:${key}`, 'sticky-hold', `会话 ${key.slice(0, 8)} 处于强粘性锁模式（禁止自动换号），原账号 ${gen.email} 不可用，请手动改绑账号或待其恢复`);
      return;
    }
    await swap('before-prompt', { resume: false, model });
  }

  // ---------------------------------------------------------------- 客户端 → agy（串行处理）

  async function onClientMessage(msg) {
    while (swapping) await swapping.catch(() => {});
    if (msg.method !== undefined) {
      const p = msg.params || {};
      switch (msg.method) {
        case 'initialize':
          initParams = p;
          if (p.clientInfo?.name) note({ client: `${p.clientInfo.name}${p.clientInfo.version ? ` ${p.clientInfo.version}` : ''}` });
          break;
        case 'session/new':
          // 全新影子目录需先在本连接补一次 oauth-personal 激活，否则 agy 回 Authentication required
          await ensureGenAuth();
          if (msg.id !== undefined) pendingNew.set(msg.id, { cwd: p.cwd, mcpServers: p.mcpServers });
          break;
        case 'session/load':
        case 'session/resume':
          if (p.sessionId) {
            // 跨进程/新客户端续聊会话粘性：若该对话此前已绑定到某个健康账号且当前进程尚无其他活跃对话，
            // 先切回该粘性账号再转发 session/load，避免破坏上游提示词缓存
            try {
              const cfgNow = store.readConfig();
              const bindingNow = store.readState().agents?.[key];
              if (cfgNow.assignMode === 'spread' && cfgNow.stickySessions !== false && !sessions.size && !bindingNow?.pinned) {
                const stickyEmail = rotator.stickyAccountForSession?.(p.sessionId, { model: bindingNow?.model || '', allowUnusable: isStrictSticky(cfgNow) });
                if (stickyEmail && stickyEmail !== gen.email) {
                  await swap('session-sticky', { resume: false, target: stickyEmail });
                  while (swapping) await swapping.catch(() => {});
                }
              }
            } catch (error) {
              log('恢复对话粘性账号失败（沿用当前账号）', error.message);
            }
            // 粘性换号已在 performSwap 内激活新 gen；未换号时在这里补激活，避免 session/load 被认证门挡住
            await ensureGenAuth();
            sessions.set(p.sessionId, { ...sessions.get(p.sessionId), cwd: p.cwd, mcpServers: p.mcpServers });
            rotator.touchSessionSticky?.(p.sessionId, gen.email, { key }).catch(() => {});
            startClientReplay(p.sessionId, msg.id);
          }
          break;
        case 'session/close':
          if (p.sessionId) {
            sessions.delete(p.sessionId);
            sessionTools.delete(p.sessionId);
            sessionError.delete(p.sessionId);
            dropWarns(p.sessionId);
            clearClientReplay(p.sessionId);
            if (outOfTurnTimers.has(p.sessionId)) {
              clearTimeout(outOfTurnTimers.get(p.sessionId));
              outOfTurnTimers.delete(p.sessionId);
            }
            for (const [cid, entry] of [...inflight]) {
              if (entry.sessionId !== p.sessionId) continue;
              clearBgHold(entry);
              if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
              if (entry.synthetic) {
                inflight.delete(cid);
                turns.delete(cid);
              }
            }
            if (!inflight.size) note({ busy: false, live: null });
          }
          break;
        case 'session/set_model':
          if (sessions.has(p.sessionId)) sessions.get(p.sessionId).modelId = p.modelId;
          note({ model: p.modelId });
          break;
        case 'session/set_mode':
          if (sessions.has(p.sessionId)) sessions.get(p.sessionId).modeId = p.modeId;
          break;
        case 'session/set_config_option':
          if (p.sessionId && p.configId !== undefined) {
            const s = sessions.get(p.sessionId);
            if (s) {
              s.configOptions ??= new Map();
              s.configOptions.set(p.configId, p.value);
              if (p.configId === 'model' && typeof p.value === 'string') {
                s.currentModel = p.value;
                note({ model: p.value });
              }
            }
          }
          break;
        case 'session/prompt': {
          // 若客户端刚做过 session/load，先等重放尾巴安静，避免旧历史里的 ⚠ 报错落到新一轮
          const replay = clientReplaying.get(p.sessionId);
          if (replay) await replay.settled;
          // 释放该会话此前扣住的后台等待轮次（或取消待发出的轮外重试），再开启新轮次
          for (const [oldId, oldEntry] of [...inflight]) {
            if (oldEntry.sessionId !== p.sessionId) continue;
            if (oldEntry.bgHold) releaseBgHold(oldId, oldEntry.bgHold.lastEndMsg);
            else if (oldEntry.synthetic && oldEntry.retryTimer) {
              clearTimeout(oldEntry.retryTimer);
              oldEntry.retryTimer = null;
              inflight.delete(oldId);
              turns.delete(oldId);
            }
          }
          if (outOfTurnTimers.has(p.sessionId)) {
            clearTimeout(outOfTurnTimers.get(p.sessionId));
            outOfTurnTimers.delete(p.sessionId);
          }
          try { await maybeSwapBeforePrompt(sessionModel(p.sessionId)); } catch (error) { log('换号检查失败', error.message); }
          while (swapping) await swapping.catch(() => {});
          // 清理本轮开始前残留的错误状态和历史日志偏移，防止上一轮 / 重放误差串到新一轮
          flushWarns(p.sessionId);
          sessionError.delete(p.sessionId);
          if (!inflight.size) {
            pollAgentLog({ ignore: true });
            gen.quotaSeen = false;
          }
          const nowIso = new Date().toISOString();
          lastActivityNotedAt = Date.now();
          if (msg.id !== undefined) {
            inflight.set(msg.id, { sessionId: p.sessionId, cancelled: false, synthetic: false, bgHold: null, retryTimer: null });
            const promptChars = (p.prompt || []).reduce((n, part) => n + (typeof part.text === 'string' ? part.text.length : 0), 0);
            const turn = { turnId: crypto.randomBytes(6).toString('hex'), sessionId: p.sessionId, attempt: 1, attemptStartedAt: Date.now(), account: gen.email, model: sessionModel(p.sessionId), promptChars, steps: [], liveTokens: 0, toolCalls: 0, bgHeld: false };
            turns.set(msg.id, turn);
            note({ busy: true, lastPromptAt: nowIso, lastActivityAt: nowIso });
            noteLive(turn);
          } else note({ busy: true, lastPromptAt: nowIso, lastActivityAt: nowIso });
          break;
        }
        case 'session/cancel':
          toAgent(msg);
          if (outOfTurnTimers.has(p.sessionId)) {
            clearTimeout(outOfTurnTimers.get(p.sessionId));
            outOfTurnTimers.delete(p.sessionId);
          }
          for (const [cid, entry] of [...inflight]) {
            if (entry.sessionId !== p.sessionId) continue;
            entry.cancelled = true;
            if (entry.bgHold) {
              const bgUsage = entry.bgHold.lastEndMsg?.result?.usage || null;
              clearBgHold(entry);
              finishTurn(cid, { jsonrpc: '2.0', id: cid, result: { stopReason: 'cancelled', ...(bgUsage ? { usage: bgUsage } : {}) } });
            } else if (entry.retryTimer) {
              clearTimeout(entry.retryTimer);
              entry.retryTimer = null;
              finishTurn(cid, { jsonrpc: '2.0', id: cid, result: { stopReason: 'cancelled' } }, { recorded: true });
            }
          }
          return;
        default:
      }
      toAgent(msg);
      return;
    }
    // 客户端对 agy 请求（权限确认等）的回应：换回 agy 的编号；旧进程的请求直接丢弃
    const r = agentReqs.get(msg.id);
    if (!r) return;
    agentReqs.delete(msg.id);
    if (r.gen === gen.n) toAgent({ ...msg, id: r.id });
  }

  // 在途轮次期间看 agy 自己的 acp 日志：出现额度报错就标记，本轮结束时复查额度
  function pollAgentLog({ ignore = false, force = false } = {}) {
    if ((!inflight.size && !ignore && !force) || !gen) return;
    try {
      if (!gen.logFile) {
        const dir = path.join(shadowDir(store.paths, gen.email), 'log');
        const name = fs.readdirSync(dir).find(n => n.endsWith(`-${gen.pid}.log`));
        if (!name) return;
        gen.logFile = path.join(dir, name);
      }
      const size = fs.statSync(gen.logFile).size;
      if (size <= gen.logPos) return;
      const length = Math.min(size - gen.logPos, 4 * 1024 * 1024);
      const buf = Buffer.alloc(length);
      const fd = fs.openSync(gen.logFile, 'r');
      try { fs.readSync(fd, buf, 0, length, size - length); } finally { fs.closeSync(fd); }
      gen.logPos = size;
      if (!ignore && buf.toString('utf8').split('\n').some(isQuotaLogLine)) gen.quotaSeen = true;
    } catch { /* 日志还没出现 */ }
  }
  const logTimer = setInterval(pollAgentLog, logPollMs);
  logTimer.unref?.();

  gen = startAgent(appDataDir, email);
  note({ proxyVersion: PROXY_VERSION });
  readline.createInterface({ input }).on('line', line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    clientChain = clientChain.then(() => onClientMessage(msg)).catch(error => log('处理客户端消息失败', error.stack || error.message));
  }).on('close', () => {
    // 客户端断开：立即阻止任何异常拉起，等已收到的消息处理完再结束 agy
    clientClosed = true;
    cancelRespawnWait();
    clientChain.finally(() => {
      stopAgent(gen);
      finish(0);
    });
  });

  return {
    done,
    stop() { clientClosed = true; cancelRespawnWait(); stopAgent(gen); finish(0); },
    get agyPid() { return gen?.pid; },
    get email() { return gen?.email; },
    get swapping() { return swapping; },
  };
}

// `agy-rotate acp [agy acp 参数]`：分配账号后起中间层；会话标识取 AGY_ROTATE_SESSION > PASEO_AGENT_ID > 按进程
// 一轮进行中换号（参考 AsterGate 按请求选号）：一轮可能跑十几分钟、烧掉一个号四分之一的 5h 额度，只在轮与轮之间换号
// 留不住预留线。运行中的账号到线或不可用时，ccpa 从下一个模型请求起改用新账号的 token，并在跨号时同步对齐请求体里的
// project / cloudaicompanionProject 字段，agy 进程不重启；绑定同时改到新账号，下一轮开始前按原流程（manual-move）重启切换
export function createTokenHopper({ rotator, key, initialEmail, log = () => {}, now = () => Date.now(), checkMs = HOP_CHECK_MS }) {
  let running = initialEmail;
  let hop = '';
  let checkedAt = -Infinity;
  let gen = 0;
  let hopping = null;
  const email = () => hop || running;
  const isHopped = (target = email()) => Boolean(target && target !== running);
  async function maybeHopImpl({ force = false, myGen } = {}) {
    if (!force && now() - checkedAt < checkMs) return false;
    checkedAt = now();
    const state = rotator.store.readState();
    const b = state.agents?.[key];
    const cfg = rotator.store.readConfig();
    if (!b || isStrictSticky(cfg)) return false;
    const eff = sessionConfig(cfg, { model: b.model || '' });
    const statusOf = e => {
      const acc = rotator.store.getAccount(e);
      return acc ? accountStatus({ account: acc, meta: state.meta?.[e], quota: state.quota?.[e], cfg: eff, now: now() }) : { usable: false, reason: 'missing' };
    };
    const from = email();
    const st = statusOf(from);
    if (st.usable) return false;
    // 守护进程或别处已经把绑定改到健康账号（fill 模式切当前账号时会这样）：直接跟过去
    let to = b.email !== from && statusOf(b.email).usable ? b.email : '';
    if (!to) to = await rotator.pickReplacement(key, { model: b.model || '' }) || '';
    if (gen !== myGen) return false;
    if (!to || to === from) return false;
    if (to !== b.email) await rotator.rebindAgent(key, to, { pendingFrom: b.runningEmail || running });
    if (gen !== myGen) return false;
    hop = to === running ? '' : to;
    const why = st.projected ? '按消耗速度即将用到预留线' : (st.reason === 'exhausted' ? '额度到线' : `不可用（${st.reason}）`);
    rotator.store.event('agent-hop', `会话 ${key.slice(0, 8)} 运行中的账号 ${from} ${why}，本轮余下的请求改用 ${to}（下一轮开始前切换 agy）`, { agentId: key, from, to });
    log(`本轮中途换号 ${from} → ${to}（${why}）`);
    return true;
  }
  async function maybeHop({ force = false } = {}) {
    const startGen = gen;
    while (hopping) {
      const cur = hopping;
      let res = false;
      try {
        res = await cur.promise;
      } catch {
        res = false;
      }
      if (gen !== startGen) return false;
      // 仅复用来同代检查的结果：已成功换号、非强制检查，或等待的在途任务本身已是强制检查时直接返回
      if (cur.gen === startGen && (res || !force || cur.force)) return res;
    }
    const myGen = gen;
    const entry = { force, gen: myGen, promise: null };
    entry.promise = maybeHopImpl({ force, myGen });
    hopping = entry;
    try {
      return await entry.promise;
    } finally {
      if (hopping === entry) hopping = null;
    }
  }
  // agy 换了账号重启：推进代际，清掉中途换号与节流计时，使在途旧代检查失效
  const reset = next => {
    gen += 1;
    running = next;
    hop = '';
    checkedAt = -Infinity;
  };
  return { email, isHopped, maybeHop, reset };
}

export async function runAcp(args, { rotator, agyBin, env = process.env, input = process.stdin, output = process.stdout } = {}) {
  const log = (...a) => process.stderr.write(`agy-rotate: ${a.join(' ')}\n`);
  const named = env.AGY_ROTATE_SESSION && env.AGY_ROTATE_SESSION !== 'auto' ? env.AGY_ROTATE_SESSION : '';
  const paseoId = env.PASEO_AGENT_ID || '';
  const agentId = named || paseoId;
  let assigned;
  try {
    assigned = await rotator.assignAgent({ agentId, pid: process.pid, cwd: process.cwd(), paseo: Boolean(paseoId) && agentId === paseoId, proxy: true });
  } catch (error) {
    // 用户显式限定模型池时，不能回退到可能不支持该模型的默认凭证。
    if (rotator.store?.readConfig?.().modelPoolModel) {
      log('模型池没有可用账号，请刷新模型池或执行 agy-rotate use all');
      return 1;
    }
    // 分配失败（账号池为空等）：按默认凭证直接起 agy，不挡住客户端
    log(`分配账号失败，按默认凭证启动 agy：${error.message}`);
    const child = spawn(agyBin, ['acp', ...args], { stdio: 'inherit', env: neutralizeGeminiEnv({ ...env }) });
    return new Promise(resolve => child.on('exit', code => resolve(code ?? 1)));
  }
  let ccpa = null;
  const hopper = createTokenHopper({ rotator, key: assigned.key, initialEmail: assigned.email, log });
  const tokenEmail = () => hopper.email();
  if (env.AGY_ROTATE_CCPA_PROXY !== '0' && !hasCloudCodeEndpointArg(args)) {
    try {
      ccpa = await startCloudCodeProxy({
        getToken: opts => rotator.accessToken(opts?.accountKey || tokenEmail(), opts),
        getAccountKey: () => tokenEmail(),
        isHopped: email => hopper.isHopped(email || tokenEmail()),
        getProxyUrl: email => (typeof rotator.effectiveProxyFor === 'function' ? rotator.effectiveProxyFor(email || tokenEmail(), env).value : ''),
        // 仅在一轮中途换号到非当前 agy 进程账号时对齐请求体里的 project，常态零解析开销
        getProject: email => {
          const target = email || tokenEmail();
          if (!hopper.isHopped(target) || typeof rotator.accountProject !== 'function') return '';
          return rotator.accountProject(target);
        },
        beforeInference: () => hopper.maybeHop(),
        // 推理请求被 429：先按实际发请求的账号上报（设冷却），再强制换号；换到了就由 ccpa 透明重发
        onQuotaReject: async outcome => {
          const failed = outcome.accountKey || tokenEmail();
          const b = rotator.store.readState().agents?.[assigned.key];
          await rotator.reportOutcome?.(failed, { ...outcome, model: b?.model || '' }).catch(() => {});
          if (tokenEmail() !== failed) return true;
          return hopper.maybeHop({ force: true });
        },
        onUserAgent: ua => { rotator.learnCliUserAgent?.(ua).catch(() => {}); },
        onUpstreamOutcome: outcome => {
          const email = outcome.accountKey || tokenEmail();
          const b = rotator.store.readState().agents?.[assigned.key];
          rotator.reportOutcome?.(email, { ...outcome, model: b?.model || '' }).catch(() => {});
        },
        upstream: env.AGY_ROTATE_CLOUD_CODE_UPSTREAM || undefined,
        env,
        log,
      });
    } catch (error) {
      log(`启动本地认证保鲜代理失败，回退直连上游：${error.message}`);
    }
  }
  const proxy = createAcpProxy({
    rotator,
    key: assigned.key,
    email: assigned.email,
    appDataDir: assigned.appDataDir,
    agyBin,
    agyArgs: args,
    input,
    output,
    env,
    log,
    cloudCodeEndpoint: ccpa?.url || '',
    onAccountChange: nextEmail => hopper.reset(nextEmail),
    tokenEmail: ccpa ? tokenEmail : null,
    onClose: () => ccpa?.close(),
  });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(sig, () => proxy.stop());
  return proxy.done;
}
