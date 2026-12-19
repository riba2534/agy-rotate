import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fakeGoogle, summaryDoc, tempPaths, tokenFileFor } from './testdata.js';
import { createDaemon } from './server.js';
import { probeClientSecret, secretCandidates, verificationRequired } from './google.js';

process.env.AGY_ROTATE_CLIENT_SECRET = 'test-secret';
import { Rotator, agyLogActivity, parseCallbackInput, parseGlogTime } from './service.js';
import { createTokenHopper } from './acp-proxy.js';
import { execFileSync } from 'node:child_process';
import { Store } from './store.js';

test('verificationRequired：与 AsterGate 相同的判定', () => {
  const err = (body, status = 403) => Object.assign(new Error('x'), { status, body });
  assert.ok(verificationRequired(err({ error: { message: 'Verify your account to continue.' } })));
  assert.ok(verificationRequired(err({ error: { message: 'denied', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'VALIDATION_REQUIRED' }] } })));
  assert.equal(verificationRequired(err({ error: { message: 'denied', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', metadata: { validation_url: 'https://v' } }] } })).url, 'https://v');
  assert.equal(verificationRequired(err({ error: { message: 'Verify your account to continue.', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SOMETHING_ELSE' }] } })), null, '其他 reason 排除');
  assert.equal(verificationRequired(err({ error: { message: 'Verify your account to continue.' } }, 429)), null);
});

test('需要账号验证：隔离出轮换并记下验证链接，验证通过后恢复', async () => {
  const verify = new Set(['b@x']);
  const { store, rotator, writeAgy } = setup({ quotas: { 'a@x': { gemini5h: 0 } }, verify });
  for (const e of ['a@x', 'b@x']) {
    writeAgy(tokenFileFor(e));
    await rotator.syncTokenFile();
  }
  await rotator.activate('a@x');
  await assert.rejects(rotator.checkAccount('b@x'), /403/);
  const meta = store.readState().meta['b@x'];
  assert.equal(meta.verification.url, 'https://accounts.google.com/verify?u=b@x');
  assert.equal(rotator.snapshot().accounts.find(a => a.email === 'b@x').status.reason, 'verify');
  assert.equal(await rotator.accountUnusable('b@x', { maxAgeMs: 0 }), true);
  // a 用尽时不会切到需要验证的 b
  assert.equal((await rotator.tick()).action, 'none-available');
  // 30 分钟内巡检不复查；之后巡检会复查，验证通过即解除
  verify.delete('b@x');
  await rotator.tick();
  assert.ok(store.readState().meta['b@x'].verification, '30 分钟内不复查');
  await store.updateState(s => { s.meta['b@x'].verification.at = new Date(Date.now() - 31 * 60_000).toISOString(); s.quota['b@x'].errorAt = s.meta['b@x'].verification.at; });
  await rotator.tick();
  assert.equal(store.readState().meta['b@x'].verification, undefined);
  assert.ok(store.readEvents(5).some(e => e.type === 'verify-cleared'));
});

function setup(opts) {
  const paths = tempPaths();
  const store = new Store(paths);
  const google = fakeGoogle(opts);
  const rotator = new Rotator({ store, fetchImpl: google.fetchImpl });
  const writeAgy = data => fs.writeFileSync(paths.tokenFile, JSON.stringify(data), { mode: 0o600 });
  const fileEmail = () => JSON.parse(fs.readFileSync(paths.tokenFile, 'utf8')).id_token_email;
  return { paths, store, rotator, google, writeAgy, fileEmail };
}

test('首次同步：收入账号池并设为当前；新登录的账号自动成为当前', async () => {
  const { store, rotator, writeAgy } = setup();
  writeAgy(tokenFileFor('a@x'));
  assert.equal((await rotator.syncTokenFile()).action, 'new-account');
  assert.equal(store.readState().active, 'a@x');
  writeAgy(tokenFileFor('b@x'));
  assert.equal((await rotator.syncTokenFile()).action, 'new-account');
  assert.equal(store.readState().active, 'b@x');
  assert.deepEqual(store.listAccounts().map(a => a.email), ['a@x', 'b@x']);
  assert.equal((fs.statSync(store.accountFile('a@x')).mode & 0o777), 0o600);
});

test('老进程写回别的账号：保存它的新 token，并把文件恢复为当前账号', async () => {
  const { store, rotator, writeAgy, fileEmail } = setup();
  writeAgy(tokenFileFor('a@x'));
  await rotator.syncTokenFile();
  writeAgy(tokenFileFor('b@x'));
  await rotator.syncTokenFile();
  await rotator.activate('a@x');
  assert.equal(fileEmail(), 'a@x');
  // b 的老进程刷新后写回（refresh_token 不变，access_token 变了）
  writeAgy(tokenFileFor('b@x', 'rt-b@x', 'fresh-b'));
  const result = await rotator.syncTokenFile();
  assert.equal(result.action, 'restored');
  assert.equal(fileEmail(), 'a@x');
  assert.equal(store.getAccount('b@x').tokenFile.token.access_token, 'fresh-b');
  assert.equal(store.readState().active, 'a@x');
  // 再读一遍文件：哈希一致，不再动作
  assert.equal((await rotator.syncTokenFile()).action, 'unchanged');
});

test('同一账号重新登录（refresh_token 变了）视为 relogin 并清掉失效标记', async () => {
  const { store, rotator, writeAgy } = setup();
  writeAgy(tokenFileFor('a@x'));
  await rotator.syncTokenFile();
  writeAgy(tokenFileFor('b@x'));
  await rotator.syncTokenFile();
  await store.updateState(s => { s.meta['a@x'] = { invalid: { at: 'x', reason: 'revoked' } }; });
  writeAgy(tokenFileFor('a@x', 'rt2-a@x'));
  assert.equal((await rotator.syncTokenFile()).action, 'relogin');
  const state = store.readState();
  assert.equal(state.active, 'a@x');
  assert.equal(state.meta['a@x'].invalid, undefined);
});

test('tick：当前账号用尽 → 现查候选并切换；切换写的是候选的凭证', async () => {
  const { store, rotator, writeAgy, fileEmail, google } = setup({ quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.01 }, 'c@x': { gemini5h: 0.8 } } });
  for (const e of ['a@x', 'b@x', 'c@x']) {
    writeAgy(tokenFileFor(e));
    await rotator.syncTokenFile();
  }
  await rotator.activate('a@x');
  const result = await rotator.tick();
  assert.equal(result.action, 'switch');
  assert.equal(result.to, 'c@x');
  assert.equal(fileEmail(), 'c@x');
  const written = JSON.parse(fs.readFileSync(store.paths.tokenFile, 'utf8'));
  assert.equal(written.token.refresh_token, 'rt-c@x');
  assert.match(written.token.access_token, /^at-c@x-/, '切换时写入的是刚刷新过的 access token');
  assert.match(written.token.expiry, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}[+-]\d\d:\d\d$/);
  assert.equal((fs.statSync(store.paths.tokenFile).mode & 0o777), 0o600);
  const state = store.readState();
  assert.equal(state.switches.at(-1).auto, true);
  // 不并发：refresh 与查询串行，且每个账号只 refresh 一次
  assert.equal(google.calls.filter(u => u.includes('oauth2')).length, 3);
  // 再 tick：c 充足，不动
  assert.equal((await rotator.tick()).action, 'stay');
});

test('tick：全部用尽时不切换，报告最早恢复时间；护栏挡住频繁切换', async () => {
  const { store, rotator, writeAgy } = setup({ quotas: { 'a@x': { gemini5h: 0, reset5h: '2099-01-01T00:00:00Z' }, 'b@x': { gemini5h: 0, reset5h: '2099-01-02T00:00:00Z' } } });
  for (const e of ['a@x', 'b@x']) {
    writeAgy(tokenFileFor(e));
    await rotator.syncTokenFile();
  }
  await rotator.activate('a@x');
  const result = await rotator.tick();
  assert.equal(result.action, 'none-available');
  assert.equal(result.availableAt, Date.parse('2099-01-01T00:00:00Z'));
  assert.equal(store.readState().active, 'a@x');
  await store.updateState(s => { s.switches.push({ at: new Date().toISOString(), from: 'b@x', to: 'a@x', auto: true }); });
  assert.equal((await rotator.tick()).action, 'blocked');
});

test('refresh_token 失效：标记 invalid，不参与轮换，也不能切过去', async () => {
  const { store, rotator, writeAgy } = setup({ quotas: { 'a@x': { gemini5h: 0 } }, invalid: new Set(['b@x']) });
  for (const e of ['a@x', 'b@x']) {
    writeAgy(tokenFileFor(e));
    await rotator.syncTokenFile();
  }
  await rotator.activate('a@x');
  const result = await rotator.tick();
  assert.equal(result.action, 'none-available');
  assert.ok(store.readState().meta['b@x'].invalid);
  await assert.rejects(rotator.activate('b@x'), /失效/);
});

test('凭证文件被删除：暂停自动轮换，use 可以恢复', async () => {
  const { store, rotator, writeAgy, paths, fileEmail } = setup({ quotas: { 'a@x': { gemini5h: 0 } } });
  for (const e of ['a@x', 'b@x']) {
    writeAgy(tokenFileFor(e));
    await rotator.syncTokenFile();
  }
  await rotator.activate('a@x');
  fs.rmSync(paths.tokenFile);
  await rotator.syncTokenFile();
  assert.equal((await rotator.tick()).action, 'blocked');
  await rotator.activate('a@x');
  assert.equal(fileEmail(), 'a@x');
  assert.equal(store.readState().tokenFileMissing, false);
});

test('snapshot 不含任何 token', async () => {
  const { rotator, writeAgy } = setup();
  writeAgy(tokenFileFor('a@x'));
  await rotator.syncTokenFile();
  const text = JSON.stringify(rotator.snapshot());
  assert.ok(!text.includes('rt-a@x'));
  assert.ok(!text.includes('old-a@x'));
});

test('守护进程：API 需要令牌；写回 5s 内恢复；日志里的额度报错触发复查', async t => {
  const { paths, writeAgy, fileEmail } = setup();
  const google = fakeGoogle({ quotas: { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.9 } } });
  writeAgy(tokenFileFor('b@x'));
  const pre = new Rotator({ store: new Store(paths), fetchImpl: google.fetchImpl });
  await pre.syncTokenFile();
  writeAgy(tokenFileFor('a@x'));
  await pre.syncTokenFile();
  const daemon = createDaemon({ paths, fetchImpl: google.fetchImpl, port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());
  const base = `http://127.0.0.1:${daemon.port}`;
  assert.equal((await fetch(`${base}/api/status`)).status, 401);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  const status = await (await fetch(`${base}/api/status`, { headers: { 'x-agy-rotate-token': daemon.token } })).json();
  assert.equal(status.active, 'a@x');
  assert.equal(status.accounts.length, 2);
  assert.ok(!JSON.stringify(status).includes('rt-a@x'));

  // agy 日志出现额度报错 → 复查当前账号 → 用尽 → 切到 b
  fs.writeFileSync(path.join(paths.agyLogDir, 'cli-new.log'), 'E1122 04:52:56.205085     277 http_helpers.go:1] streamGenerateContent failed: 429 RESOURCE_EXHAUSTED: quota exhausted\n');
  assert.equal(daemon.scanLogs(), true);
  const tick = await daemon.runTick('agy-log');
  assert.equal(tick.action, 'switch');
  assert.equal(fileEmail(), 'b@x');

  // 老进程写回 a 的 token → 轮询后恢复成 b
  writeAgy(tokenFileFor('a@x', 'rt-a@x', 'late-a'));
  await daemon.pollTokenFile();
  assert.equal(fileEmail(), 'b@x');

  const sw = await fetch(`${base}/api/accounts/${encodeURIComponent('a@x')}/use`, { method: 'POST', headers: { 'x-agy-rotate-token': daemon.token } });
  assert.equal(sw.status, 200);
  assert.equal(fileEmail(), 'a@x');
});

test('parseCallbackInput：完整地址 / 查询串 / 只有授权码 / 错误', () => {
  assert.deepEqual(parseCallbackInput('http://127.0.0.1:51121/oauth-callback?state=s1&code=4/abc&scope=x'), { code: '4/abc', state: 's1', error: '' });
  assert.deepEqual(parseCallbackInput('state=s1&code=c2'), { code: 'c2', state: 's1', error: '' });
  assert.deepEqual(parseCallbackInput('  4/0Ab-raw  '), { code: '4/0Ab-raw', state: '', error: '' });
  assert.equal(parseCallbackInput('http://127.0.0.1:51121/oauth-callback?error=access_denied&state=s').error, 'access_denied');
});

test('登录添加账号：不动当前账号的凭证文件；重新登录当前账号会更新凭证文件并清掉失效', async () => {
  const { store, rotator, writeAgy, fileEmail, paths } = setup({ quotas: { 'n@x': { gemini5h: 0.5 } } });
  writeAgy(tokenFileFor('a@x'));
  await rotator.syncTokenFile();
  const before = fs.readFileSync(paths.tokenFile, 'utf8');

  const session = rotator.startLogin({ loginHint: 'n@x' });
  const url = new URL(session.authorizationUrl);
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:51121/oauth-callback');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.match(url.searchParams.get('scope'), /auth\/aicode/);
  assert.equal(url.searchParams.get('login_hint'), 'n@x');
  await assert.rejects(rotator.completeLogin(session, `http://127.0.0.1:51121/oauth-callback?state=wrong&code=code-n@x`), /state/);

  const result = await rotator.completeLogin(session, `http://127.0.0.1:51121/oauth-callback?state=${session.state}&code=code-n@x&scope=x`);
  assert.equal(result.email, 'n@x');
  assert.equal(result.kind, 'new-account');
  assert.equal(result.active, 'a@x');
  assert.equal(result.quota.groups.gemini.fiveHour.remaining, 0.5);
  assert.equal(fs.readFileSync(paths.tokenFile, 'utf8'), before, '添加别的账号不改 agy 凭证文件');
  const saved = store.getAccount('n@x').tokenFile;
  assert.deepEqual(Object.keys(saved), ['token', 'auth_method', 'id_token_email']);
  assert.deepEqual(Object.keys(saved.token), ['access_token', 'token_type', 'refresh_token', 'expiry', 'expires_in']);
  assert.equal(saved.token.refresh_token, 'rt9-n@x');
  // 守护进程下一次同步不会把它当成变化
  assert.equal((await rotator.syncTokenFile()).action, 'unchanged');

  // 当前账号凭证失效 → 重新登录修复，并直接写给 agy
  await store.updateState(s => { s.meta['a@x'] = { invalid: { at: 'x', reason: 'revoked' } }; });
  const s2 = rotator.startLogin();
  const r2 = await rotator.completeLogin(s2, `code-a@x`);
  assert.equal(r2.kind, 'relogin');
  assert.equal(r2.wroteTokenFile, true);
  assert.equal(fileEmail(), 'a@x');
  assert.equal(JSON.parse(fs.readFileSync(paths.tokenFile, 'utf8')).token.refresh_token, 'rt9-a@x');
  assert.equal(store.readState().meta['a@x'].invalid, undefined);
  assert.equal((await rotator.syncTokenFile()).action, 'unchanged');

  // --keep / 网页勾选「设为当前」
  const s3 = rotator.startLogin();
  const r3 = await rotator.completeLogin(s3, `code-k@x`, { activate: true });
  assert.equal(r3.active, 'k@x');
  assert.equal(fileEmail(), 'k@x');

  const expired = { ...rotator.startLogin(), expiresAt: new Date(Date.now() - 1000).toISOString() };
  await assert.rejects(rotator.completeLogin(expired, 'code-z@x'), /过期/);
});

test('空账号池：网页登录的第一个账号直接成为当前账号并写给 agy', async () => {
  const { store, rotator, fileEmail } = setup();
  const session = rotator.startLogin();
  const result = await rotator.completeLogin(session, `?state=${session.state}&code=code-first@x`);
  assert.equal(result.active, 'first@x');
  assert.equal(fileEmail(), 'first@x');
  assert.equal(store.readState().active, 'first@x');
});

test('守护进程：网页登录接口', async t => {
  const { paths } = setup();
  const google = fakeGoogle({});
  const daemon = createDaemon({ paths, fetchImpl: google.fetchImpl, port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());
  const call = (p, body) => fetch(`http://127.0.0.1:${daemon.port}${p}`, { method: 'POST', headers: { 'x-agy-rotate-token': daemon.token }, body: JSON.stringify(body) });
  assert.equal((await fetch(`http://127.0.0.1:${daemon.port}/api/login/start`, { method: 'POST' })).status, 401);
  const start = await (await call('/api/login/start', {})).json();
  assert.ok(start.authorizationUrl.startsWith('https://accounts.google.com/'));
  assert.equal(start.codeVerifier, undefined, 'verifier 不出守护进程');
  const state = new URL(start.authorizationUrl).searchParams.get('state');
  const done = await call('/api/login/complete', { id: start.id, callback: `http://127.0.0.1:51121/oauth-callback?state=${state}&code=code-w@x` });
  assert.equal(done.status, 200);
  assert.equal((await done.json()).email, 'w@x');
  // 会话一次性
  assert.equal((await call('/api/login/complete', { id: start.id, callback: 'code-w@x' })).status, 400);
});

// 假 Paseo：记录调用，状态可控
function fakePaseo(status = 'error') {
  const calls = [];
  return {
    calls,
    available: true,
    status,
    async inspect(id) { calls.push(['inspect', id]); return { Id: id, Name: 'demo', Status: this.status, ...(this.updatedAt?.[id] ? { UpdatedAt: this.updatedAt[id] } : {}) }; },
    async reload(id) { calls.push(['reload', id]); return {}; },
    async send(id, prompt) { calls.push(['send', id, prompt]); return {}; },
  };
}

function setupAgents(quotas) {
  const env = setup({ quotas });
  const paseo = fakePaseo();
  env.rotator.paseo = paseo;
  // 主目录里放几个 agy 文件，影子目录要软链它们
  fs.mkdirSync(path.join(env.paths.agyDir, 'conversations'));
  fs.writeFileSync(path.join(env.paths.agyDir, 'settings.json'), '{}');
  fs.writeFileSync(path.join(env.paths.agyDir, 'jetbox_summaries_proto.pb'), 'old');
  return { ...env, paseo };
}

async function addAccounts(env, emails) {
  for (const e of emails) {
    env.writeAgy(tokenFileFor(e));
    await env.rotator.syncTokenFile();
  }
  await env.rotator.activate(emails[0]);
}

test('assignAgent：影子目录软链共享、凭证独立；fill 切换当前账号同步迁移旧会话，spread 保留粘性', async () => {
  const env = setupAgents({});
  await addAccounts(env, ['a@x', 'b@x']);
  const r = await env.rotator.assignAgent({ agentId: 'agent-1', pid: process.pid, cwd: '/w', proxy: true });
  assert.equal(r.email, 'a@x');
  assert.equal(r.appDataDir, 'agy-rotate/a_x');
  const dir = path.join(env.paths.shadowRoot, 'a_x');
  assert.ok(fs.lstatSync(path.join(dir, 'conversations')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(dir, 'settings.json')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(dir, 'log')).isDirectory());
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'antigravity-oauth-token'), 'utf8')).id_token_email, 'a@x');
  // fill 模式下全局切到 b：已有会话自动改绑到 b，并标记 pendingSwitchFrom 供在线代理下轮无缝切换
  const sw = await env.rotator.activate('b@x');
  assert.equal(sw.migrated, 1);
  assert.equal(sw.migratedLive, 1);
  assert.equal(env.store.readState().agents['agent-1'].email, 'b@x');
  assert.equal(env.store.readState().agents['agent-1'].pendingSwitchFrom, 'a@x');
  assert.equal((await env.rotator.assignAgent({ agentId: 'agent-1', pid: process.pid, proxy: true })).email, 'b@x');
  assert.equal(env.store.readState().agents['agent-1'].pendingSwitchFrom, null, '重新启动后清除待切换标记');
  // spread 模式下保持粘性，除非原账号失效/停用
  await env.store.writeConfig({ assignMode: 'spread' });
  await env.rotator.activate('a@x');
  assert.equal(env.store.readState().agents['agent-1'].email, 'b@x', 'spread 模式下健康会话不随切号迁移');
  assert.equal((await env.rotator.assignAgent({ agentId: 'agent-1', pid: process.pid })).email, 'b@x');
  assert.equal(env.rotator.snapshot().accounts.find(a => a.email === 'b@x').sessions, 1);
  // 显式调用 migrateAgentsTo 可把其他账号会话一键迁入当前账号
  const mig = await env.rotator.migrateAgentsTo('a@x');
  assert.equal(mig.migrated, 1);
  assert.equal(env.store.readState().agents['agent-1'].email, 'a@x');
});

test('syncShadows：agy 在影子目录刷新的 token 收回账号池；被 rename 替换的文件带回主目录', async () => {
  const env = setupAgents({});
  await addAccounts(env, ['a@x']);
  await env.rotator.assignAgent({ agentId: 'agent-1', pid: process.pid });
  const dir = path.join(env.paths.shadowRoot, 'a_x');
  const refreshed = tokenFileFor('a@x', 'rt-a@x', 'shadow-fresh');
  refreshed.token.expiry = new Date(Date.now() + 3600_000).toISOString();
  fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), JSON.stringify(refreshed));
  fs.rmSync(path.join(dir, 'jetbox_summaries_proto.pb'));
  fs.writeFileSync(path.join(dir, 'jetbox_summaries_proto.pb'), 'new-from-shadow');
  assert.equal(await env.rotator.syncShadows(), 1);
  assert.equal(env.store.getAccount('a@x').tokenFile.token.access_token, 'shadow-fresh');
  assert.equal(fs.readFileSync(path.join(env.paths.agyDir, 'jetbox_summaries_proto.pb'), 'utf8'), 'new-from-shadow');
  assert.ok(fs.lstatSync(path.join(dir, 'jetbox_summaries_proto.pb')).isSymbolicLink());
});

