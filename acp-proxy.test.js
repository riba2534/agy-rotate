import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { PROXY_VERSION, createAcpProxy, isAgyErrorMessage } from './acp-proxy.js';
import { Rotator } from './service.js';
import { Store } from './store.js';
import { fakeGoogle, tempPaths, tokenFileFor } from './testdata.js';
import { setModelPool } from './model-pool.js';

process.env.AGY_ROTATE_CLIENT_SECRET = 'test-secret';
const FAKE_AGY = path.join(path.dirname(new URL(import.meta.url).pathname), 'testdata-fake-agy.js');

// 账号池 + 假 agy + 中间层；返回一个能发请求、等消息的「客户端」
async function harness(t, { accounts = ['a@x', 'b@x'], quotas = {}, tiers = {}, notFound = [], tos = [], exhausted = [], failStyle = 'error', config = {}, retryDelayMs = 50, bgSettleMs = 100, bgErrorSettleMs = 40, bgIdleTimeoutMs = 5000, respawnDelayMs = 40, maxUnexpectedRespawns = 3, tokenEmail = null } = {}) {
  const paths = tempPaths();
  const store = new Store(paths);
  fs.mkdirSync(path.join(paths.agyDir, 'conversations'));
  const google = fakeGoogle({ quotas, tiers });
  const rotator = new Rotator({ store, fetchImpl: google.fetchImpl });
  for (const e of accounts) {
    fs.writeFileSync(paths.tokenFile, JSON.stringify(tokenFileFor(e)));
    await rotator.syncTokenFile();
  }
  await rotator.activate(accounts[0]);
  await store.writeConfig({ resumeMinGapSec: 0, ...config });
  const exhaustedFile = path.join(paths.root, 'exhausted.json');
  const setExhausted = list => fs.writeFileSync(exhaustedFile, JSON.stringify(list));
  setExhausted(exhausted);
  const notFoundFile = path.join(paths.root, 'not-found.json');
  fs.writeFileSync(notFoundFile, JSON.stringify(notFound));
  const tosFile = path.join(paths.root, 'tos.json');
  fs.writeFileSync(tosFile, JSON.stringify(tos));
  // 中间层 spawn(agyBin, ['acp', ...])：用包装脚本转给 node 跑假 agy
  const agyBin = path.join(paths.root, 'fake-agy.sh');
  fs.writeFileSync(agyBin, `#!/usr/bin/env bash\nexec "${process.execPath}" "${FAKE_AGY}" "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, FAKE_GEMINI_DIR: paths.geminiDir, FAKE_AGY_DIR: paths.agyDir, FAKE_EXHAUSTED: exhaustedFile, FAKE_NOT_FOUND: notFoundFile, FAKE_TOS: tosFile, FAKE_CONV: path.join(paths.root, 'conv.json'), FAKE_FAIL_STYLE: failStyle };
  const assigned = await rotator.assignAgent({ agentId: 'sess-1', pid: process.pid, paseo: false, proxy: true });
  const input = new PassThrough();
  const output = new PassThrough();
  const proxy = createAcpProxy({ rotator, key: assigned.key, email: assigned.email, appDataDir: assigned.appDataDir, agyBin, input, output, env, logPollMs: 60_000, killGraceMs: 500, retryDelayMs, bgSettleMs, bgErrorSettleMs, bgIdleTimeoutMs, respawnDelayMs, maxUnexpectedRespawns, tokenEmail, log: () => {} });
  t.after(() => proxy.stop());
  const received = [];
  const waiters = [];
  readline.createInterface({ input: output }).on('line', line => {
    const msg = JSON.parse(line);
    received.push(msg);
    for (const w of [...waiters]) {
      if (w.match(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  });
  const waitFor = (match, ms = 15_000) => {
    const hit = received.find(match);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待消息超时')), ms);
      waiters.push({ match, resolve: m => { clearTimeout(timer); resolve(m); } });
    });
  };
  let id = 0;
  const request = (method, params) => {
    const rid = ++id;
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: rid, method, params })}\n`);
    return waitFor(m => m.id === rid && m.method === undefined, 30_000);
  };
  const reply = (rid, result) => input.write(`${JSON.stringify({ jsonrpc: '2.0', id: rid, result })}\n`);
  const notify = (method, params) => input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  const texts = sessionId => received.filter(m => m.method === 'session/update' && m.params.sessionId === sessionId && m.params.update.content).map(m => m.params.update.content.text);
  const prompt = (sessionId, text) => request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  const open = async () => {
    await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true } } });
    const { result } = await request('session/new', { cwd: paths.root, mcpServers: [] });
    await request('session/set_model', { sessionId: result.sessionId, modelId: 'gemini-x' });
    return result.sessionId;
  };
  return { paths, store, rotator, proxy, input, request, reply, notify, waitFor, received, setExhausted, texts, prompt, open };
}

