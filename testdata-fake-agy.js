#!/usr/bin/env node
// 测试用的假 agy：说 ACP（换行分隔 JSON-RPC），按 --app-data-dir 里的凭证认账号。
// FAKE_GEMINI_DIR：解析 --app-data-dir 的根；FAKE_EXHAUSTED：额度用尽账号列表（JSON 文件，每次 prompt 现读）；
// FAKE_CONV：共享会话历史（JSON 文件，模拟各账号共用的 conversations 目录）；FAKE_FAIL_STYLE=error|end_turn。
// FAKE_NOT_FOUND：套餐里没有会话模型的账号列表（JSON 文件），这些账号每轮报 404 NOT_FOUND。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
const rel = args[args.indexOf('--app-data-dir') + 1];
const appDir = path.join(process.env.FAKE_GEMINI_DIR, rel);
const email = JSON.parse(fs.readFileSync(path.join(appDir, 'antigravity-oauth-token'), 'utf8')).id_token_email;
const logFile = path.join(appDir, 'log', `acp-server-20261122_000000-${process.pid}.log`);
fs.mkdirSync(path.dirname(logFile), { recursive: true });
fs.appendFileSync(logFile, `I1122 00:00:00.000000 1 serve.go:1] fake agy for ${email}\n`);

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const conv = () => readJson(process.env.FAKE_CONV, {});
const saveConv = c => fs.writeFileSync(process.env.FAKE_CONV, JSON.stringify(c));
const models = {};
const configOpts = {};
const waiting = new Map();
let nextReq = 1;
const out = obj => process.stdout.write(`${JSON.stringify(obj)}\n`);
const update = (sessionId, kind, text) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: kind, content: { type: 'text', text } } } });

function ask(method, params) {
  const id = nextReq++;
  out({ jsonrpc: '2.0', id, method, params });
  return new Promise(resolve => waiting.set(id, resolve));
}