test('recoverAgent：绑定账号用尽 → 改绑 → reload → 发继续；额度没用尽或仍在运行则不动', async () => {
  const quotas = { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.8 } };
  const env = setupAgents(quotas);
  await addAccounts(env, ['a@x', 'b@x']);
  await env.rotator.assignAgent({ agentId: 'agent-1', pid: process.pid });
  assert.equal(env.store.readState().agents['agent-1'].email, 'a@x');
  await env.store.writeConfig({ assignMode: 'spread' });
  env.paseo.status = 'running';
  assert.equal((await env.rotator.recoverAgent('agent-1')).action, 'still-running');
  env.paseo.status = 'error';
  const r = await env.rotator.recoverAgent('agent-1', { trigger: 'test' });
  assert.deepEqual(r, { action: 'resumed', from: 'a@x', to: 'b@x' });
  assert.deepEqual(env.paseo.calls.slice(-2).map(c => c[0]), ['reload', 'send']);
  assert.match(env.paseo.calls.at(-1)[2], /继续/);
  assert.equal(env.store.readState().agents['agent-1'].email, 'b@x');
  // reload 时启动器按新绑定起 agy
  assert.equal((await env.rotator.assignAgent({ agentId: 'agent-1', pid: process.pid })).email, 'b@x');
  // b 额度充足：再报错不是额度问题，不插手
  assert.equal((await env.rotator.recoverAgent('agent-1')).action, 'not-exhausted');
});

test('recoverAgent：没有可用账号 → 等待；额度恢复后巡检自动继续（同一账号）', async () => {
  const quotas = { 'a@x': { gemini5h: 0, reset5h: '2099-01-01T00:00:00Z' } };
  const env = setupAgents(quotas);
  await addAccounts(env, ['a@x']);
  await env.rotator.assignAgent({ agentId: 'agent-1', pid: process.pid });
  assert.equal((await env.rotator.recoverAgent('agent-1')).action, 'waiting');
  assert.ok(env.store.readState().agents['agent-1'].waiting);
  assert.equal(env.paseo.calls.filter(c => c[0] === 'reload').length, 0);
  // 额度恢复
  quotas['a@x'] = { gemini5h: 0.9 };
  await env.store.updateState(s => { s.quota['a@x'].checkedAt = '2000-01-01T00:00:00Z'; });
  const results = await env.rotator.retryWaitingAgents();
  assert.equal(results[0].action, 'resumed');
  assert.equal(results[0].to, 'a@x');
  assert.equal(env.store.readState().agents['agent-1'].waiting, null);
});