test('正常转发；agy 发给客户端的请求重新编号，回应换回原编号', async t => {
  const h = await harness(t);
  const sid = await h.open();
  // 版本是异步写进绑定的（和其他会话信息一样不阻塞转发）
  for (let i = 0; i < 100 && h.store.readState().agents['sess-1'].proxyVersion === undefined; i += 1) await new Promise(r => setTimeout(r, 20));
  assert.equal(h.store.readState().agents['sess-1'].proxyVersion, PROXY_VERSION, '绑定里记下中间层版本');
  const pending = h.prompt(sid, 'ASK hello');
  const ask = await h.waitFor(m => m.method === 'session/request_permission');
  assert.ok(ask.id >= 1_000_000_000, '转发给客户端的请求换成中间层的编号');
  h.reply(ask.id, { outcome: { outcome: 'selected', optionId: 'allow' } });
  const res = await pending;
  assert.equal(res.result.stopReason, 'end_turn');
  assert.deepEqual(h.texts(sid), ['permission=allow', '[a@x] model=gemini-x reply: ASK hello']);
});

test('一轮因额度报错：同一轮里换号、加载原会话、恢复模型、发继续，客户端只收到继续后的结果', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.8 } } });
  const sid = await h.open();
  assert.equal((await h.prompt(sid, 'first')).result.stopReason, 'end_turn');
  const firstAgy = h.proxy.agyPid;
  h.setExhausted(['a@x']);
  const res = await h.prompt(sid, 'second');
  assert.equal(res.error, undefined, '额度报错没有交给客户端');
  assert.equal(res.result.stopReason, 'end_turn');
  const cfg = h.store.readConfig();
  assert.deepEqual(h.texts(sid), [
    '[a@x] model=gemini-x reply: first',
    `[b@x] model=gemini-x reply: ${cfg.resumePrompt}`,
  ], 'session/load 重放的历史被吞掉；新账号恢复了模型');
  assert.equal(h.proxy.email, 'b@x');
  assert.notEqual(h.proxy.agyPid, firstAgy);
  assert.throws(() => process.kill(firstAgy, 0), '旧 agy 已结束');
  const binding = h.store.readState().agents['sess-1'];
  assert.equal(binding.email, 'b@x');
  assert.equal(binding.resumes.length, 1);
  assert.equal(binding.agyPid, h.proxy.agyPid);
  // 之后正常对话走新账号
  assert.equal((await h.prompt(sid, 'third')).result.stopReason, 'end_turn');
  assert.equal(h.texts(sid).at(-1), '[b@x] model=gemini-x reply: third');
  // 请求记录：每次发给 agy 一条；额度失败那轮与换号后的继续共用 turnId
  const reqs = h.store.readRequests();
  assert.deepEqual(reqs.map(r => [r.account, r.attempt, r.outcome, r.model]), [
    ['a@x', 1, 'ok', 'gemini-x'],
    ['a@x', 1, 'error', 'gemini-x'],
    ['b@x', 2, 'ok', 'gemini-x'],
    ['b@x', 1, 'ok', 'gemini-x'],
  ]);
  assert.equal(reqs[1].turnId, reqs[2].turnId);
  assert.notEqual(reqs[0].turnId, reqs[1].turnId);
  assert.equal(reqs[1].errorCode, 'RESOURCE_EXHAUSTED');
  assert.deepEqual(reqs[0].usage, { input: 100, cachedRead: 300, output: 20, thought: 5, total: 425 });
  assert.equal(reqs[0].promptChars, 'first'.length);
  // 进行中的用量：每次模型调用的 token 与时间，结束后绑定里的 live 清掉
  assert.deepEqual(reqs[0].steps.map(x => x[1]), [200, 225]);
  assert.equal(reqs[0].modelCalls, 2);
  assert.equal(reqs[0].toolCalls, 1);
  // 绑定写在回应之后，异步落盘：稍等再读
  for (let i = 0; i < 50 && h.store.readState().agents['sess-1'].live; i += 1) await new Promise(r => setTimeout(r, 20));
  assert.equal(h.store.readState().agents['sess-1'].live ?? null, null);
  assert.equal(reqs[2].promptChars, 0, '继续那次不计提示词长度');
  assert.ok(reqs.every(r => r.key === 'sess-1' && r.acpSession === sid && r.durationMs >= 0));
  assert.ok(!JSON.stringify(reqs).includes('second'), '不记录提示词内容');
});

test('报错但额度没用尽：原样交给客户端，不换号', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  h.setExhausted(['a@x']); // 假 agy 报额度错，但额度接口说还有
  const res = await h.prompt(sid, 'x');
  assert.match(res.error.message, /RESOURCE_EXHAUSTED/);
  assert.equal(h.proxy.email, 'a@x');
});

test('没有可用账号：报错交给客户端，会话记为等待', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0 } } });
  const sid = await h.open();
  h.setExhausted(['a@x', 'b@x']);
  const res = await h.prompt(sid, 'x');
  assert.match(res.error.message, /RESOURCE_EXHAUSTED/);
  assert.ok(h.store.readState().agents['sess-1'].waiting);
});