async function handle(msg) {
  const p = msg.params || {};
  const reply = result => out({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize': return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake-agy', account: email } });
    // 模拟 agy 1.5.x（darwin 实测）的 ACP 认证门：全新进程必须先成功 authenticate(oauth-personal)，
    // 否则 session/new、session/load 一律 -32000 Authentication required。每个 fake 进程对应一个 agy 世代。
    case 'authenticate': globalThis.__fakeAuthed = true; return reply({});
    case 'session/new': {
      if (!globalThis.__fakeAuthed) return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
      const sessionId = crypto.randomUUID();
      saveConv({ ...conv(), [sessionId]: [] });
      return reply({ sessionId });
    }
    case 'session/load': {
      if (!globalThis.__fakeAuthed) return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
      const history = conv()[p.sessionId];
      if (!history) return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'session not found' } });
      const first = history.slice(0, Math.ceil(history.length / 2));
      const rest = history.slice(Math.ceil(history.length / 2));
      for (const h of first) update(p.sessionId, h.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', h.text);
      reply({});
      // 真实 agy 在 load 返回之后还会继续推剩余历史（实测有延迟，不在同一个 tick）
      setTimeout(() => {
        for (const h of rest) update(p.sessionId, h.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', h.text);
      }, 120);
      return;
    }
    case 'session/set_model': models[p.sessionId] = p.modelId; return reply({});
    case 'session/set_mode': return reply({});
    case 'session/set_config_option':
      (configOpts[p.sessionId] ??= {})[p.configId] = p.value;
      return reply({ configOptions: [] });
    case 'session/prompt': {
      const text = p.prompt.map(x => x.text).join('');
      // auth_once：第一轮像 token 过期那样报 401 结束（真实 agy 的文案），之后正常
      if (process.env.FAKE_FAIL_STYLE === 'auth_once' && !globalThis.authFailed) {
        globalThis.authFailed = true;
        update(p.sessionId, 'agent_message_chunk', '⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.');
        return reply({ stopReason: 'end_turn' });
      }
      // 2026-11-26 实测文案：套餐降级后模型被禁用，agy 发一条 ⚠ 消息再正常结束本轮
      // 影子封：额度接口一切正常，只有真实生成报 403 TOS_VIOLATION
      if (readJson(process.env.FAKE_TOS, []).includes(email)) {
        update(p.sessionId, 'agent_message_chunk', '⚠ PERMISSION_DENIED (code 403): TOS_VIOLATION');
        return reply({ stopReason: 'end_turn' });
      }
      if (readJson(process.env.FAKE_NOT_FOUND, []).includes(email)) {
        update(p.sessionId, 'agent_message_chunk', '⚠ NOT_FOUND (code 404): Requested entity was not found.');
        return reply({ stopReason: 'end_turn' });
      }
      const exhausted = readJson(process.env.FAKE_EXHAUSTED, []);
      if (exhausted.includes(email)) {
        if (!String(process.env.FAKE_FAIL_STYLE || '').startsWith('individual_msg_only')) {
          fs.appendFileSync(logFile, `E1122 00:00:01.000000 9 http_helpers.go:1] streamGenerateContent: 429 RESOURCE_EXHAUSTED: quota exhausted for ${email}\n`);
        }
        // 真实 agy 的做法：发一条 ⚠ 开头的错误消息，再正常结束本轮
        if (process.env.FAKE_FAIL_STYLE === 'end_turn') {
          update(p.sessionId, 'agent_message_chunk', '⚠ RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model.');
          return reply({ stopReason: 'end_turn' });
        }
        // 2026-11-22 真实 agy 的文案：不含 RESOURCE_EXHAUSTED 字样，也没有 code 429
        // msg_only：只发消息，日志里不留额度字样（只能靠消息文本识别）
        if (process.env.FAKE_FAIL_STYLE === 'individual_msg_only') {
          update(p.sessionId, 'agent_message_chunk', '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h6m16s.');
          return reply({ stopReason: 'end_turn' });
        }
        if (process.env.FAKE_FAIL_STYLE === 'individual') {
          update(p.sessionId, 'agent_message_chunk', '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h6m16s.');
          return reply({ stopReason: 'end_turn' });
        }
        // 重放场景：把上一轮的 ⚠ 错误留在历史里，session/load 时会重放出来
        if (process.env.FAKE_FAIL_STYLE === 'replay_old_error') {
          update(p.sessionId, 'agent_message_chunk', '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h6m16s.');
          const c0 = conv();
          c0[p.sessionId] = [...(c0[p.sessionId] || []),
            { role: 'user', text },
            { role: 'agent', text: '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h6m16s.' }];
          saveConv(c0);
          return reply({ stopReason: 'end_turn' });
        }
        // 只在日志里留痕、消息里看不出来：靠本轮结束时同步读一次日志
        if (process.env.FAKE_FAIL_STYLE === 'log_only') {
          update(p.sessionId, 'agent_message_chunk', 'Something went wrong.');
          return reply({ stopReason: 'end_turn' });
        }
        return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'RESOURCE_EXHAUSTED: You have exhausted your capacity on this model.' } });
      }
      if (text.includes('ASK')) {
        const answer = await ask('session/request_permission', { sessionId: p.sessionId, toolCall: { title: 'run' }, options: [{ optionId: 'allow', kind: 'allow_once' }] });
        update(p.sessionId, 'agent_message_chunk', `permission=${answer.result?.outcome?.optionId}`);
      }
      // 和真实 agy 一样：每次模型调用后发 usage_update（used = 这次调用的 token），中间夹一次工具调用
      const raw = u => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: p.sessionId, update: u } });
      if (text === 'BG_JOB') {
        raw({ sessionUpdate: 'usage_update', used: 200, size: 1048576 });
        raw({ sessionUpdate: 'tool_call', toolCallId: 'bg1', name: 'run_command', title: 'verify', status: 'in_progress', rawInput: { CommandLine: 'node verify.cjs' } });
        update(p.sessionId, 'agent_message_chunk', '正在等待 bg1 完成');
        reply({ stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 80, cachedWriteTokens: 0, outputTokens: 15, thoughtTokens: 5, totalTokens: 200 } });
        setTimeout(() => raw({ sessionUpdate: 'tool_call_update', toolCallId: 'bg1', status: 'completed' }), 50);
        setTimeout(() => {
          update(p.sessionId, 'agent_thought_chunk', 'checking bg1 output');
          raw({ sessionUpdate: 'usage_update', used: 300, size: 1048576 });
          update(p.sessionId, 'agent_message_chunk', `[${email}] bg-done`);
        }, 110);
        return;
      }
      if (text === 'BG_DAEMON') {
        raw({ sessionUpdate: 'usage_update', used: 100, size: 1048576 });
        raw({ sessionUpdate: 'tool_call', toolCallId: 'dm1', name: 'run_command', title: 'serve', status: 'in_progress', rawInput: { CommandLine: 'node serve.cjs', IsDaemon: true } });
        update(p.sessionId, 'agent_message_chunk', `[${email}] daemon-started`);
        return reply({ stopReason: 'end_turn', usage: { inputTokens: 50, cachedReadTokens: 40, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0, totalTokens: 100 } });
      }
      if (text === 'BG_QUOTA_ERROR') {
        raw({ sessionUpdate: 'usage_update', used: 150, size: 1048576 });
        raw({ sessionUpdate: 'tool_call', toolCallId: 'bgq', name: 'run_command', title: 'build', status: 'in_progress', rawInput: { CommandLine: 'make build' } });
        update(p.sessionId, 'agent_message_chunk', '正在等待 build 完成');
        reply({ stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 40, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0, totalTokens: 150 } });
        setTimeout(() => {
          raw({ sessionUpdate: 'tool_call_update', toolCallId: 'bgq', status: 'completed' });
          fs.appendFileSync(logFile, `E1122 00:00:01.000000 9 http_helpers.go:1] streamGenerateContent: 429 RESOURCE_EXHAUSTED: quota exhausted for ${email}\n`);
          update(p.sessionId, 'agent_message_chunk', '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h6m16s.');
        }, 50);
        return;
      }
      if (text === 'BG_TRANSIENT_ERROR') {
        raw({ sessionUpdate: 'usage_update', used: 150, size: 1048576 });
        raw({ sessionUpdate: 'tool_call', toolCallId: 'bgt', name: 'run_command', title: 'test', status: 'in_progress', rawInput: { CommandLine: 'npm test' } });
        update(p.sessionId, 'agent_message_chunk', '正在等待 test 完成');
        reply({ stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 40, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0, totalTokens: 150 } });
        setTimeout(() => {
          raw({ sessionUpdate: 'tool_call_update', toolCallId: 'bgt', status: 'completed' });
          update(p.sessionId, 'agent_message_chunk', '⚠ INTERNAL (code 500): Internal error encountered.');
        }, 50);
        return;
      }
      if (text === 'BG_HANG') {
        raw({ sessionUpdate: 'tool_call', toolCallId: 'bgh', name: 'run_command', title: 'hang', status: 'in_progress', rawInput: { CommandLine: 'sleep 999' } });
        update(p.sessionId, 'agent_message_chunk', 'waiting forever');
        return reply({ stopReason: 'end_turn', usage: { inputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0, totalTokens: 60 } });
      }
      if (text === 'BG_TRANSCRIPT_RACE') {
        const tfile = path.join(process.env.FAKE_AGY_DIR, 'brain', p.sessionId, '.system_generated', 'logs', 'transcript.jsonl');
        fs.mkdirSync(path.dirname(tfile), { recursive: true });
        raw({ sessionUpdate: 'tool_call', toolCallId: 'bgr', name: 'run_command', title: 'race', status: 'in_progress', rawInput: { CommandLine: 'race.sh' } });
        update(p.sessionId, 'agent_message_chunk', 'waiting race');
        reply({ stopReason: 'end_turn', usage: { inputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0, totalTokens: 60 } });
        setTimeout(() => {
          raw({ sessionUpdate: 'tool_call_update', toolCallId: 'bgr', status: 'completed' });
          fs.appendFileSync(tfile, `${JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'bg finished' })}\n`);
          update(p.sessionId, 'agent_message_chunk', 'interim');
        }, 40);
        setTimeout(() => {
          fs.appendFileSync(tfile, `${JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [] })}\n`);
          update(p.sessionId, 'agent_message_chunk', `[${email}] after-race`);
        }, 260);
        return;
      }
      if (text === 'OOT_QUOTA_ERROR' || text === 'OOT_TRANSIENT_ERROR' || text === 'OOT_REGION_ERROR') {
        update(p.sessionId, 'agent_message_chunk', `[${email}] scheduled`);
        reply({ stopReason: 'end_turn', usage: { inputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0, totalTokens: 60 } });
        setTimeout(() => {
          update(p.sessionId, 'agent_thought_chunk', 'waking up out-of-turn');
          if (text === 'OOT_QUOTA_ERROR') {
            fs.appendFileSync(logFile, `E1122 00:00:01.000000 9 http_helpers.go:1] streamGenerateContent: 429 RESOURCE_EXHAUSTED: quota exhausted for ${email}\n`);
            update(p.sessionId, 'agent_message_chunk', '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h6m16s.');
          } else if (text === 'OOT_REGION_ERROR') {
            update(p.sessionId, 'agent_message_chunk', '⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.');
          } else {
            update(p.sessionId, 'agent_message_chunk', '⚠ There was a network issue connecting to the server, please try again.');
          }
        }, 80);
        return;
      }
      if (text === 'PROSE_QUOTA') {
        raw({ sessionUpdate: 'usage_update', used: 200, size: 1048576 });
        update(p.sessionId, 'agent_message_chunk', '复盘结论：19:54:18 遇到了 ⚠ Individual quota reached 和 RESOURCE_EXHAUSTED (code 429)。');
        update(p.sessionId, 'agent_message_chunk', '⚠ 注意：重启前请确认没有未保存的任务。');
        return reply({ stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 80, cachedWriteTokens: 0, outputTokens: 20, thoughtTokens: 0, totalTokens: 200 } });
      }
      if (text === 'TRANSIENT_LOG_RECOVERED') {
        fs.appendFileSync(logFile, `W1122 00:00:01.000000 9 http_helpers.go:1] streamGenerateContent: 429 RESOURCE_EXHAUSTED: transient rate limit\n`);
        raw({ sessionUpdate: 'usage_update', used: 250, size: 1048576 });
        update(p.sessionId, 'agent_message_chunk', `[${email}] recovered-internally`);
        return reply({ stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 130, cachedWriteTokens: 0, outputTokens: 20, thoughtTokens: 0, totalTokens: 250 } });
      }
      // 模拟长轮次中多次穿插的临时错误：每次重试前都先产出一次 usage_update（推进成功），再报错，第 4 次成功
      if (process.env.FAKE_FAIL_STYLE === 'spaced_transient') {
        globalThis.spacedCount = (globalThis.spacedCount || 0) + 1;
        if (globalThis.spacedCount <= 3) {
          raw({ sessionUpdate: 'usage_update', used: 100, size: 1048576 });
          update(p.sessionId, 'agent_message_chunk', '⚠ agent executor error: Post "https://daily-cloudcode-pa.googleapis.com": Bad Gateway');
          return reply({ stopReason: 'end_turn' });
        }
      }
      // 模拟运行中 agy 进程意外退出（如收到 SIGTERM / OOM）：用文件标记只崩一次，拉起后正常完成
      if (text === 'CRASH_ONCE') {
        const marker = `${process.env.FAKE_CONV}.crashed`;
        if (!fs.existsSync(marker)) {
          fs.writeFileSync(marker, '1');
          setTimeout(() => process.exit(0), 20);
          return;
        }
      }
      if (process.env.FAKE_FAIL_STYLE === 'crash_always' || text === 'CRASH_ALWAYS') {
        setTimeout(() => process.exit(1), 20);
        return;
      }
      if (text === 'CRASH_IDLE') {
        const marker = `${process.env.FAKE_CONV}.idle-crashed`;
        update(p.sessionId, 'agent_message_chunk', `[${email}] before-idle-crash`);
        const c0 = conv();
        c0[p.sessionId] = [...(c0[p.sessionId] || []), { role: 'user', text }, { role: 'agent', text: `[${email}] before-idle-crash` }];
        saveConv(c0);
        reply({ stopReason: 'end_turn', usage: { inputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0, totalTokens: 60 } });
        if (!fs.existsSync(marker)) {
          fs.writeFileSync(marker, '1');
          setTimeout(() => process.exit(0), 40);
        }
        return;
      }
      raw({ sessionUpdate: 'usage_update', used: 200, size: 1048576 });
      raw({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read', status: 'pending' });
      raw({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' });
      raw({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
      raw({ sessionUpdate: 'usage_update', used: 225, size: 1048576 });
      const optsStr = Object.entries(configOpts[p.sessionId] || {}).map(([k, v]) => `${k}=${v}`).join(',');
      const answerText = `[${email}] model=${models[p.sessionId] || '-'}${optsStr ? ` opts=${optsStr}` : ''} reply: ${text}`;
      update(p.sessionId, 'agent_message_chunk', answerText);
      const c = conv();
      c[p.sessionId] = [...(c[p.sessionId] || []), { role: 'user', text }, { role: 'agent', text: answerText }];
      saveConv(c);
      return reply({ stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 300, cachedWriteTokens: 0, outputTokens: 20, thoughtTokens: 5, totalTokens: 425 } });
    }
    default: return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unknown ${msg.method}` } });
  }
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
    return;
  }
  if (msg.id === undefined) return; // 通知（cancel 等）
  handle(msg);
}).on('close', () => process.exit(0));