test('recoverAgent：离上次自动继续太近 → 记为等待，不立刻重启', async () => {
  const env = setupAgents({ 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.8 } });
  await addAccounts(env, ['a@x', 'b@x']);
  await env.rotator.assignAgent({ agentId: 'agent-1', pid: process.pid });
  await env.store.updateState(s => { s.agents['agent-1'].resumes = [new Date().toISOString()]; });
  const r = await env.rotator.recoverAgent('agent-1');
  assert.equal(r.action, 'blocked');
  assert.ok(env.store.readState().agents['agent-1'].waiting);
  assert.equal(env.paseo.calls.filter(c => c[0] === 'reload').length, 0);
});

test('守护进程：Paseo turn_failed 与影子目录 agy 日志都会触发自动继续', async t => {
  const quotas = { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.8 }, 'c@x': { gemini5h: 0.8 } };
  const env = setupAgents(quotas);
  await addAccounts(env, ['a@x', 'b@x', 'c@x']);
  const google = fakeGoogle({ quotas });
  const daemon = createDaemon({ paths: env.paths, fetchImpl: google.fetchImpl, port: 0, paseo: env.paseo });
  fs.writeFileSync(env.paths.paseoLog, '');
  await daemon.start();
  t.after(() => daemon.stop());
  // 用 env.rotator 先拿到 a 的绑定（与守护进程共享磁盘状态）
  await env.rotator.assignAgent({ agentId: 'agent-1', pid: process.pid });
  assert.equal(env.store.readState().agents['agent-1'].email, 'a@x');
  await env.store.writeConfig({ assignMode: 'spread', resumeMinGapSec: 0 });
  fs.appendFileSync(env.paths.paseoLog, `${JSON.stringify({ level: 40, agentId: 'agent-1', provider: 'antigravity', error: 'RESOURCE_EXHAUSTED', msg: 'handleStreamEvent: turn_failed' })}\n`);
  assert.deepEqual(daemon.tailPaseoLog(), ['agent-1']);
  await daemon.recoverIdle;
  assert.notEqual(env.store.readState().agents['agent-1'].email, 'a@x');

  // 第二个会话：pid 对应影子目录里的 acp 日志出现 429
  const child = (await import('node:child_process')).spawn('sleep', ['30']);
  t.after(() => child.kill());
  await env.store.updateState(s => { s.agents['agent-2'] = { email: 'a@x', pid: child.pid, paseo: true, startedAt: new Date().toISOString() }; });
  const logDir = path.join(env.paths.shadowRoot, 'a_x', 'log');
  fs.writeFileSync(path.join(logDir, `acp-server-20261122_160000-${child.pid}.log`), 'W1122 16:00:00.000000 1 x.go:1] streamGenerateContent: 429 RESOURCE_EXHAUSTED\n');
  daemon.scanLogs();
  await daemon.recoverIdle;
  assert.notEqual(env.store.readState().agents['agent-2'].email, 'a@x');
});

test('agy-acp 启动器：为 Paseo 会话注入 --app-data-dir 并保持 pid；非 acp 原样透传', async () => {
  const env = setupAgents({});
  await addAccounts(env, ['a@x']);
  const fakeAgy = path.join(env.paths.root, 'fake-agy');
  fs.writeFileSync(fakeAgy, '#!/usr/bin/env bash\necho "pid=$$ args=$*"\n', { mode: 0o755 });
  const launcher = path.join(path.dirname(new URL(import.meta.url).pathname), 'agy-acp');
  const runEnv = { ...process.env, AGY_ROTATE_AGY_BIN: fakeAgy, AGY_ROTATE_AGY_DIR: env.paths.agyDir, AGY_ROTATE_CONFIG_DIR: env.paths.configDir, AGY_ROTATE_STATE_DIR: env.paths.stateDir, PASEO_AGENT_ID: 'paseo-agent-9', AGY_ROTATE_NODE: process.execPath, AGY_ROTATE_PROXY: '0' };
  const out = execFileSync('bash', ['-c', `echo launcher=$$; exec "${launcher}" acp --foo`], { env: runEnv, encoding: 'utf8' });
  const launcherPid = out.match(/launcher=(\d+)/)[1];
  assert.match(out, new RegExp(`pid=${launcherPid} args=acp --app-data-dir agy-rotate/a_x --foo`));
  assert.equal(env.store.readState().agents['paseo-agent-9'].email, 'a@x');
  assert.equal(env.store.readState().agents['paseo-agent-9'].pid, Number(launcherPid));
  assert.match(execFileSync(launcher, ['models'], { env: runEnv, encoding: 'utf8' }), /args=models$/m);
});

test('client secret：从 agy 二进制找候选，用 invalid_grant / invalid_client 区分', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rotate-bin-'));
  const bin = path.join(dir, 'agy');
  const good = `GOCSPX-${'a'.repeat(28)}`;
  const bad = `GOCSPX-${'b'.repeat(28)}`;
  fs.writeFileSync(bin, Buffer.concat([Buffer.alloc(9 * 1024 * 1024 - 10), Buffer.from(`xx${bad}yy\0${good}\0`)]));
  assert.deepEqual(secretCandidates(bin).sort(), [good, bad].sort(), '跨分块边界也能找到');
  const fetchImpl = async (url, init) => {
    const secret = new URLSearchParams(init.body.toString()).get('client_secret');
    return new Response(JSON.stringify({ error: secret === good ? 'invalid_grant' : 'invalid_client' }), { status: 400 });
  };
  assert.equal(await probeClientSecret([bad, good], { fetchImpl }), good);
  assert.equal(await probeClientSecret([bad], { fetchImpl }), null);
});

test('paseo install / uninstall：直接起 agy、经包装脚本、没有提供方三种配置', () => {
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), 'cli.js');
  const cases = {
    direct: { command: ['/opt/agy', 'acp'], env: {} },
    wrapper: { command: ['/opt/wrapper', 'acp'], env: { MY_AGY_BIN: '/opt/agy', OTHER: '/opt/x' } },
    none: null,
  };
  for (const [name, provider] of Object.entries(cases)) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `agy-rotate-paseo-${name}-`));
    fs.mkdirSync(path.join(home, '.paseo'));
    const original = { version: 1, agents: { providers: { claude: { enabled: true }, ...(provider ? { antigravity: provider } : {}) } } };
    fs.writeFileSync(path.join(home, '.paseo', 'config.json'), `${JSON.stringify(original, null, 2)}\n`);
    const env = { HOME: home, PATH: '/usr/bin:/bin' };
    execFileSync(process.execPath, [cli, 'paseo', 'install'], { env, encoding: 'utf8' });
    const after = JSON.parse(fs.readFileSync(path.join(home, '.paseo', 'config.json'), 'utf8'));
    const p = after.agents.providers.antigravity;
    const link = path.join(home, '.local', 'bin', 'agy-rotate-acp');
    if (name === 'wrapper') {
      assert.equal(p.env.MY_AGY_BIN, link, '自动识别值为 agy 的环境变量');
      assert.equal(p.env.OTHER, '/opt/x');
      assert.equal(p.command[0], '/opt/wrapper');
      assert.equal(p.env.AGY_ROTATE_AGY_BIN, '/opt/agy', '记下真正的 agy 给启动器');
    } else {
      assert.equal(p.command[0], link);
    }
    assert.equal(p.env.AGY_ROTATE_NODE, process.execPath);
    assert.deepEqual(after.agents.providers.claude, { enabled: true }, '其他提供方不动');
    assert.ok(fs.readFileSync(path.join(home, '.paseo', 'config.json'), 'utf8').endsWith('}\n'), '保留末尾换行');
    execFileSync(process.execPath, [cli, 'paseo', 'uninstall'], { env, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.paseo', 'config.json'), 'utf8')), original, `${name}：卸载后恢复原样`);
  }
});

test('守护进程：config.listen 额外监听的地址与 127.0.0.1 同端口，API 同样要令牌', async t => {
  // Linux 默认整个 127/8 都可绑定（127.0.0.2 可用）；macOS 默认 lo0 只有 127.0.0.1，
  // 绑 127.0.0.2 会 EADDRNOTAVAIL（需 sudo ifconfig lo0 alias 127.0.0.2）。这种环境跳过而非失败。
  const extraBindable = await new Promise(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(0, '127.0.0.2', () => srv.close(() => resolve(true)));
  });
  if (!extraBindable) { t.skip('本系统回环口未配置 127.0.0.2（macOS 默认如此）；Linux 或加 lo0 alias 后覆盖'); return; }
  const { paths, store } = setup();
  await store.writeConfig({ listen: ['127.0.0.2', '0.0.0.0', 'evil host'] });
  assert.deepEqual(store.readConfig().listen, ['127.0.0.1', '127.0.0.2'], '拒绝 0.0.0.0 与非法值');
  const daemon = createDaemon({ paths, fetchImpl: fakeGoogle({}).fetchImpl, port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());
  for (const h of ['127.0.0.1', '127.0.0.2']) {
    assert.equal((await fetch(`http://${h}:${daemon.port}/api/health`)).status, 200);
    assert.equal((await fetch(`http://${h}:${daemon.port}/api/status`)).status, 401);
    assert.equal((await fetch(`http://${h}:${daemon.port}/api/status`, { headers: { 'x-agy-rotate-token': daemon.token } })).status, 200);
  }
});

test('upgradeProxies：旧版中间层的 Paseo 会话空闲时 reload；在跑的、刚活动过的、Paseo 刚更新的、新版的、非 Paseo 的不动', async () => {
  const env = setupAgents({});
  const old = new Date(Date.now() - 600_000).toISOString();
  const fresh = new Date().toISOString();
  await env.store.updateState(s => {
    s.agents = {
      idle: { email: 'a@x', pid: process.pid, proxy: true, paseo: true, lastTurnEndAt: old },
      recent: { email: 'a@x', pid: process.pid, proxy: true, paseo: true, lastTurnEndAt: fresh },
      recentAct: { email: 'a@x', pid: process.pid, proxy: true, paseo: true, lastTurnEndAt: old, lastActivityAt: fresh },
      paseoHot: { email: 'a@x', pid: process.pid, proxy: true, paseo: true, lastTurnEndAt: old },
      current: { email: 'a@x', pid: process.pid, proxy: true, paseo: true, lastTurnEndAt: old, proxyVersion: 999 },
      editor: { email: 'a@x', pid: process.pid, proxy: true, paseo: false, lastTurnEndAt: old },
    };
  });
  env.paseo.status = 'idle';
  env.paseo.updatedAt = { paseoHot: fresh, idle: old };
  const r = Object.fromEntries((await env.rotator.upgradeProxies()).map(x => [x.key, x.action]));
  assert.deepEqual(r, { idle: 'reloaded', recent: 'busy', recentAct: 'busy', paseoHot: 'busy', editor: 'manual' });
  assert.deepEqual(env.paseo.calls.filter(c => c[0] === 'reload'), [['reload', 'idle']]);
  assert.equal(env.store.readEvents(5)[0].type, 'proxy-upgrade');
  // 手动指定时不看空闲时长，但 Paseo 显示在跑就不动
  env.paseo.status = 'running';
  assert.deepEqual(await env.rotator.upgradeProxies({ only: 'recent' }), [{ key: 'recent', action: 'busy' }]);
  env.paseo.status = 'idle';
  assert.deepEqual(await env.rotator.upgradeProxies({ only: 'recent' }), [{ key: 'recent', action: 'reloaded' }]);
});

test('recoverAgent：旧版中间层的会话由守护进程接手（额度报错 + 剩 6% 视为用尽 → 改绑、reload、发继续）；新版的交给中间层', async () => {
  const { PROXY_VERSION } = await import('./acp-proxy.js');
  const env = setupAgents({ 'a@x': { gemini5h: 0.06 }, 'b@x': { gemini5h: 0.8 } });
  await addAccounts(env, ['a@x', 'b@x']);
  await env.store.writeConfig({ resumeMinGapSec: 0 });
  env.paseo.status = 'idle';
  await env.store.updateState(s => {
    s.agents = {
      old: { email: 'a@x', pid: process.pid, proxy: true, paseo: true, model: 'gemini-4-neon-low' },
      cur: { email: 'a@x', pid: process.pid, proxy: true, paseo: true, model: 'gemini-4-neon-low', proxyVersion: PROXY_VERSION },
    };
  });
  assert.equal((await env.rotator.recoverAgent('cur', { trigger: 'agy-log', quotaHint: true })).action, 'proxy-handles');
  assert.equal((await env.rotator.recoverAgent('old', { trigger: 'agy-log' })).action, 'not-exhausted', '没有额度报错时 6% 不算用尽');
  const r = await env.rotator.recoverAgent('old', { trigger: 'agy-log', quotaHint: true });
  assert.equal(r.action, 'resumed');
  assert.equal(r.to, 'b@x');
  assert.deepEqual(env.paseo.calls.filter(c => c[0] !== 'inspect').map(c => c.slice(0, 2)), [['reload', 'old'], ['send', 'old']]);
});