for (const style of ['end_turn', 'log_only']) {
  test(`agy 不回 JSON-RPC 错误、发错误消息后正常结束本轮（${style}）：也会换号继续`, async t => {
    const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.8 } }, failStyle: style, config: {} });
    const sid = await h.open();
    h.setExhausted(['a@x']);
    const res = await h.prompt(sid, 'go');
    assert.equal(res.result.stopReason, 'end_turn');
    assert.equal(h.proxy.email, 'b@x');
    assert.match(h.texts(sid).at(-1), /^\[b@x\]/);
    const reqs = h.store.readRequests();
    assert.deepEqual(reqs.map(r => [r.account, r.attempt, r.outcome]), [['a@x', 1, 'error'], ['b@x', 2, 'ok']]);
    if (style === 'end_turn') assert.equal(reqs[0].errorCode, 'RESOURCE_EXHAUSTED', '⚠ 消息里的错误码');
  });
}

test('下一轮开始前发现绑定账号已用尽：先换号再转发，不发继续', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.8 } } });
  const sid = await h.open();
  await h.rotator.checkAccount('a@x'); // 缓存里 a 已用尽（例如守护进程巡检得知）
  const res = await h.prompt(sid, 'hello');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.deepEqual(h.texts(sid), ['[b@x] model=gemini-x reply: hello']);
  assert.equal(h.store.readState().agents['sess-1'].resumes?.length || 0, 0);
});

test('自动继续关闭时不换号', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.8 } }, config: { autoResume: false } });
  const sid = await h.open();
  h.setExhausted(['a@x']);
  const res = await h.prompt(sid, 'x');
  assert.match(res.error.message, /RESOURCE_EXHAUSTED/);
  assert.equal(h.proxy.email, 'a@x');
});

test('会话信息写进绑定；管理页面改绑后，下一轮开始前换到指定账号（不发继续）', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 }, 'b@x': { gemini5h: 0.9 } } });
  await h.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'zed', version: '0.200' } });
  const { result } = await h.request('session/new', { cwd: h.paths.root, mcpServers: [] });
  const sid = result.sessionId;
  await h.request('session/set_model', { sessionId: sid, modelId: 'gemini-x' });
  await h.prompt(sid, 'one');
  await new Promise(r => setTimeout(r, 100));
  let b = h.store.readState().agents['sess-1'];
  assert.equal(b.client, 'zed 0.200');
  assert.equal(b.model, 'gemini-x');
  assert.equal(b.busy, false);
  assert.ok(b.lastPromptAt && b.lastTurnEndAt);

  assert.deepEqual(await h.rotator.moveAgent('sess-1', 'b@x'), { action: 'next-turn', from: 'a@x', to: 'b@x' });
  await assert.rejects(h.rotator.forgetAgent('sess-1'), /还在运行/);
  const res = await h.prompt(sid, 'two');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'b@x');
  assert.equal(h.texts(sid).at(-1), '[b@x] model=gemini-x reply: two', '直接是用户这一轮，没有发继续');
  b = h.store.readState().agents['sess-1'];
  assert.equal(b.resumes?.length || 0, 0);
  assert.ok(h.store.readEvents(10).some(e => e.type === 'agent-move'));
});

test('moveAgent 拒绝不可用账号；forgetAgent 只清已退出的会话', async t => {
  const h = await harness(t, { accounts: ['a@x', 'b@x', 'c@x'] });
  await h.store.updateState(s => { s.meta['c@x'] = { verification: { at: 'x', url: '' } }; s.agents.gone = { email: 'a@x', pid: 999999, startedAt: new Date().toISOString() }; });
  await assert.rejects(h.rotator.moveAgent('sess-1', 'c@x'), /不可用/);
  await assert.rejects(h.rotator.moveAgent('sess-1', 'nobody@x'), /没有/);
  assert.equal(await h.rotator.forgetAgent('gone'), true);
  assert.equal(h.store.readState().agents.gone, undefined);
});

test('额度汇总滞后：agy 已报额度错误、汇总还剩 6%（高于 3% 阈值）也换号继续；剩 50% 时不换', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.06 }, 'b@x': { gemini5h: 0.8 } }, failStyle: 'end_turn' });
  const sid = await h.open();
  h.setExhausted(['a@x']);
  const res = await h.prompt(sid, 'go');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'b@x');
  assert.match(h.texts(sid).at(-1), /^\[b@x\]/);

  const h2 = await harness(t, { quotas: { 'a@x': { gemini5h: 0.5 }, 'b@x': { gemini5h: 0.8 } }, failStyle: 'end_turn' });
  const sid2 = await h2.open();
  h2.setExhausted(['a@x']); // 限流类的 429：额度还多，不换号
  await h2.prompt(sid2, 'go');
  assert.equal(h2.proxy.email, 'a@x');
});

// 额度汇总滞后：接口还显示 6%（高于默认 3% 阈值），agy 已经报「Individual quota reached」。
// 只有把消息文本认成额度错误、并把阈值放宽到 10%，才会换号。
test('真实额度文案「Individual quota reached」：汇总滞后在 6% 也当作已用尽并换号继续', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.06 }, 'b@x': { gemini5h: 0.8 } }, failStyle: 'individual_msg_only' });
  const sid = await h.open();
  h.setExhausted(['a@x']);
  const res = await h.prompt(sid, 'go');
  assert.equal(res.error, undefined, '额度错误没有交给客户端');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'b@x');
  const reqs = h.store.readRequests();
  assert.deepEqual(reqs.map(r => [r.account, r.attempt, r.outcome]), [['a@x', 1, 'error'], ['b@x', 2, 'ok']]);
  assert.match(reqs[0].error, /Individual quota reached/);
});

test('历史里的旧额度报错：换号加载会话时不重复显示，也不被当成这一轮的错误', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.8 } }, failStyle: 'replay_old_error' });
  const sid = await h.open();
  h.setExhausted(['a@x']);
  // 第一轮：a@x 报「Individual quota reached」，换到 b@x 加载会话后继续。
  // 历史里存着那条旧报错，session/load 会重放它——重放内容不能透给客户端。
  await h.prompt(sid, 'first');
  assert.equal(h.proxy.email, 'b@x');
  const seen = h.texts(sid);
  assert.equal(seen.filter(t => /Individual quota reached/.test(t)).length, 0, '换号恢复成功时吞掉中间临时报错，且重放的旧报错也不透给客户端');
  assert.equal(seen.filter(t => t === '[b@x] model=gemini-x reply: first').length, 0, '重放的历史消息不能透给客户端');
  await new Promise(r => setTimeout(r, 400)); // 等重放尾巴全部过去
  assert.equal(h.texts(sid).filter(t => /reply: first/.test(t)).length, 0, '延迟到达的重放尾巴也要吞掉');

  // 第二轮走 b@x 正常成功，上一轮重放的旧报错不能算到这一轮
  const res = await h.prompt(sid, 'second');
  assert.equal(res.result.stopReason, 'end_turn');
  const reqs = h.store.readRequests();
  assert.equal(reqs.at(-1).outcome, 'ok');
  assert.equal(reqs.at(-1).account, 'b@x');
  assert.equal(h.texts(sid).at(-1), '[b@x] model=gemini-x reply: second', '第二轮正常显示新回复');
});

test('上一轮的 ⚠ 报错不会算到下一轮头上', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.8 } }, failStyle: 'log_only' });
  const sid = await h.open();
  // 第一轮：agy 只发一条普通消息、日志里有额度报错 → 换到 b 继续，本轮成功
  h.setExhausted(['a@x']);
  await h.prompt(sid, 'first');
  assert.equal(h.proxy.email, 'b@x');
  // 第二轮正常成功，不能继承第一轮遗留的任何报错
  h.setExhausted([]); // b@x 没被标用尽，本轮正常
  await h.prompt(sid, 'second');
  const reqs = h.store.readRequests();
  assert.equal(reqs.at(-1).outcome, 'ok');
  assert.equal(reqs.at(-1).error, '');
});


test('临时错误（401 token 过期）：不换号，同一轮里稍后自动继续；客户端只收到继续后的结果（不泄露 401 报错横幅）', async t => {
  const h = await harness(t, { failStyle: 'auth_once', quotas: { 'a@x': { gemini5h: 0.9 }, 'b@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  const res = await h.prompt(sid, 'first');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.match(h.texts(sid).at(-1), /^\[a@x\] .*reply: 上一轮因为临时错误/);
  assert.equal(h.texts(sid).some(x => /UNAUTHENTICATED|code 401/.test(x)), false, '自动重试成功时不向客户端泄露临时 401 报错横幅');
  const reqs = h.store.readRequests();
  assert.deepEqual(reqs.map(r => [r.account, r.attempt, r.outcome, r.errorCode, r.resumeReason]), [
    ['a@x', 1, 'error', 'UNAUTHENTICATED', ''],
    ['a@x', 2, 'ok', '', 'retry'],
  ]);
  assert.equal(h.store.readState().agents['sess-1'].email, 'a@x', '没有换号');
  assert.ok(h.store.readEvents().some(e => e.type === 'retry'));
});

test('临时错误：关闭自动继续时原样交给客户端', async t => {
  const h = await harness(t, { failStyle: 'auth_once', config: { autoResume: false }, quotas: { 'a@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  await h.prompt(sid, 'first');
  assert.match(h.texts(sid).at(-1), /UNAUTHENTICATED/);
  assert.equal(h.store.readRequests().length, 1);
});

test('后台任务仍在运行而 agy 提前 end_turn：中间层扣住本轮直到后台完成且最终回复安静', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  const res = await h.prompt(sid, 'BG_JOB');
  assert.equal(res.result.stopReason, 'end_turn');
  const seen = h.texts(sid);
  assert.ok(seen.includes('正在等待 bg1 完成'));
  assert.ok(seen.includes('[a@x] bg-done'), '收到后台任务唤醒后的最终回复后才结束本轮');
  const req = h.store.readRequests().at(-1);
  assert.equal(req.outcome, 'ok');
  assert.equal(req.usage.total, 500, '补足了后台唤醒期间的 usage_update（200 + 300）');
  assert.equal(req.steps.length, 2);
});

test('IsDaemon: true 守护进程仍在运行时不扣住 end_turn，立即结束本轮', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 } }, bgIdleTimeoutMs: 10_000 });
  const sid = await h.open();
  const t0 = Date.now();
  const res = await h.prompt(sid, 'BG_DAEMON');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.ok(Date.now() - t0 < 2000, 'IsDaemon 工具不触发后台等待');
  assert.equal(h.texts(sid).at(-1), '[a@x] daemon-started');
});