test('ensureShadow：保险箱有更新鲜的 access_token 时同步进影子目录，但不降级影子目录里更新的 token', async () => {
  const { ensureShadow, shadowDir } = await import('./shadow.js');
  const env = setupAgents({});
  await addAccounts(env, ['a@x']);
  const dir = shadowDir(env.paths, 'a@x');
  const oldTok = tokenFileFor('a@x', 'rt-a@x', 'old-access');
  oldTok.token.expiry = new Date(Date.now() - 3600_000).toISOString();
  const midTok = tokenFileFor('a@x', 'rt-a@x', 'mid-access');
  midTok.token.expiry = new Date(Date.now() + 1800_000).toISOString();
  const freshTok = tokenFileFor('a@x', 'rt-a@x', 'fresh-access');
  freshTok.token.expiry = new Date(Date.now() + 3600_000).toISOString();

  ensureShadow(env.paths, { email: 'a@x', tokenFile: oldTok });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'antigravity-oauth-token'), 'utf8')).token.access_token, 'old-access');

  // 保险箱刷新了更新的 token → 同步覆盖过期的影子 token
  ensureShadow(env.paths, { email: 'a@x', tokenFile: freshTok });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'antigravity-oauth-token'), 'utf8')).token.access_token, 'fresh-access');

  // 影子里的 token 比保险箱更新 → 保留影子里的，不降级
  ensureShadow(env.paths, { email: 'a@x', tokenFile: midTok });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'antigravity-oauth-token'), 'utf8')).token.access_token, 'fresh-access');
});

test('upgradeProxies：检测到 agy 后台子代理/子进程活动或已关闭会话时拒绝 reload；force 可强制', async () => {
  const env = setupAgents({});
  const old = new Date(Date.now() - 600_000).toISOString();
  let bgActive = true;
  env.rotator.inspectActivity = b => (b.agyPid === 4242 && bgActive
    ? { active: true, childPids: [9999], logActive: true, logLastAt: Date.now() - 5000, reason: 'agy 有 1 个运行中的子进程' }
    : { active: false, childPids: [], logActive: false, logLastAt: null, reason: '' });
  await env.store.updateState(s => {
    s.agents = {
      subagent: { email: 'a@x', pid: process.pid, agyPid: 4242, proxy: true, paseo: true, lastTurnEndAt: old },
      closedSess: { email: 'a@x', pid: process.pid, agyPid: 4243, proxy: true, paseo: true, lastTurnEndAt: old },
    };
  });
  env.paseo.inspect = async id => ({ Status: id === 'closedSess' ? 'closed' : 'idle', UpdatedAt: old });
  const r = await env.rotator.upgradeProxies();
  assert.deepEqual(r.map(x => [x.key, x.action]), [['subagent', 'bg-active'], ['closedSess', 'closed']]);
  assert.equal(env.paseo.calls.filter(c => c[0] === 'reload').length, 0);
  // 手动点击升级默认同样受保护，防止误杀后台子代理
  const manual = await env.rotator.upgradeProxies({ only: 'subagent' });
  assert.equal(manual[0].action, 'bg-active');
  assert.match(manual[0].detail, /子进程/);
  // 用户明确确认 force 后才允许 reload
  const forced = await env.rotator.upgradeProxies({ only: 'subagent', force: true });
  assert.equal(forced[0].action, 'reloaded');
});

test('agyLogActivity：识别子代理真实模型/工具日志，忽略空闲心跳 fetchAvailableModels/loadCodeAssist', () => {
  const paths = tempPaths();
  const logDir = path.join(paths.shadowRoot, 'a_x', 'log');
  fs.mkdirSync(logDir, { recursive: true });
  const now = new Date(2026, 10, 23, 2, 10, 0).getTime();
  const idleLog = path.join(logDir, 'acp-server-20261123-1001.log');
  fs.writeFileSync(idleLog, [
    'I1123 02:09:30.100000 100 http_helpers.go:760] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
    'I1123 02:09:31.100000 100 http_helpers.go:760] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
  ].join('\n'));
  assert.equal(agyLogActivity(paths, 'a@x', 1001, { now, windowMs: 300_000 }).active, false);

  const busyLog = path.join(logDir, 'acp-server-20261123-1002.log');
  fs.writeFileSync(busyLog, [
    'I1123 02:08:50.100000 100 runner.go:957] Monitor agy_tool_safety FINISHED: triggered=false, reason="allowed_tool"',
    'I1123 02:09:10.500000 100 http_helpers.go:760] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
  ].join('\n'));
  const act = agyLogActivity(paths, 'a@x', 1002, { now, windowMs: 300_000 });
  assert.equal(act.active, true);
  assert.equal(parseGlogTime('I1123 02:09:10.500000', now), new Date(2026, 10, 23, 2, 9, 10, 500).getTime());
});

test('守护进程：runTick 不 reload 旧版会话（自动升级走单独的定时器）；PUT /api/config 允许保存重试与升级设置', async t => {
  const paths = tempPaths();
  const store = new Store(paths);
  const fetchImpl = fakeGoogle({ quotas: { 'a@x': { gemini5h: 0.9 } } });
  const reloaded = [];
  const fakePaseo = { available: true, ls: async () => [], inspect: async () => ({ Status: 'idle', UpdatedAt: new Date(Date.now() - 900_000).toISOString() }), reload: async id => { reloaded.push(id); }, send: async () => {} };
  const daemon = createDaemon({ paths, fetchImpl, port: 0, host: '127.0.0.1', paseo: fakePaseo });
  await daemon.start();
  t.after(() => daemon.stop());
  await store.updateState(s => {
    s.agents = { old1: { email: 'a@x', pid: process.pid, proxy: true, paseo: true, proxyVersion: 1, lastTurnEndAt: new Date(Date.now() - 900_000).toISOString() } };
  });
  await daemon.runTick('manual');
  assert.deepEqual(reloaded, [], 'runTick 不 reload 会话');
  assert.equal(store.readConfig().proxyAutoUpgrade, true, '自动升级默认开');
  const res = await fetch(`http://127.0.0.1:${daemon.port}/api/config`, {
    method: 'PUT',
    headers: { 'x-agy-rotate-token': daemon.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxRetriesPerTurn: 3, retryDelaySec: 15, retryPrompt: 'retry now', proxyAutoUpgrade: false }),
  });
  assert.equal(res.status, 200);
  const saved = await res.json();
  assert.equal(saved.maxRetriesPerTurn, 3);
  assert.equal(saved.retryDelaySec, 15);
  assert.equal(saved.retryPrompt, 'retry now');
  assert.equal(saved.proxyAutoUpgrade, false);
});

test('recoverAgent：中间层进程已死且 turn_failed 为断链错误时，守护进程接手 reload + 发送重试提示（不误判 proxy-handles）', async () => {
  const { PROXY_VERSION } = await import('./acp-proxy.js');
  const env = setupAgents({ 'a@x': { gemini5h: 0.9 } });
  await addAccounts(env, ['a@x']);
  await env.store.writeConfig({ resumeMinGapSec: 0, retryPrompt: 'retry-after-dead-proxy' });
  env.paseo.status = 'idle';
  await env.store.updateState(s => {
    s.agents = {
      dead: { email: 'a@x', pid: 999999, proxy: true, paseo: true, model: 'gemini-4-neon-low', proxyVersion: PROXY_VERSION },
      live: { email: 'a@x', pid: process.pid, proxy: true, paseo: true, model: 'gemini-4-neon-low', proxyVersion: PROXY_VERSION },
    };
  });
  assert.equal((await env.rotator.recoverAgent('live', { trigger: 'paseo-turn-failed', deadTransport: true })).action, 'proxy-handles', '进程仍存活时仍交由中间层处理');
  assert.equal((await env.rotator.recoverAgent('dead', { trigger: 'paseo-turn-failed', deadTransport: false })).action, 'not-exhausted', '非断链错误且有额度时不乱 reload');
  const r = await env.rotator.recoverAgent('dead', { trigger: 'paseo-turn-failed', deadTransport: true });
  assert.equal(r.action, 'resumed');
  assert.deepEqual(env.paseo.calls.filter(c => c[0] !== 'inspect'), [['reload', 'dead'], ['send', 'dead', 'retry-after-dead-proxy']]);
});

test('accessToken invalid_grant：只记录一次 invalid 事件，不重复刷屏', async () => {
  const { store, rotator, writeAgy } = setup({ invalid: new Set(['a@x']) });
  writeAgy(tokenFileFor('a@x'));
  await rotator.syncTokenFile();
  await assert.rejects(() => rotator.accessToken('a@x', { forceRefresh: true }));
  await assert.rejects(() => rotator.accessToken('a@x', { forceRefresh: true }));
  const invalidEvents = store.readEvents(20).filter(e => e.type === 'invalid');
  assert.equal(invalidEvents.length, 1);
});

test('google.js：遇到瞬时网络错误或 503 自动短退避重试，400 invalid_grant 不重试', async () => {
  const google = await import('./google.js');
  let n = 0;
  const flakyFetch = async () => {
    n += 1;
    if (n === 1) throw Object.assign(new Error('reset'), { cause: { code: 'ECONNRESET' } });
    if (n === 2) return new Response('bad gateway', { status: 502 });
    return new Response(JSON.stringify({ groups: [] }), { status: 200 });
  };
  const ok = await google.quotaSummary('at', 'proj', { fetchImpl: flakyFetch });
  assert.deepEqual(ok, { groups: [] });
  assert.equal(n, 3);

  let badCalls = 0;
  const badFetch = async () => {
    badCalls += 1;
    return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  };
  await assert.rejects(() => google.refreshAccessToken('rt', { fetchImpl: badFetch, clientSecret: 's' }), /invalid_grant/);
  assert.equal(badCalls, 1, '400 invalid_grant 绝不重试');
});

test('accountUnusable：账号已停用或凭证失效直接返回 true（不发网络请求）', async () => {
  const { store, rotator, google, writeAgy } = setup();
  writeAgy(tokenFileFor('a@x'));
  await rotator.syncTokenFile();
  const before = google.calls.length;
  await rotator.setDisabled('a@x', true);
  assert.equal(await rotator.accountUnusable('a@x'), true);
  assert.equal(google.calls.length, before, '已停用账号直接判不可用，不查 Google');
  await rotator.setDisabled('a@x', false);
  await store.updateState(s => { s.meta['a@x'] = { invalid: { at: new Date().toISOString(), reason: 'revoked' } }; });
  assert.equal(await rotator.accountUnusable('a@x'), true);
  assert.equal(google.calls.length, before, '凭证失效账号直接判不可用，不查 Google');
});

test('守护进程 withPaseoInfo：paseo ls 超过 200 条截断掉出时，按 ID inspect 补全会话名与模型', async t => {
  const paths = tempPaths();
  const store = new Store(paths);
  const inspected = [];
  const fakePaseo = {
    available: true,
    ls: async () => [{ id: 'in-ls', name: '列表里有的会话', status: 'idle', provider: 'antigravity/gemini-4-neon-xhigh' }],
    inspect: async id => {
      inspected.push(id);
      if (id === 'dropped-id') return { Id: id, Name: '掉出 200 上限的会话', Status: 'idle', Model: 'gemini-4-neon', Thinking: 'xhigh', Archived: false };
      return { error: { code: 'INSPECT_FAILED', message: 'not found' } };
    },
    reload: async () => {},
    send: async () => {},
  };
  const daemon = createDaemon({ paths, fetchImpl: fakeGoogle({}).fetchImpl, port: 0, host: '127.0.0.1', paseo: fakePaseo });
  await daemon.start();
  t.after(() => daemon.stop());
  await store.updateState(s => {
    s.agents = {
      'in-ls': { email: 'a@x', pid: process.pid, proxy: true, paseo: true },
      'dropped-id': { email: 'a@x', pid: process.pid, proxy: true, paseo: true },
    };
  });
  const res = await fetch(`http://127.0.0.1:${daemon.port}/api/status`, { headers: { 'x-agy-rotate-token': daemon.token } });
  const body = await res.json();
  const dropped = body.agents.find(a => a.id === 'dropped-id');
  assert.equal(dropped.paseoInfo?.name, '掉出 200 上限的会话');
  assert.equal(dropped.paseoInfo?.model, 'gemini-4-neon-xhigh');
  assert.deepEqual(inspected, ['dropped-id']);
});

test('Store.withLock：持锁进程死亡（ESRCH）时 >1s 立即回收，释放时校验 owner 不误删他人的锁', async () => {
  const paths = tempPaths();
  const store = new Store(paths);
  fs.mkdirSync(paths.lockDir, { recursive: true });
  fs.writeFileSync(path.join(paths.lockDir, 'owner'), '999999:dead-token');
  const old = new Date(Date.now() - 2500);
  fs.utimesSync(paths.lockDir, old, old);
  const t0 = Date.now();
  const got = await store.withLock(() => 'acquired');
  assert.equal(got, 'acquired');
  assert.ok(Date.now() - t0 < 2000, '死进程残留锁应立即回收，不等 30s');
  assert.equal(fs.existsSync(paths.lockDir), false);

  // 锁被外部接管后，旧持锁者退出时不能误删新持锁者的锁
  await store.withLock(() => {
    fs.writeFileSync(path.join(paths.lockDir, 'owner'), `${process.pid}:newer-holder`);
  });
  assert.equal(fs.existsSync(paths.lockDir), true, 'owner 不匹配时不得删除他人的锁');
  fs.rmSync(paths.lockDir, { recursive: true, force: true });
});

test('syncShadows 去抖：同账号多进程相隔几秒刷新不重复写库；accessToken 刷新时顺带同步到已有影子目录', async () => {
  const { shadowDir } = await import('./shadow.js');
  const env = setupAgents({});
  await addAccounts(env, ['a@x']);
  await env.rotator.assignAgent({ agentId: 'agent-1', pid: process.pid });
  const tokPath = path.join(shadowDir(env.paths, 'a@x'), 'antigravity-oauth-token');
  // 先刷新一次拿到有效 1h 的新 token，确认同步到影子目录
  const at = await env.rotator.accessToken('a@x', { forceRefresh: true });
  assert.equal(JSON.parse(fs.readFileSync(tokPath, 'utf8')).token.access_token, at);
  // 影子里的 token 仅比保险箱新 15s（且保险箱还有 >50m 有效期）：不重复写库
  const slight = JSON.parse(fs.readFileSync(tokPath, 'utf8'));
  slight.token.expiry = new Date(Date.parse(slight.token.expiry) + 15_000).toISOString();
  slight.token.access_token = 'tiny-bump';
  fs.writeFileSync(tokPath, JSON.stringify(slight));
  assert.equal(await env.rotator.syncShadows(), 0, '差距 <60s 且保险箱充裕时跳过重复同步');
  // 差距 >60s 时正常同步
  slight.token.expiry = new Date(Date.parse(slight.token.expiry) + 120_000).toISOString();
  slight.token.access_token = 'real-refresh';
  fs.writeFileSync(tokPath, JSON.stringify(slight));
  assert.equal(await env.rotator.syncShadows(), 1);
  assert.equal(env.store.getAccount('a@x').access.token, 'real-refresh');
});

test('守护进程 Swarm API：/api/status 关联蜂群、/api/swarms、/api/swarms/:id 与成员轨迹', async t => {
  const paths = tempPaths();
  const store = new Store(paths);
  const swarmId = '0ebd46c1-c091-470c-bc6e-805e0ef50328';
  const workerCid = '9fbff467-1111-2222-3333-444444444444';
  const sdir = path.join(paths.agyDir, 'brain', swarmId, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, 'swarm.json'), JSON.stringify({ version: 1, backend: 'local', swarm_id: swarmId, created_at: new Date().toISOString() }));
  fs.writeFileSync(path.join(sdir, 'members.json'), JSON.stringify({
    title: 'API 测试蜂群',
    members: {
      coordinator: { conversation_id: swarmId, role: 'coordinator', phase: 'RUNNING', wake_mode: 'working', applied_model: 'gemini-4-neon-xhigh', workspace_mode: 'inherit', last_read_seq: 1, killed: false },
      worker1: { conversation_id: workerCid, role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', applied_model: 'gemini-4-neon-xhigh', workspace_mode: 'share', workspace: '/tmp/wt/w1', last_read_seq: 1, killed: false },
    },
  }));
  fs.writeFileSync(path.join(sdir, 'board.jsonl'), `${JSON.stringify({ seq: 1, agent: 'coordinator', text: '@worker1 启动测试', time: '2026-11-23 22:00:00', kind: 'brief' })}\n`);
  const tdir = path.join(paths.agyDir, 'brain', workerCid, '.system_generated', 'logs');
  fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(path.join(tdir, 'transcript.jsonl'), `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), model: 'gemini-4-neon-xhigh', input_tokens: 100, cache_read_tokens: 400, output_tokens: 50, thinking: 'working', tool_calls: [{ name: 'read_board', args: { seqs: '[1]' } }] })}\n`);

  await store.updateState(s => {
    s.agents = { 'paseo-swarm-1': { email: 'a@x', pid: process.pid, proxy: true, paseo: true, cwd: '/repo/demo' } };
  });
  store.appendRequest({ key: 'paseo-swarm-1', acpSession: swarmId, account: 'a@x', model: 'gemini-4-neon-xhigh', outcome: 'ok', at: new Date().toISOString() });

  const fakePaseo = {
    available: true,
    ls: async () => [{ id: 'paseo-swarm-1', name: '蜂群主会话', status: 'idle', provider: 'antigravity/gemini-4-neon-xhigh' }],
    inspect: async () => ({ error: { code: 'NOT_FOUND' } }),
    reload: async () => {},
    send: async () => {},
  };
  const daemon = createDaemon({ paths, fetchImpl: fakeGoogle({}).fetchImpl, port: 0, host: '127.0.0.1', paseo: fakePaseo });
  await daemon.start();
  t.after(() => daemon.stop());
  const hdr = { 'x-agy-rotate-token': daemon.token };

  const status = await (await fetch(`http://127.0.0.1:${daemon.port}/api/status`, { headers: hdr })).json();
  assert.equal(status.swarms.total, 1);
  assert.equal(status.swarms.running, 1);
  assert.equal(status.swarms.byKey['paseo-swarm-1']?.id, swarmId);

  const list = await (await fetch(`http://127.0.0.1:${daemon.port}/api/swarms`, { headers: hdr })).json();
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].session?.name, '蜂群主会话');

  const detail = await (await fetch(`http://127.0.0.1:${daemon.port}/api/swarms/${swarmId}`, { headers: hdr })).json();
  assert.equal(detail.members.length, 2);
  assert.equal(detail.board.length, 1);

  const trace = await (await fetch(`http://127.0.0.1:${daemon.port}/api/swarms/${swarmId}/members/worker1/transcript?limit=20`, { headers: hdr })).json();
  assert.equal(trace.totalSteps, 1);
  assert.equal(trace.steps[0].toolCalls[0].name, 'read_board');

  const bad = await fetch(`http://127.0.0.1:${daemon.port}/api/swarms/..bad`, { headers: hdr });
  assert.equal(bad.status, 400);
});

test('accessToken：多进程共享影子目录新 token、带 rejectedToken 跳过被拒 token 且并发刷新单飞去重', async () => {
  const { shadowDir } = await import('./shadow.js');
  let refreshCalls = 0;
  const baseGoogle = fakeGoogle({});
  const fetchImpl = async (url, init) => {
    if (String(url).includes('oauth2.googleapis.com/token')) {
      refreshCalls += 1;
      await new Promise(r => setTimeout(r, 40));
      return new Response(JSON.stringify({ access_token: `fresh-${refreshCalls}`, expires_in: 3600 }), { status: 200 });
    }
    return baseGoogle.fetchImpl(url, init);
  };
  const paths = tempPaths();
  const store = new Store(paths);
  fs.mkdirSync(path.join(paths.agyDir, 'conversations'), { recursive: true });
  const rotator = new Rotator({ store, fetchImpl });
  const writeAgy = data => fs.writeFileSync(paths.tokenFile, JSON.stringify(data));
  const env = { paths, store, rotator, writeAgy };
  await addAccounts(env, ['a@x']);
  await env.rotator.assignAgent({ agentId: 'agent-1', pid: process.pid });

  // 模拟另一进程刚刚往影子目录写入了更新鲜的 token
  const tokPath = path.join(shadowDir(env.paths, 'a@x'), 'antigravity-oauth-token');
  const shadowTok = JSON.parse(fs.readFileSync(tokPath, 'utf8'));
  shadowTok.token.access_token = 'shadow-newer-tok';
  shadowTok.token.expiry = new Date(Date.now() + 50 * 60_000).toISOString();
  fs.writeFileSync(tokPath, JSON.stringify(shadowTok));

  assert.equal(await env.rotator.accessToken('a@x'), 'shadow-newer-tok', '未过期时直接采用影子目录里更新鲜的 token');
  assert.equal(refreshCalls, 0);

  // 带 rejectedToken（上一个旧 token 被拒），若影子目录已有更新鲜的不同 token，直接复用不重复打 Google
  assert.equal(await env.rotator.accessToken('a@x', { forceRefresh: true, rejectedToken: 'old-rejected' }), 'shadow-newer-tok');
  assert.equal(refreshCalls, 0);

  // 若最新鲜的 token 也被拒（rejectedToken === 'shadow-newer-tok'），不回退旧缓存，并发 3 个请求单飞只刷新 1 次
  const results = await Promise.all([
    env.rotator.accessToken('a@x', { forceRefresh: true, rejectedToken: 'shadow-newer-tok' }),
    env.rotator.accessToken('a@x', { forceRefresh: true, rejectedToken: 'shadow-newer-tok' }),
    env.rotator.accessToken('a@x', { forceRefresh: true, rejectedToken: 'shadow-newer-tok' }),
  ]);
  assert.deepEqual(results, ['fresh-1', 'fresh-1', 'fresh-1']);
  assert.equal(refreshCalls, 1, '同进程并发刷新合并为单次 OAuth 请求');
});

test('守护进程自动更新 API：/api/status 暴露版本与更新状态、/api/update/check|apply 与 PUT /api/config', async t => {
  const paths = tempPaths();
  let restarted = 0;
  let remoteVer = '0.3.1';
  const fakeUpdater = {
    readPackageMeta: () => ({ name: 'agy-rotate', version: '0.3.0' }),
    detectInstallMode: () => ({ mode: 'git' }),
    checkUpdate: async () => ({
      mode: 'git',
      packageName: 'agy-rotate',
      currentVersion: '0.3.0',
      latestVersion: remoteVer,
      currentCommit: 'aaaa111',
      latestCommit: 'bbbb222',
      branch: 'main',
      defaultBranch: 'main',
      behind: remoteVer !== '0.3.0' ? 1 : 0,
      updateAvailable: remoteVer !== '0.3.0',
      canAutoApply: remoteVer !== '0.3.0',
      blockReason: '',
      checkedAt: new Date().toISOString(),
    }),
    applyUpdate: async () => ({
      action: 'updated',
      mode: 'git',
      packageName: 'agy-rotate',
      fromVersion: '0.3.0',
      toVersion: remoteVer,
      fromCommit: 'aaaa111',
      toCommit: 'bbbb222',
      updatedAt: new Date().toISOString(),
      restarted: false,
    }),
    scheduleDaemonRestart: () => { restarted += 1; },
  };
  const daemon = createDaemon({ paths, fetchImpl: fakeGoogle({}).fetchImpl, port: 0, host: '127.0.0.1', updater: fakeUpdater });
  await daemon.start();
  t.after(() => daemon.stop());
  const hdr = { 'x-agy-rotate-token': daemon.token, 'Content-Type': 'application/json' };

  // PUT /api/config 允许保存自动更新配置
  const cfgRes = await fetch(`http://127.0.0.1:${daemon.port}/api/config`, {
    method: 'PUT',
    headers: hdr,
    body: JSON.stringify({ autoUpdate: false, updateCheckIntervalSec: 1800 }),
  });
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.equal(cfg.autoUpdate, false);
  assert.equal(cfg.updateCheckIntervalSec, 1800);

  // POST /api/update/check 检查到新版本
  const chk = await (await fetch(`http://127.0.0.1:${daemon.port}/api/update/check`, { method: 'POST', headers: hdr })).json();
  assert.equal(chk.action, 'update-available');
  assert.equal(chk.latestVersion, '0.3.1');

  const st1 = await (await fetch(`http://127.0.0.1:${daemon.port}/api/status`, { headers: hdr })).json();
  assert.equal(st1.version, '0.3.0');
  assert.equal(st1.update.updateAvailable, true);
  assert.equal(st1.update.latestVersion, '0.3.1');

  // POST /api/update/apply 触发更新、记录事件并调度重启
  const applied = await (await fetch(`http://127.0.0.1:${daemon.port}/api/update/apply`, { method: 'POST', headers: hdr })).json();
  assert.equal(applied.action, 'updated');
  assert.equal(applied.toVersion, '0.3.1');
  assert.equal(applied.restarting, true);
  assert.equal(restarted, 1);
  assert.equal(daemon.store.readEvents(5)[0].type, 'update');
});