test('后台唤醒期遇到额度用尽：在同一轮里换号、加载原会话并自动继续', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.8 } } });
  const sid = await h.open();
  const res = await h.prompt(sid, 'BG_QUOTA_ERROR');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'b@x');
  assert.match(h.texts(sid).at(-1), /^\[b@x\] .*reply: 上一轮因为模型额度用尽中断了/);
  const reqs = h.store.readRequests();
  assert.deepEqual(reqs.map(r => [r.account, r.attempt, r.outcome]), [['a@x', 1, 'error'], ['b@x', 2, 'ok']]);
  assert.equal(reqs[0].turnId, reqs[1].turnId);
});

test('后台唤醒期遇到 500 INTERNAL 临时错误：不换号，同一轮里自动继续', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 }, 'b@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  const res = await h.prompt(sid, 'BG_TRANSIENT_ERROR');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'a@x');
  assert.match(h.texts(sid).at(-1), /^\[a@x\] .*reply: 上一轮因为临时错误/);
  const reqs = h.store.readRequests();
  assert.deepEqual(reqs.map(r => [r.account, r.attempt, r.outcome, r.errorCode, r.resumeReason]), [
    ['a@x', 1, 'error', 'INTERNAL', ''],
    ['a@x', 2, 'ok', '', 'retry'],
  ]);
});

test('后台等待期间收到 session/cancel：立即以 cancelled 结束本轮', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 } }, bgIdleTimeoutMs: 10_000 });
  const sid = await h.open();
  const pending = h.prompt(sid, 'BG_HANG');
  await h.waitFor(m => m.method === 'session/update' && m.params?.update?.content?.text === 'waiting forever');
  await new Promise(r => setTimeout(r, 60));
  h.notify('session/cancel', { sessionId: sid });
  const res = await pending;
  assert.equal(res.result.stopReason, 'cancelled');
  assert.equal(h.store.readRequests().at(-1).outcome, 'cancelled');
});

test('后台等待超时兜底：未标 IsDaemon 的常驻进程超时释放后不再拖累下一轮', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 } }, bgIdleTimeoutMs: 180 });
  const sid = await h.open();
  const res1 = await h.prompt(sid, 'BG_HANG');
  assert.equal(res1.result.stopReason, 'end_turn');
  const t0 = Date.now();
  const res2 = await h.prompt(sid, 'quick');
  assert.equal(res2.result.stopReason, 'end_turn');
  assert.ok(Date.now() - t0 < 150, '清理掉超时挂起的工具后，下一轮不再被卡住');
});

test('transcript.jsonl 末尾仍是 SYSTEM_MESSAGE 时：不提前结束后台唤醒轮', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 } }, bgSettleMs: 100 });
  const sid = await h.open();
  const res = await h.prompt(sid, 'BG_TRANSCRIPT_RACE');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.ok(h.texts(sid).includes('[a@x] after-race'), '识别出 transcript 仍在运行，等到最终回复后才结束');
});

test('客户端主动 session/load 重放旧 ⚠ 错误：转给客户端但不污染下一轮，也不误触发重试', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 } } });
  const sid = 'preloaded-sess';
  fs.writeFileSync(path.join(h.paths.root, 'conv.json'), JSON.stringify({
    [sid]: [
      { role: 'user', text: 'old q' },
      { role: 'agent', text: '⚠ There was a network issue connecting to the server, please try again.' },
    ],
  }));
  await h.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const loadRes = await h.request('session/load', { sessionId: sid, cwd: h.paths.root, mcpServers: [] });
  assert.equal(loadRes.error, undefined);
  // 紧跟着发新一轮（在重放尾巴 120ms 到达前）：中间层应等重放安静再发，不能让旧 ⚠ 串进本轮
  const res = await h.prompt(sid, 'fresh');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.ok(h.texts(sid).some(x => /network issue/.test(x)), '客户端仍收到历史重放');
  assert.equal(h.texts(sid).at(-1), '[a@x] model=- reply: fresh');
  const reqs = h.store.readRequests();
  assert.equal(reqs.length, 1, '不能因为重放旧错误触发自动重试');
  assert.equal(reqs[0].outcome, 'ok');
  assert.equal(reqs[0].error, '');
});