test('守护进程 POST /api/agents/migrate 与 tick 自动清理失效账号上的旧绑定', async t => {
  const { paths, store, rotator, writeAgy, google } = setup({ quotas: { 'a@x': { gemini5h: 0.9 }, 'b@x': { gemini5h: 0.8 } }, invalid: new Set(['c@x']) });
  for (const e of ['a@x', 'b@x', 'c@x']) {
    writeAgy(tokenFileFor(e));
    await rotator.syncTokenFile();
  }
  await rotator.activate('a@x');
  await store.updateState(s => {
    s.meta['c@x'] = { invalid: { at: new Date().toISOString(), reason: 'HTTP 400 invalid_grant' } };
    s.agents = {
      'sess-b': { email: 'b@x', pid: process.pid, proxy: true, paseo: true },
      'sess-c': { email: 'c@x', pid: process.pid, proxy: true, paseo: true },
    };
  });
  // tick 时自动把绑在失效账号 c@x 上的会话救回健康的当前账号 a@x，但不动健康账号 b@x（若 spread）
  await store.writeConfig({ assignMode: 'spread' });
  await rotator.tick({ trigger: 'timer' });
  assert.equal(store.readState().agents['sess-c'].email, 'a@x');
  assert.equal(store.readState().agents['sess-c'].pendingSwitchFrom, 'c@x');
  assert.equal(store.readState().agents['sess-b'].email, 'b@x');

  // 通过 HTTP POST /api/agents/migrate 一键把 b@x 上的会话也切到当前账号 a@x
  const daemon = createDaemon({ paths, fetchImpl: google.fetchImpl, port: 0, host: '127.0.0.1' });
  await daemon.start();
  t.after(() => daemon.stop());
  const res = await fetch(`http://127.0.0.1:${daemon.port}/api/agents/migrate`, {
    method: 'POST',
    headers: { 'x-agy-rotate-token': daemon.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: 'a@x', from: 'b@x' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.migrated, 1);
  assert.equal(body.migratedLive, 1);
  assert.equal(store.readState().agents['sess-b'].email, 'a@x');
  assert.equal(store.readState().agents['sess-b'].pendingSwitchFrom, 'b@x');
});

test('checkAccount：额度窗口构成变化时当场重查套餐与模型目录，记套餐变化事件；巡检把跑不了该模型的会话迁走', async () => {
  const tiers = { 'a@x': { paidTier: 'Google AI Ultra' } };
  const quotas = {};
  const env = setupAgents(quotas);
  env.rotator.fetchImpl = fakeGoogle({ quotas, tiers }).fetchImpl;
  await addAccounts(env, ['a@x', 'b@x']);
  // 这里测模型目录，放开 Starter 调度（默认不调度见下一个用例）
  await env.store.writeConfig({ assignMode: 'spread', spreadAccounts: ['a@x', 'b@x'], scheduleStarter: true });
  await env.rotator.checkAccount('a@x');
  await env.rotator.checkAccount('b@x');
  let meta = env.store.readState().meta['a@x'];
  assert.equal(meta.paidTier, 'Google AI Ultra');
  assert.deepEqual(meta.models.disabled, [], '首次查询顺带拉了模型目录');
  await env.store.updateState(s => {
    s.agents ??= {};
    s.agents['neon-1'] = { email: 'a@x', pid: process.pid, proxy: true, model: 'gemini-4-neon-xhigh', startedAt: new Date().toISOString() };
    s.agents['hydro-1'] = { email: 'a@x', pid: process.pid, proxy: true, model: 'gemini-4-hydrogen-high', startedAt: new Date().toISOString() };
  });
  // Ultra 到期：套餐只剩 Starter Quota，gemini 少了 5h 窗口，neon 被禁用；每日重查套餐还没到
  tiers['a@x'] = { paidTier: 'Antigravity Starter Quota', disabled: ['gemini-4-neon-xhigh'] };
  quotas['a@x'] = { drop5h: true };
  await env.rotator.checkAccount('a@x');
  meta = env.store.readState().meta['a@x'];
  assert.equal(meta.paidTier, 'Antigravity Starter Quota');
  assert.deepEqual(meta.models.disabled, ['gemini-4-neon-xhigh']);
  assert.ok(env.store.readEvents().some(e => e.type === 'tier-change' && /Google AI Ultra → Antigravity Starter Quota/.test(e.message)));
  assert.equal(await env.rotator.accountUnusable('a@x', { model: 'gemini-4-neon-xhigh' }), true);
  assert.equal(await env.rotator.accountUnusable('a@x', { model: 'gemini-4-hydrogen-high' }), false);
  // 巡检：a 仍是可用的当前账号，但 neon 会话要迁到 b；hydrogen 会话留在 a
  await env.rotator.tick();
  const agents = env.store.readState().agents;
  assert.equal(agents['neon-1'].email, 'b@x');
  assert.equal(agents['neon-1'].pendingSwitchFrom, 'a@x', '在线中间层下一轮开始前换号');
  assert.equal(agents['hydro-1'].email, 'a@x');
});

test('spread 模式停用当前账号再切号：挂在它上面的会话按负载均衡分到池里，不全压到新的当前账号', async () => {
  const env = setupAgents({});
  await addAccounts(env, ['a@x', 'b@x', 'c@x']);
  await env.store.writeConfig({ assignMode: 'spread', spreadAccounts: ['a@x', 'b@x', 'c@x'], spreadMaxAccounts: 3, rampHours: 0 });
  await env.store.updateState(s => {
    s.agents ??= {};
    for (let i = 0; i < 6; i += 1) s.agents[`s-${i}`] = { email: 'a@x', pid: process.pid, proxy: true, model: 'gemini-x', startedAt: new Date().toISOString() };
  });
  await env.rotator.setDisabled('a@x', true);
  const r = await env.rotator.activate('b@x', { reason: '命令行手动切换' });
  assert.equal(r.migrated, 6);
  const per = {};
  for (const b of Object.values(env.store.readState().agents)) per[b.email] = (per[b.email] || 0) + 1;
  assert.deepEqual(per, { 'b@x': 3, 'c@x': 3 });
  assert.match(env.store.readEvents().find(e => e.type === 'switch').message, /均衡改绑到 /);
});

test('checkAccount：降级发生在窗口构成变化检测之外时，首次拉到禁用模型也会补查套餐并记事件', async () => {
  const tiers = { 'a@x': { paidTier: 'Google AI Ultra' } };
  const env = setupAgents({});
  env.rotator.fetchImpl = fakeGoogle({ tiers }).fetchImpl;
  await addAccounts(env, ['a@x']);
  await env.rotator.checkAccount('a@x');
  // 模拟旧版本留下的状态：套餐还记着 Ultra，没有模型目录
  await env.store.updateState(s => { delete s.meta['a@x'].models; });
  tiers['a@x'] = { paidTier: 'Antigravity Starter Quota', disabled: ['gemini-x'] };
  await env.rotator.checkAccount('a@x');
  const meta = env.store.readState().meta['a@x'];
  assert.equal(meta.paidTier, 'Antigravity Starter Quota');
  assert.deepEqual(meta.models.disabled, ['gemini-x']);
  assert.ok(env.store.readEvents().some(e => e.type === 'tier-change'));
});

test('reassertQuotaHolds：旧版中间层清掉的冷却按未到期的硬限流补回，没有要补的不写盘', async () => {
  const env = setupAgents({});
  await addAccounts(env, ['a@x']);
  const until = new Date(Date.now() + 3600_000).toISOString();
  await env.store.updateState(s => { s.meta['a@x'].quotaHolds = { gemini: { until, at: new Date().toISOString(), detail: 'Resets in 1h' } }; s.meta['a@x'].groupCooldowns = {}; });
  assert.equal(await env.rotator.reassertQuotaHolds(), 1);
  assert.equal(env.store.readState().meta['a@x'].groupCooldowns.gemini.until, until);
  assert.equal(await env.rotator.reassertQuotaHolds(), 0);
});

test('fill 模式自动轮换：优先换到在线会话的模型都能跑的账号', async () => {
  const quotas = { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.9 }, 'c@x': { gemini5h: 0.5 } };
  const env = setupAgents(quotas);
  await addAccounts(env, ['a@x', 'b@x', 'c@x']);
  await env.store.updateState(s => {
    s.agents ??= {};
    s.agents['neon-1'] = { email: 'a@x', pid: process.pid, proxy: true, model: 'gemini-4-neon-xhigh' };
    // b 额度最多但套餐里没有 neon
    s.meta['b@x'] = { ...s.meta['b@x'], models: { enabled: [], disabled: ['gemini-4-neon'], checkedAt: new Date().toISOString() } };
  });
  const r = await env.rotator.tick();
  assert.equal(r.action, 'switch');
  assert.equal(env.store.readState().active, 'c@x');
});

test('Starter Quota 账号默认不参与调度：自动轮换跳过、已绑定的会话迁走，放开后恢复参与', async () => {
  const tiers = { 'b@x': { paidTier: 'Antigravity Starter Quota' } };
  const quotas = { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.95 }, 'c@x': { gemini5h: 0.5 } };
  const env = setupAgents(quotas);
  env.rotator.fetchImpl = fakeGoogle({ quotas, tiers }).fetchImpl;
  await addAccounts(env, ['a@x', 'b@x', 'c@x']);
  for (const e of ['a@x', 'b@x', 'c@x']) await env.rotator.checkAccount(e);
  assert.equal((await env.rotator.tick()).action, 'switch');
  assert.equal(env.store.readState().active, 'c@x', '额度最多的 b 是 Starter，跳过');
  await env.store.writeConfig({ assignMode: 'spread', spreadAccounts: ['b@x', 'c@x'] });
  await env.store.updateState(s => { s.agents ??= {}; s.agents['s-1'] = { email: 'b@x', pid: process.pid, proxy: true, model: 'gemini-x' }; });
  await env.rotator.tick();
  assert.equal(env.store.readState().agents['s-1'].email, 'c@x', '绑在 Starter 上的会话迁走');
  await env.store.writeConfig({ scheduleStarter: true });
  assert.equal(await env.rotator.accountUnusable('b@x'), false, '放开后参与调度');
});

test('reportOutcome：出网链路故障（代理 502 / CONNECT 断开）不计入账号网络失败，不触发冷却', async () => {
  const env = setupAgents({});
  await addAccounts(env, ['a@x', 'b@x']);
  for (let i = 0; i < 6; i += 1) {
    const r = await env.rotator.reportOutcome('a@x', { ok: false, status: 0, error: 'proxy closed connection during CONNECT', model: 'gemini-x' });
    assert.equal(r.action, 'egress');
  }
  assert.equal((await env.rotator.reportOutcome('a@x', { ok: false, message: '⚠ UNAVAILABLE (code 503): ccpa-proxy upstream error: proxy CONNECT failed: HTTP/1.1 502 Bad Gateway' })).action, 'egress');
  const meta = env.store.readState().meta['a@x'];
  assert.ok(!meta.groupCooldowns?.gemini && !meta.cooldown, '没有冷却');
  assert.ok(!Object.keys(meta.failureBursts || {}).length, '没有累计网络失败');
});

test('clearEgressCooldowns：清掉旧版中间层因出网故障设的网络冷却，保留真实网络冷却', async () => {
  const env = setupAgents({});
  await addAccounts(env, ['a@x', 'b@x']);
  const until = new Date(Date.now() + 60_000).toISOString();
  await env.store.updateState(s => {
    s.meta['a@x'].cooldown = { until, kind: 'network', reason: '连续网络错误', detail: 'proxy closed connection during CONNECT' };
    s.meta['b@x'].cooldown = { until, kind: 'network', reason: '连续网络错误', detail: 'read ECONNRESET' };
  });
  assert.deepEqual(await env.rotator.clearEgressCooldowns(), ['a@x']);
  assert.equal(env.store.readState().meta['a@x'].cooldown, undefined);
  assert.ok(env.store.readState().meta['b@x'].cooldown);
  assert.deepEqual(await env.rotator.clearEgressCooldowns(), []);
});