test('轮外（无在途 prompt，如定时/子代理唤醒）遇到额度用尽：自动换号继续且不发非法回应 id', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.8 } } });
  const sid = await h.open();
  const res = await h.prompt(sid, 'OOT_QUOTA_ERROR');
  assert.equal(res.result.stopReason, 'end_turn');
  await h.waitFor(m => m.method === 'session/update' && /^\[b@x\] .*reply: 上一轮因为模型额度用尽中断了/.test(m.params?.update?.content?.text || ''));
  await new Promise(r => setTimeout(r, 80));
  assert.equal(h.proxy.email, 'b@x');
  assert.ok(h.received.every(m => m.method !== undefined || typeof m.id === 'number'), '轮外恢复不能向客户端发送伪造的 JSON-RPC id');
});

test('轮外遇到网络临时错误：不换号，自动重试继续且不发非法回应 id', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 }, 'b@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  const res = await h.prompt(sid, 'OOT_TRANSIENT_ERROR');
  assert.equal(res.result.stopReason, 'end_turn');
  await h.waitFor(m => m.method === 'session/update' && /^\[a@x\] .*reply: 上一轮因为临时错误/.test(m.params?.update?.content?.text || ''));
  await new Promise(r => setTimeout(r, 80));
  assert.equal(h.proxy.email, 'a@x');
  assert.ok(h.received.every(m => m.method !== undefined || typeof m.id === 'number'));
});

test('isAgyErrorMessage 与正文隔离：普通回复提及额度报错或中文 ⚠ 提示不误判失败也不触发换号', async t => {
  assert.equal(isAgyErrorMessage('⚠ Individual quota reached. Resets in 1h.'), true);
  assert.equal(isAgyErrorMessage('⚠ FAILED_PRECONDITION (code 400): User location is not supported.'), true);
  assert.equal(isAgyErrorMessage('⚠ There was a network issue connecting to the server, please try again.'), true);
  assert.equal(isAgyErrorMessage('⚠ 注意：此操作不可逆'), false);
  assert.equal(isAgyErrorMessage('复盘：遇到了 ⚠ Individual quota reached'), false);

  // 即使当前账号剩余 6%（≤ 10% 放宽阈值），普通回复提及额度文案也不能误判成失败并换号
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.06 }, 'b@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  const res = await h.prompt(sid, 'PROSE_QUOTA');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'a@x', '不能因正文提及额度而误换号');
  const reqs = h.store.readRequests();
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].outcome, 'ok');
  assert.equal(reqs[0].error, '');
});

test('轮中日志出现瞬时 429 但后续 usage_update 成功：清除过期日志标记，不误判失败也不误换号', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.06 }, 'b@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  const res = await h.prompt(sid, 'TRANSIENT_LOG_RECOVERED');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'a@x');
  assert.equal(h.texts(sid).at(-1), '[a@x] recovered-internally');
  const reqs = h.store.readRequests();
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].outcome, 'ok');
});

test('换号后恢复通过 session/set_config_option 设置的思考深度等配置项', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.8 } } });
  const sid = await h.open();
  await h.request('session/set_config_option', { sessionId: sid, configId: 'thought_level', value: 'xhigh' });
  h.setExhausted(['a@x']);
  const res = await h.prompt(sid, 'go');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'b@x');
  assert.match(h.texts(sid).at(-1), /\[b@x\] model=gemini-x opts=thought_level=xhigh reply:/);
});

test('长轮次临时错误：每次推进成功（收到 usage_update）后重置连续重试计数，多次零星抖动仍自动恢复', async t => {
  const h = await harness(t, { failStyle: 'spaced_transient', config: { maxRetriesPerTurn: 1 }, quotas: { 'a@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  const res = await h.prompt(sid, 'long-run');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.match(h.texts(sid).at(-1), /^\[a@x\] .*reply: 上一轮因为临时错误/);
  const reqs = h.store.readRequests();
  assert.equal(reqs.length, 4, '3 次穿插推进后的临时错误 + 第 4 次成功');
  assert.deepEqual(reqs.map(r => r.outcome), ['error', 'error', 'error', 'ok']);
});

test('agy 在途轮次意外退出（code 0）：中间层自动拉起 agy、加载会话、恢复模型与配置项并继续完成本轮', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  await h.request('session/set_config_option', { sessionId: sid, configId: 'thought_level', value: 'high' });
  const oldPid = h.proxy.agyPid;
  const res = await h.prompt(sid, 'CRASH_ONCE');
  assert.equal(res.error, undefined);
  assert.equal(res.result.stopReason, 'end_turn');
  assert.notEqual(h.proxy.agyPid, oldPid, '拉起了新的 agy 进程');
  assert.equal(h.proxy.email, 'a@x', '保持原账号');
  assert.match(h.texts(sid).at(-1), /\[a@x\] model=gemini-x opts=thought_level=high reply: 上一轮因为临时错误/);
  const reqs = h.store.readRequests();
  assert.deepEqual(reqs.map(r => [r.attempt, r.outcome, r.resumeReason]), [
    [1, 'error', ''],
    [2, 'ok', 'respawn'],
  ]);
  assert.ok(h.store.readEvents().some(e => e.type === 'respawn'));
});

test('agy 空闲时意外退出：中间层静默拉起并恢复会话，下一轮 prompt 正常执行不报 acp session is closed', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  const oldPid = h.proxy.agyPid;
  assert.equal((await h.prompt(sid, 'CRASH_IDLE')).result.stopReason, 'end_turn');
  // 等空闲崩溃并自动拉起完成
  for (let i = 0; i < 100 && h.proxy.agyPid === oldPid; i += 1) await new Promise(r => setTimeout(r, 30));
  assert.notEqual(h.proxy.agyPid, oldPid, '空闲退出后已自动拉起新 agy');
  const res = await h.prompt(sid, 'after-respawn');
  assert.equal(res.error, undefined);
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.texts(sid).at(-1), '[a@x] model=gemini-x reply: after-respawn');
});