test('refreshAll：默认只刷新健康账号（跳过停用 / 封禁 / 凭证失效 / 需要验证 / Starter），scope=all 刷新全部', async () => {
  const tiers = { 'e@x': { paidTier: 'Antigravity Starter Quota' } };
  const env = setupAgents({});
  env.rotator.fetchImpl = fakeGoogle({ tiers }).fetchImpl;
  await addAccounts(env, ['a@x', 'b@x', 'c@x', 'd@x', 'e@x', 'f@x']);
  await env.rotator.checkAccount('e@x');
  await env.rotator.setDisabled('b@x', true);
  await env.store.updateState(s => {
    s.meta['c@x'].suspended = { at: new Date().toISOString(), message: 'TOS_VIOLATION' };
    s.meta['d@x'].invalid = { at: new Date().toISOString(), reason: 'invalid_grant' };
    s.meta['f@x'].groupCooldowns = { gemini: { until: new Date(Date.now() + 3600_000).toISOString(), kind: 'quota_exhausted' } };
  });
  env.rotator.checkAccount = async () => ({});
  const r = await env.rotator.refreshAll();
  assert.deepEqual(r.filter(x => x.ok).map(x => x.email), ['a@x', 'f@x'], '冷却中的健康账号照常刷新');
  assert.deepEqual(Object.fromEntries(r.filter(x => x.skipped).map(x => [x.email, x.skipped])), { 'b@x': '已停用', 'c@x': 'ToS 封禁', 'd@x': '凭证失效', 'e@x': 'Starter 不调度' });
  const all = await env.rotator.refreshAll({ scope: 'all' });
  assert.equal(all.filter(x => x.ok).length, 6);
});

test('checkAccount：只写回本次真正查过的字段，查询期间别处写入的套餐不被旧值覆盖', async () => {
  const env = setupAgents({});
  const base = fakeGoogle({}).fetchImpl;
  let hook = null;
  env.rotator.fetchImpl = async (url, init) => {
    if (hook && url.endsWith(':retrieveUserQuotaSummary')) await hook();
    return base(url, init);
  };
  await addAccounts(env, ['a@x']);
  await env.rotator.checkAccount('a@x');
  assert.equal(env.store.readState().meta['a@x'].paidTier, 'Google AI Pro');
  // 第二次查询不重查套餐（一天一次）；查询中途另一个进程写入了新套餐
  hook = () => env.store.updateState(s => { s.meta['a@x'].paidTier = 'Google AI Ultra'; });
  await env.rotator.checkAccount('a@x');
  assert.equal(env.store.readState().meta['a@x'].paidTier, 'Google AI Ultra');
});

test('fill 模式自动轮换：现查候选拿到的新目录里没有在线会话的模型，跳过它', async () => {
  const quotas = { 'a@x': { gemini5h: 0 }, 'b@x': { gemini5h: 0.9 }, 'c@x': { gemini5h: 0.5 } };
  const tiers = {};
  const env = setupAgents(quotas);
  env.rotator.fetchImpl = fakeGoogle({ quotas, tiers }).fetchImpl;
  await addAccounts(env, ['a@x', 'b@x', 'c@x']);
  for (const e of ['a@x', 'b@x', 'c@x']) await env.rotator.checkAccount(e);
  // b 额度最多，但库里的额度和目录都是旧的；现查时才发现套餐里没有 neon
  tiers['b@x'] = { disabled: ['gemini-4-neon-xhigh'] };
  await env.store.updateState(s => {
    s.agents ??= {};
    s.agents['neon-1'] = { email: 'a@x', pid: process.pid, proxy: true, model: 'gemini-4-neon-xhigh' };
    // 新鲜的候选排在前面不现查：b、c 都放成过期，才会走到现查这一步
    for (const e of ['b@x', 'c@x']) s.quota[e].checkedAt = new Date(Date.now() - 86400_000).toISOString();
    s.meta['b@x'].assistCheckedAt = new Date(Date.now() - 2 * 86400_000).toISOString();
  });
  const r = await env.rotator.tick();
  assert.equal(r.action, 'switch');
  assert.deepEqual(env.store.readState().meta['b@x'].models.disabled, ['gemini-4-neon-xhigh'], '确实现查了 b');
  assert.equal(env.store.readState().active, 'c@x');
});

test('fill 模式巡检：会话绑定的账号套餐里没有它的模型，迁到当前账号', async () => {
  const tiers = { 'b@x': { disabled: ['gemini-4-neon-xhigh'] } };
  const env = setupAgents({});
  env.rotator.fetchImpl = fakeGoogle({ tiers }).fetchImpl;
  await addAccounts(env, ['a@x', 'b@x']);
  for (const e of ['a@x', 'b@x']) await env.rotator.checkAccount(e);
  await env.store.updateState(s => {
    s.agents ??= {};
    s.agents['neon-1'] = { email: 'b@x', pid: process.pid, proxy: true, model: 'gemini-4-neon-xhigh' };
    s.agents['x-1'] = { email: 'b@x', pid: process.pid, proxy: true, model: 'gemini-x' };
  });
  assert.equal((await env.rotator.tick()).action, 'stay');
  const agents = env.store.readState().agents;
  assert.equal(agents['neon-1'].email, 'a@x');
  assert.equal(agents['x-1'].email, 'b@x', 'b 能跑 gemini-x，不动');
});

test('busyCheck：只按间隔读正在服务的账号；当前账号按消耗速度预计到线时要求巡检，巡检换到别的号', async () => {
  const reset5h = new Date(Date.now() + 3 * 3600_000).toISOString();
  const quotas = { 'a@x': { gemini5h: 0.3, reset5h }, 'b@x': { gemini5h: 0.9, reset5h } };
  const env = setupAgents(quotas);
  let t = Date.now();
  env.rotator.now = () => t;
  env.rotator.fetchImpl = fakeGoogle({ quotas }).fetchImpl;
  await addAccounts(env, ['a@x', 'b@x']);
  for (const e of ['a@x', 'b@x']) await env.rotator.checkAccount(e);
  await env.rotator.reportOutcome('a@x', { ok: true, inference: true, model: 'gemini-x' });
  assert.deepEqual(await env.rotator.busyCheck(), { checked: [], needTick: false }, '刚读过');
  const steps = [];
  for (const rem of [0.22, 0.15, 0.08]) {
    t += 75_000;
    quotas['a@x'].gemini5h = rem;
    steps.push(await env.rotator.busyCheck());
  }
  assert.deepEqual(steps.map(s => s.checked), [['a@x'], ['a@x'], ['a@x']], 'b 没在服务，不读');
  assert.deepEqual(steps.map(s => s.needTick), [false, false, true], '读到 8% 时按每分钟约 6% 的速度判到线');
  assert.ok(env.store.readState().quota['a@x'].burn.gemini.fiveHour.perMin > 0.05);
  const r = await env.rotator.tick({ trigger: 'busy' });
  assert.equal(r.action, 'switch');
  assert.equal(env.store.readState().active, 'b@x');
  // 旧版中间层不记 lastServedAt：有正在跑一轮的会话的账号由守护进程补记，照样按忙碌账号读
  await env.store.updateState(s => { s.agents ??= {}; s.agents['old-1'] = { email: 'b@x', runningEmail: 'b@x', pid: process.pid, proxy: true, busy: true }; });
  t += 75_000;
  assert.deepEqual((await env.rotator.busyCheck()).checked, ['b@x']);
  assert.equal(env.store.readState().meta['b@x'].lastServedAt, new Date(t).toISOString());
});

test('createTokenHopper：运行中的账号到线时本轮改用健康账号的 token 并改绑定；没到线或节流期内不动；绑定已被改走时直接跟过去', async () => {
  const env = setupAgents({});
  await addAccounts(env, ['a@x', 'b@x', 'c@x']);
  await env.store.writeConfig({ assignMode: 'spread', spreadAccounts: ['a@x', 'b@x'] });
  for (const e of ['a@x', 'b@x', 'c@x']) await env.rotator.checkAccount(e);
  await env.store.updateState(s => { s.agents ??= {}; s.agents['s-1'] = { email: 'a@x', runningEmail: 'a@x', pid: process.pid, proxy: true, model: 'gemini-x' }; });
  let t = Date.now();
  const hopper = createTokenHopper({ rotator: env.rotator, key: 's-1', initialEmail: 'a@x', now: () => t });
  assert.equal(await hopper.maybeHop(), false);
  const future = new Date(Date.now() + 3600_000).toISOString();
  await env.store.updateState(s => { s.quota['a@x'].groups.gemini.fiveHour = { remaining: 0.01, resetAt: future }; });
  assert.equal(await hopper.maybeHop(), false, '节流期内不查');
  t += 11_000;
  assert.equal(await hopper.maybeHop(), true);
  assert.equal(hopper.email(), 'b@x');
  assert.equal(hopper.isHopped(), true);
  assert.equal(hopper.isHopped('a@x'), false);
  const b = env.store.readState().agents['s-1'];
  assert.deepEqual([b.email, b.pendingSwitchFrom], ['b@x', 'a@x'], '下一轮开始前切换 agy');
  assert.ok(env.store.readEvents().some(e => e.type === 'agent-hop' && /a@x 额度到线/.test(e.message)));
  // agy 换到 b 重启后；守护进程又把绑定改到 c（比如 fill 切当前账号），b 也到线了：直接跟到 c，不另选
  hopper.reset('b@x');
  assert.equal(hopper.isHopped(), false);
  await env.store.updateState(s => { s.agents['s-1'].email = 'c@x'; s.quota['b@x'].groups.gemini.fiveHour = { remaining: 0.01, resetAt: future }; });
  t += 11_000;
  assert.equal(await hopper.maybeHop(), true);
  assert.equal(hopper.email(), 'c@x');
  assert.equal(hopper.isHopped(), true);
});

test('accountProject：优先读缓存，缺失时单飞调 loadCodeAssist 并落盘；返回空 project 时短窗口内不重复请求', async () => {
  let loadCalls = 0;
  let emptyMode = false;
  const baseGoogle = fakeGoogle({});
  const paths = tempPaths();
  const store = new Store(paths);
  let nowMs = Date.parse('2026-12-01T00:00:00Z');
  const rotator = new Rotator({
    store,
    now: () => nowMs,
    fetchImpl: async (url, init) => {
      if (url.endsWith(':loadCodeAssist')) {
        loadCalls += 1;
        if (emptyMode) {
          return new Response(JSON.stringify({ currentTier: { id: 'standard-tier', name: 'Antigravity' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ currentTier: { id: 'standard-tier', name: 'Antigravity' }, cloudaicompanionProject: 'proj-b-999' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return baseGoogle.fetchImpl(url, init);
    },
  });
  for (const e of ['a@x', 'b@x', 'empty@x']) {
    fs.writeFileSync(paths.tokenFile, JSON.stringify(tokenFileFor(e)));
    await rotator.syncTokenFile();
  }
  await store.updateState(s => { s.meta['a@x'] = { project: 'proj-a-cached' }; });

  // 1. 有缓存直接返回，不发请求
  assert.equal(await rotator.accountProject('a@x'), 'proj-a-cached');
  assert.equal(loadCalls, 0);

  // 2. 无缓存时并发请求单飞去重，只调一次 loadCodeAssist 并落盘
  const [p1, p2] = await Promise.all([rotator.accountProject('b@x'), rotator.accountProject('b@x')]);
  assert.equal(p1, 'proj-b-999');
  assert.equal(p2, 'proj-b-999');
  assert.equal(loadCalls, 1);
  assert.equal(store.readState().meta['b@x'].project, 'proj-b-999');
  assert.equal(await rotator.accountProject('b@x'), 'proj-b-999');
  assert.equal(loadCalls, 1);

  // 3. loadCodeAssist 返回空 project：5 分钟内不重复打 Google
  emptyMode = true;
  assert.equal(await rotator.accountProject('empty@x'), '');
  assert.equal(loadCalls, 2);
  assert.equal(await rotator.accountProject('empty@x'), '');
  assert.equal(loadCalls, 2);
  nowMs += 301_000;
  assert.equal(await rotator.accountProject('empty@x'), '');
  assert.equal(loadCalls, 3);
});

test('accountProject：401 强刷重试成功、503 触发 60s 退避、403 ToS 上报隔离，以及跨实例并发落盘不覆盖新值', async () => {
  const paths = tempPaths();
  const store1 = new Store(paths);
  const store2 = new Store(paths);
  let now1 = Date.parse('2026-12-01T00:00:00Z');
  let now2 = now1;
  const calls = { load: 0, refresh: 0 };
  let mode = '401-then-ok';
  let slowRelease;
  const slowStarted = new Promise(resolve => { slowRelease = resolve; });
  let slowFinish;
  const slowGate = new Promise(resolve => { slowFinish = resolve; });

  const makeFetch = id => async (url, init) => {
    if (url.includes('oauth2.googleapis.com/token')) {
      calls.refresh += 1;
      return new Response(JSON.stringify({ access_token: `refreshed-${calls.refresh}`, expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith(':loadCodeAssist')) {
      calls.load += 1;
      const auth = init?.headers?.Authorization || '';
      if (mode === '401-then-ok') {
        if (!auth.includes('refreshed-')) {
          return new Response(JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'expired' } }), { status: 401, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ cloudaicompanionProject: 'proj-after-401', currentTier: { id: 'standard-tier', name: 'Antigravity' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (mode === '503') {
        return new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'overloaded' } }), { status: 503, headers: { 'Content-Type': 'application/json' } });
      }
      if (mode === '403-tos') {
        return new Response(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Your account is suspended for violation of Terms of Service.' } }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      }
      if (mode === 'race') {
        if (id === 'r1') {
          slowRelease();
          await slowGate;
          return new Response(JSON.stringify({ currentTier: { id: 'standard-tier', name: 'Old' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ cloudaicompanionProject: 'proj-newer', paidTier: { id: 'ultra', name: 'Google AI Ultra' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }
    throw new Error(`unexpected url ${url}`);
  };

  const r1 = new Rotator({ store: store1, now: () => now1, fetchImpl: makeFetch('r1') });
  const r2 = new Rotator({ store: store2, now: () => now2, fetchImpl: makeFetch('r2') });
  for (const e of ['u401@x', 'u503@x', 'utos@x', 'urace@x']) {
    fs.writeFileSync(paths.tokenFile, JSON.stringify(tokenFileFor(e)));
    await r1.syncTokenFile();
  }

  // 1. 401 强刷后重试成功
  assert.equal(await r1.accountProject('u401@x'), 'proj-after-401');
  assert.equal(calls.refresh, 1);
  assert.equal(store1.readState().meta['u401@x'].project, 'proj-after-401');

  // 2. 503 失败抛错并进入 60s 退避，退避期内直接返回空串不重打 Google；过期后恢复尝试
  mode = '503';
  const before503 = calls.load;
  await assert.rejects(() => r1.accountProject('u503@x'), /503|overloaded|UNAVAILABLE/i);
  const afterFirst503 = calls.load;
  assert.ok(afterFirst503 > before503, '首次 503 确实请求了上游');
  assert.equal(await r1.accountProject('u503@x'), '', '60s 退避期内不再请求上游');
  assert.equal(calls.load, afterFirst503);
  now1 += 61_000;
  await assert.rejects(() => r1.accountProject('u503@x'));
  assert.ok(calls.load > afterFirst503, '退避过期后恢复尝试上游');

  // 3. 403 ToS 封禁：立即通过 reportOutcome 隔离该账号
  mode = '403-tos';
  await assert.rejects(() => r1.accountProject('utos@x'));
  assert.ok(store1.readState().meta['utos@x'].suspended, '403 ToS 应立即标记封禁隔离');

  // 4. 跨实例并发竞态：r1 更早发起且返回空 project，r2 稍晚发起先落盘 proj-newer + Ultra；r1 后落盘不得覆盖 r2 且保留已有冷却
  mode = 'race';
  await store1.updateState(s => { s.meta['urace@x'] = { cooldown: { until: new Date(now1 + 3600_000).toISOString(), kind: 'network' } }; });
  const pOld = r1.accountProject('urace@x');
  await slowStarted;
  now2 = now1 + 5000;
  assert.equal(await r2.accountProject('urace@x'), 'proj-newer');
  slowFinish();
  assert.equal(await pOld, 'proj-newer', '旧查询后落盘应返回最新已落盘的有效 project');
  const finalMeta = store1.readState().meta['urace@x'];
  assert.equal(finalMeta.project, 'proj-newer');
  assert.equal(finalMeta.paidTier, 'Google AI Ultra');
  assert.ok(finalMeta.cooldown, '不得冲掉已有冷却状态');
});

test('createTokenHopper：并发 force 换号严格单飞（并发度=1），reset 推进代际阻止在途旧检查覆盖新账号', async () => {
  const env = setupAgents({});
  await addAccounts(env, ['a@x', 'b@x', 'c@x']);
  await env.store.writeConfig({ assignMode: 'spread', spreadAccounts: ['a@x', 'b@x', 'c@x'] });
  for (const e of ['a@x', 'b@x', 'c@x']) await env.rotator.checkAccount(e);
  await env.store.updateState(s => { s.agents ??= {}; s.agents['s-1'] = { email: 'a@x', runningEmail: 'a@x', pid: process.pid, proxy: true, model: 'gemini-x' }; });
  const future = new Date(Date.now() + 3600_000).toISOString();
  await env.store.updateState(s => { s.quota['a@x'].groups.gemini.fiveHour = { remaining: 0.01, resetAt: future }; });

  let inFlight = 0;
  let maxConcurrent = 0;
  let pickCalls = 0;
  let gateResolve;
  let gate = new Promise(resolve => { gateResolve = resolve; });
  let firstReturnsEmpty = true;
  const origPick = env.rotator.pickReplacement.bind(env.rotator);
  env.rotator.pickReplacement = async (...args) => {
    pickCalls += 1;
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    try {
      await gate;
      if (firstReturnsEmpty) {
        firstReturnsEmpty = false;
        return '';
      }
      return origPick(...args);
    } finally {
      inFlight -= 1;
    }
  };

  let t = Date.now();
  const hopper = createTokenHopper({ rotator: env.rotator, key: 's-1', initialEmail: 'a@x', now: () => t });

  // 1. 一个 force:false（将返回 false）在途时，两个并发 force:true 同时等待 -> 放行后只能串行跑一次强制换号
  const pNonForce = hopper.maybeHop({ force: false });
  const pForce1 = hopper.maybeHop({ force: true });
  const pForce2 = hopper.maybeHop({ force: true });
  gateResolve();
  const [r0, r1, r2] = await Promise.all([pNonForce, pForce1, pForce2]);
  assert.equal(r0, false);
  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(maxConcurrent, 1, 'maybeHopImpl 任何时刻最大并发数必须为 1');
  assert.equal(pickCalls, 2, '仅执行 1 次非强制 + 1 次强制选号');
  assert.equal(env.store.readEvents().filter(e => e.type === 'agent-hop').length, 1);

  // 2. reset() 与在途旧代 maybeHop 竞态：旧代检查不得覆盖新账号，且 reset 后立即解除节流
  hopper.reset('b@x');
  await env.store.updateState(s => {
    s.agents['s-1'].email = 'b@x';
    s.agents['s-1'].runningEmail = 'b@x';
    s.quota['b@x'].groups.gemini.fiveHour = { remaining: 0.01, resetAt: future };
  });
  let staleResolve;
  gate = new Promise(resolve => { staleResolve = resolve; });
  const pStale = hopper.maybeHop({ force: false });
  // 旧代（b@x）卡在 pickReplacement 期间，agy 重启切到了 c@x
  hopper.reset('c@x');
  staleResolve();
  assert.equal(await pStale, false, '跨代后的旧检查必须失效');
  assert.equal(hopper.email(), 'c@x', '新账号不得被旧代换号结果覆盖');
  assert.equal(hopper.isHopped(), false);
});

test('rebalanceAgents：负载均衡模式把池外账号上的会话均衡分回池里，手动固定的不动；snapshot 给出下一个新会话的去向', async () => {
  const env = setupAgents({});
  await addAccounts(env, ['a@x', 'b@x', 'c@x']);
  for (const e of ['a@x', 'b@x', 'c@x']) await env.rotator.checkAccount(e);
  await env.store.updateState(s => {
    s.agents ??= {};
    for (let i = 0; i < 4; i += 1) s.agents[`s-${i}`] = { email: 'a@x', runningEmail: 'a@x', pid: process.pid, proxy: true, model: 'gemini-x' };
    s.agents.pinned = { email: 'a@x', runningEmail: 'a@x', pid: process.pid, proxy: true, model: 'gemini-x', pinned: true };
  });
  await assert.rejects(env.rotator.rebalanceAgents('a@x'), /只有负载均衡模式/);
  await env.store.writeConfig({ assignMode: 'spread', spreadAccounts: ['b@x', 'c@x'], spreadMaxAccounts: 2, rampHours: 0 });
  const r = await env.rotator.rebalanceAgents('a@x');
  assert.equal(r.migrated, 4);
  const per = {};
  for (const b of Object.values(env.store.readState().agents)) per[b.email] = (per[b.email] || 0) + 1;
  assert.deepEqual(per, { 'a@x': 1, 'b@x': 2, 'c@x': 2 }, '均衡分摊，固定的会话留在原账号');
  assert.equal(env.store.readState().agents['s-0'].pendingSwitchFrom, 'a@x', '在线会话下一轮开始前切换');
  assert.ok(env.store.readEvents().some(e => e.type === 'agent-move' && /迁回均衡池/.test(e.message)));
  const pick = env.rotator.snapshot().nextPick;
  assert.ok(['b@x', 'c@x'].includes(pick.email) && pick.usable, '下一个新会话分到池里');
});

test('upgradeProxies 自动升级：每次最多 limit 个，跳过在跑、刚用过、等额度、有后台活动的会话', async () => {
  const env = setupAgents({});
  await addAccounts(env, ['a@x']);
  env.paseo.status = 'idle';
  const reloaded = [];
  env.paseo.inspect = async () => ({ Status: 'idle', UpdatedAt: new Date(Date.now() - 3600_000).toISOString() });
  env.paseo.reload = async id => { reloaded.push(id); };
  env.rotator.inspectActivity = b => (b.agyPid === 42 ? { active: true, reason: 'agy 有 1 个运行中的子进程' } : { active: false });
  const old = new Date(Date.now() - 3600_000).toISOString();
  const base = { email: 'a@x', pid: process.pid, proxy: true, paseo: true, proxyVersion: 1, lastTurnEndAt: old, startedAt: old };
  await env.store.updateState(s => {
    s.agents = {
      i1: { ...base }, i2: { ...base }, i3: { ...base },
      running: { ...base, busy: true },
      recent: { ...base, lastTurnEndAt: new Date(Date.now() - 120_000).toISOString() },
      waiting: { ...base, waiting: { since: old } },
      bg: { ...base, agyPid: 42 },
    };
  });
  const r = Object.fromEntries((await env.rotator.upgradeProxies({ idleMs: 600_000, logWindowMs: 900_000, limit: 2 })).map(x => [x.key, x.action]));
  assert.deepEqual(reloaded, ['i1', 'i2'], '一次最多 2 个');
  assert.equal(r.i3, undefined, '到上限就停');
  const r2 = Object.fromEntries((await env.rotator.upgradeProxies({ idleMs: 600_000, logWindowMs: 900_000, limit: 5 })).map(x => [x.key, x.action]));
  assert.deepEqual(reloaded, ['i1', 'i2', 'i3']);
  assert.deepEqual([r2.running, r2.recent, r2.waiting, r2.bg], ['busy', 'busy', 'waiting', 'bg-active']);
  assert.ok(env.store.readEvents().some(e => e.type === 'proxy-upgrade' && /空闲后自动/.test(e.message)));
  // Paseo 里已经没有的会话：标记后不再重试
  await env.store.updateState(s => { s.agents.gone = { ...base }; });
  env.paseo.reload = async () => { throw new Error('paseo agent reload 失败：{"error":{"code":"AGENT_NOT_FOUND"}}'); };
  assert.deepEqual(await env.rotator.upgradeProxies({ only: 'gone' }), [{ key: 'gone', action: 'not-found' }]);
  assert.equal(env.store.readState().agents.gone.paseoMissing, true);
  assert.deepEqual(await env.rotator.upgradeProxies({ only: 'gone' }), [{ key: 'gone', action: 'manual' }]);
});