test('agy 持续崩溃达到上限：停止拉起并记录 crash-limit 事件后退出', async t => {
  const h = await harness(t, { failStyle: 'crash_always', quotas: { 'a@x': { gemini5h: 0.9 } }, respawnDelayMs: 20, maxUnexpectedRespawns: 2 });
  const sid = await h.open();
  h.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'crash' }] } })}\n`);
  // 持续退出超过上限后 proxy.done 应结束，且不会挂死
  const exitCode = await Promise.race([h.proxy.done, new Promise((_, rej) => setTimeout(() => rej(new Error('未在超时前退出')), 10_000))]);
  assert.equal(exitCode, 1);
  assert.ok(h.store.readEvents().some(e => e.type === 'crash-limit'));
});

test('绑定账号失效或被停用后，下一轮开始前自动换到健康账号', async t => {
  const h = await harness(t, { accounts: ['a@x', 'b@x'], quotas: { 'a@x': { gemini5h: 0.9 }, 'b@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  await h.store.updateState(s => { s.meta['a@x'] = { invalid: { at: new Date().toISOString(), reason: 'HTTP 400 invalid_grant' } }; });
  const res = await h.prompt(sid, 'after-invalid');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'b@x', '检测到绑定账号失效，发请求前已自动切到 b@x');
  assert.match(h.texts(sid).at(-1), /^\[b@x\] .*reply: after-invalid/);
});

test('session/close 清理已关闭会话：全部关闭后 agy 退出不再误拉起', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.9 } }, respawnDelayMs: 20 });
  const sid = await h.open();
  await h.prompt(sid, 'hello');
  h.notify('session/close', { sessionId: sid });
  await new Promise(r => setTimeout(r, 40));
  process.kill(h.proxy.agyPid, 'SIGTERM');
  const code = await Promise.race([h.proxy.done, new Promise((_, rej) => setTimeout(() => rej(new Error('关闭会话后 agy 退出未结束代理')), 5000))]);
  assert.equal(typeof code, 'number');
  assert.equal(h.store.readEvents().some(e => e.type === 'respawn'), false, '已关闭的会话不应触发异常拉起');
});

test('轮外遇到地区限制错误（User location is not supported）：不查额度、不换号、不重试', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  const res = await h.prompt(sid, 'OOT_REGION_ERROR');
  assert.equal(res.result.stopReason, 'end_turn');
  await new Promise(r => setTimeout(r, 200));
  assert.equal(h.proxy.email, 'a@x', '地区限制不应换号');
  assert.equal(h.store.readEvents().some(e => e.type === 'retry' || e.type === 'resume'), false);
});

test('fill 模式下切换当前账号：运行中的旧绑定会话下一轮开始前自动切到新当前账号并清除待切换标记', async t => {
  const h = await harness(t, { accounts: ['a@x', 'b@x'], quotas: { 'a@x': { gemini5h: 0.9 }, 'b@x': { gemini5h: 0.9 } } });
  const sid = await h.open();
  const r1 = await h.prompt(sid, 'first');
  assert.equal(r1.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'a@x');

  // 全局把当前账号切到 b@x（即使 a@x 仍有充足额度）
  const sw = await h.rotator.activate('b@x', { reason: '网页手动切换' });
  assert.equal(sw.migrated, 1);
  assert.equal(h.store.readState().agents['sess-1'].email, 'b@x');
  assert.equal(h.store.readState().agents['sess-1'].pendingSwitchFrom, 'a@x');

  // 下一轮发消息前，中间层自动无缝切到 b@x，且清除 pendingSwitchFrom
  const r2 = await h.prompt(sid, 'second');
  assert.equal(r2.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'b@x');
  assert.match(h.texts(sid).at(-1), /^\[b@x\] .*reply: second/);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(h.store.readState().agents['sess-1'].pendingSwitchFrom, null);
});

test('选择 Carbon 模型池后，已有其他模型的 ACP 会话保持原账号', async t => {
  const h = await harness(t, { accounts: ['a@x', 'b@x'] });
  const sid = await h.open();
  await h.prompt(sid, 'before');
  const result = await setModelPool('carbon', {
    rotator: h.rotator,
    delay: async () => {},
    readCatalog: async email => ({ enabled: email === 'b@x' ? ['gemini-4-carbon-high', 'gemini-x'] : ['gemini-x'], disabled: [] }),
  });
  assert.equal(result.active, 'b@x');
  assert.equal(h.store.readState().agents['sess-1'].email, 'a@x');
  await h.rotator.tick();
  await h.prompt(sid, 'after');
  assert.equal(h.proxy.email, 'a@x');
  assert.match(h.texts(sid).at(-1), /^\[a@x\] .*reply: after/);
});

test('套餐降级、会话模型被禁用（404 NOT_FOUND）：现查模型目录，同一轮里换到有这个模型的账号继续', async t => {
  const h = await harness(t, {
    accounts: ['a@x', 'b@x', 'c@x'],
    // b 是 Pro（不受 Starter 规则影响），只因套餐里没有 gemini-x 被跳过
    tiers: { 'a@x': { paidTier: 'Antigravity Starter Quota', disabled: ['gemini-x'] }, 'b@x': { paidTier: 'Google AI Pro', disabled: ['gemini-x'] } },
    notFound: ['a@x', 'b@x'],
  });
  const sid = await h.open();
  const res = await h.prompt(sid, 'go');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'c@x', '跳过同样没有该模型的 b，换到 c');
  assert.ok(!h.texts(sid).some(x => /NOT_FOUND/.test(x)), '404 报错横幅没有交给客户端');
  assert.match(h.texts(sid).at(-1), /^\[c@x\]/);
  const meta = h.store.readState().meta;
  assert.deepEqual(meta['a@x'].models.disabled, ['gemini-x']);
  assert.equal(meta['a@x'].paidTier, 'Antigravity Starter Quota');
  const reqs = h.store.readRequests();
  assert.deepEqual(reqs.map(r => [r.account, r.attempt, r.outcome, r.errorCode]), [['a@x', 1, 'error', 'NOT_FOUND'], ['c@x', 2, 'ok', '']]);
});

test('404 NOT_FOUND 但模型目录里仍有这个模型：原样交给客户端，不换号', async t => {
  const h = await harness(t, { notFound: ['a@x'] });
  const sid = await h.open();
  const res = await h.prompt(sid, 'go');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'a@x');
  assert.match(h.texts(sid).at(-1), /NOT_FOUND \(code 404\)/);
});

test('下一轮开始前发现绑定账号的套餐已不含会话模型：先换号再转发，不发继续', async t => {
  const h = await harness(t);
  const sid = await h.open();
  assert.equal((await h.prompt(sid, 'first')).result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'a@x');
  await h.store.updateState(s => { s.meta['a@x'] = { ...s.meta['a@x'], models: { enabled: [], disabled: ['gemini-x'], checkedAt: new Date().toISOString() } }; });
  assert.equal((await h.prompt(sid, 'second')).result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'b@x');
  assert.equal(h.texts(sid).at(-1), '[b@x] model=gemini-x reply: second');
});

test('额度汇总显示还有很多、但 agy 报「Individual quota reached … Resets in」：按硬限流冷却并换号继续', async t => {
  const h = await harness(t, { quotas: { 'a@x': { gemini5h: 0.96, geminiWeekly: 0.98 }, 'b@x': { gemini5h: 0.8 } }, failStyle: 'individual_msg_only' });
  const sid = await h.open();
  h.setExhausted(['a@x']);
  const res = await h.prompt(sid, 'go');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'b@x');
  const meta = h.store.readState().meta['a@x'];
  assert.ok(Date.parse(meta.quotaHolds.gemini.until) - Date.now() > 3600_000, '按 Resets in 1h6m16s 记硬限流');
});

test('影子封（额度满额，生成报 403 TOS_VIOLATION）：标封禁并停用账号，同一轮里换号继续', async t => {
  const h = await harness(t, { tos: ['a@x'] });
  const sid = await h.open();
  const res = await h.prompt(sid, 'go');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'b@x');
  assert.match(h.texts(sid).at(-1), /^\[b@x\]/);
  assert.ok(h.store.readState().meta['a@x'].suspended, '标记 ToS 封禁');
  assert.equal(h.store.getAccount('a@x').disabled, true, '自动停用');
});

test('一轮中途换号后报额度错：按实际发请求的账号判断并换号，不因 agy 进程所在账号读数正常就把报错交还客户端', async t => {
  // agy 进程在 a 上（读数 90%），ccpa 已中途改用 b 的凭证，b 被硬限流
  const reset5h = new Date(Date.now() + 3600_000).toISOString();
  const h = await harness(t, { accounts: ['a@x', 'b@x', 'c@x'], quotas: { 'b@x': { gemini5h: 0, reset5h } }, exhausted: ['a@x'], tokenEmail: () => 'b@x' });
  const sid = await h.open();
  const res = await h.prompt(sid, 'go');
  assert.equal(res.result.stopReason, 'end_turn');
  assert.equal(h.proxy.email, 'c@x', '跳过被限流的 b，换到 c');
  assert.equal(h.store.readRequests()[0].account, 'b@x', '报错记在实际发请求的账号上');
});
