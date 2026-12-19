import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createAcpProxy } from './acp-proxy.js';
import { startCloudCodeProxy } from './ccpa-proxy.js';
import {
  accountJitterFraction,
  accountStatus,
  applyFailureToMeta,
  applySuccessToMeta,
  chooseAccountForAgent,
  effectiveMaxSessions,
  fallbackCooldownMs,
  fiveHourBrakeFactor,
  groupStatus,
  isRamping,
  isStickyValid,
  normalizeConfig,
  parseQuotaSummary,
  verificationHoldMs,
} from './core.js';
import * as google from './google.js';
import { buildChildProxyEnv, makeProxyFetch, maskProxyUrl, normalizeProxyUrl, resolveEffectiveProxy } from './proxy-transport.js';
import { TOKEN_HEADER, createDaemon } from './server.js';
import { Rotator } from './service.js';
import { ensureShadow, shadowDir } from './shadow.js';
import { Store } from './store.js';
import { fakeGoogle, summaryDoc, tempPaths, tokenFileFor } from './testdata.js';

process.env.AGY_ROTATE_CLIENT_SECRET = 'test-secret';

const NOW = Date.parse('2026-11-25T10:00:00Z');

function makeEnv() {
  const paths = tempPaths();
  return {
    paths,
    cleanup: () => fs.rmSync(paths.root, { recursive: true, force: true }),
  };
}

// 最小 RFC 1928 + RFC 1929 SOCKS5 测试代理（支持无鉴权或 user/pass 鉴权）
async function startTestSocks5({ user = '', pass = '' } = {}) {
  const seen = [];
  const server = net.createServer(client => {
    let buf = Buffer.alloc(0);
    let stage = 'greeting';
    let upstream = null;

    const handle = () => {
      if (stage === 'piped') return;
      for (;;) {
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          const nmethods = buf[1];
          if (buf.length < 2 + nmethods) return;
          buf = buf.subarray(2 + nmethods);
          if (user || pass) {
            stage = 'auth';
            client.write(Buffer.from([0x05, 0x02]));
          } else {
            stage = 'req';
            client.write(Buffer.from([0x05, 0x00]));
          }
          continue;
        }
        if (stage === 'auth') {
          if (buf.length < 2) return;
          const ulen = buf[1];
          if (buf.length < 2 + ulen + 1) return;
          const plen = buf[2 + ulen];
          if (buf.length < 3 + ulen + plen) return;
          const gotU = buf.subarray(2, 2 + ulen).toString('utf8');
          const gotP = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
          buf = buf.subarray(3 + ulen + plen);
          if (gotU !== user || gotP !== pass) {
            client.write(Buffer.from([0x01, 0x01]));
            client.end();
            return;
          }
          stage = 'req';
          client.write(Buffer.from([0x01, 0x00]));
          continue;
        }
        if (stage === 'req') {
          if (buf.length < 5) return;
          const atyp = buf[3];
          let host = '';
          let port = 0;
          let len = 0;
          if (atyp === 0x03) {
            const hlen = buf[4];
            len = 5 + hlen + 2;
            if (buf.length < len) return;
            host = buf.subarray(5, 5 + hlen).toString('utf8');
            port = buf.readUInt16BE(5 + hlen);
          } else if (atyp === 0x01) {
            len = 10;
            if (buf.length < len) return;
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
            port = buf.readUInt16BE(8);
          } else {
            client.end();
            return;
          }
          const leftover = buf.subarray(len);
          buf = Buffer.alloc(0);
          stage = 'piped';
          seen.push({ host, port, authUser: user });
          upstream = net.connect({ host, port }, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (leftover.length) upstream.write(leftover);
            client.pipe(upstream);
            upstream.pipe(client);
          });
          upstream.on('error', () => { try { client.destroy(); } catch {} });
          return;
        }
      }
    };
    client.on('data', c => {
      if (stage === 'piped') return;
      buf = Buffer.concat([buf, c]);
      handle();
    });
    client.on('error', () => { try { upstream?.destroy(); } catch {} });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    seen,
    url: user ? `socks5h://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@127.0.0.1:${port}` : `socks5h://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('shadow.js：每账号独立持久 installation_id，自动迁移旧软链并保留 conversations 共享', () => {
  const env = makeEnv();
  fs.mkdirSync(path.join(env.paths.agyDir, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(env.paths.agyDir, 'presence'), { recursive: true });
  fs.mkdirSync(path.join(env.paths.agyDir, 'crashes'), { recursive: true });
  fs.writeFileSync(path.join(env.paths.agyDir, 'installation_id'), '11111111-1111-4111-8111-111111111111');
  // 模拟旧版软链遗留
  const oldDir = shadowDir(env.paths, 'a@x');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.symlinkSync(path.join(env.paths.agyDir, 'installation_id'), path.join(oldDir, 'installation_id'));
  fs.symlinkSync(path.join(env.paths.agyDir, 'presence'), path.join(oldDir, 'presence'));

  const dirA = ensureShadow(env.paths, { email: 'a@x', tokenFile: tokenFileFor('a@x') });
  const dirB = ensureShadow(env.paths, { email: 'b@x', tokenFile: tokenFileFor('b@x') });

  const idA = fs.readFileSync(path.join(dirA, 'installation_id'), 'utf8').trim();
  const idB = fs.readFileSync(path.join(dirB, 'installation_id'), 'utf8').trim();
  assert.equal(fs.lstatSync(path.join(dirA, 'installation_id')).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(path.join(dirB, 'installation_id')).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(path.join(dirA, 'presence')).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(path.join(dirA, 'conversations')).isSymbolicLink(), true, 'conversations 保持共享以支持跨号续聊');
  assert.notEqual(idA, '11111111-1111-4111-8111-111111111111');
  assert.notEqual(idB, '11111111-1111-4111-8111-111111111111');
  assert.notEqual(idA, idB, '两个账号的 installation_id 必须互不相同');
  // 再次调用应持久化同一个 UUID
  ensureShadow(env.paths, { email: 'a@x', tokenFile: tokenFileFor('a@x') });
  assert.equal(fs.readFileSync(path.join(dirA, 'installation_id'), 'utf8').trim(), idA);
  env.cleanup();
});

test('google.js：对齐 CLI 身份（无 X-Goog-Api-Client / Client-Metadata、优先 daily）与错误分类', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, headers: init.headers });
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({ cloudaicompanionProject: 'proj-1', currentTier: { id: 'ultra', name: 'Google AI Ultra' } }),
    };
  };
  const learnedUa = 'antigravity/cli/1.5.16 (aidev_client; os_type=linux; arch=amd64; cl=1025000000; auth_method=consumer; host_path=unknown/unknown)';
  await google.loadCodeAssist('tok-1', { fetchImpl: fakeFetch, userAgent: learnedUa });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, `${google.INFERENCE_HOST}/v1internal:loadCodeAssist`);
  assert.equal(seen[0].headers['User-Agent'], learnedUa);
  assert.equal(seen[0].headers['X-Goog-Api-Client'], undefined);
  assert.equal(seen[0].headers['Client-Metadata'], undefined);

  // 故障分类覆盖 ToS（含 status=403 与 acp-proxy 纯文本 status=0 上报）/ 429 hint / 503 / 400 region
  const tos = google.classifyUpstreamError({
    status: 403,
    rawText: JSON.stringify({ error: { code: 403, message: 'This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.' } }),
  });
  assert.equal(tos.kind, 'tos_suspended');
  assert.equal(tos.scope, 'account');

  const tosTextOnly = google.classifyUpstreamError({
    message: '⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.',
  });
  assert.equal(tosTextOnly.kind, 'tos_suspended');
  assert.equal(tosTextOnly.scope, 'account');
  assert.equal(tosTextOnly.status, 403);

  const tosNon403 = google.classifyUpstreamError({
    status: 500,
    message: 'This service has been disabled in this account for violation of Terms of Service.',
  });
  assert.notEqual(tosNon403?.kind, 'tos_suspended');

  const q429 = google.classifyUpstreamError({
    status: 429,
    rawText: JSON.stringify({ error: { code: 429, message: 'Your quota will reset after 2h15m30s.' } }),
  });
  assert.equal(q429.kind, 'quota_exhausted');
  assert.equal(q429.retryHintMs, (2 * 3600 + 15 * 60 + 30) * 1000);

  const r429 = google.classifyUpstreamError({
    status: 429,
    headers: { 'retry-after': '45' },
    rawText: JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource exhausted' } }),
  });
  assert.equal(r429.kind, 'rate_limited');
  assert.equal(r429.retryHintMs, 45_000);

  const ov503 = google.classifyUpstreamError({ status: 503, rawText: 'The model is overloaded' });
  assert.equal(ov503.kind, 'overloaded');
});

test('core.js：独立 5h(2%) / 周(1%) 阈值、均衡白名单、新号爬坡(24h/4会话)与 5h 速率刹车', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.fiveHourThreshold, 0.02);
  assert.equal(cfg.weeklyThreshold, 0.01);
  assert.equal(cfg.rampHours, 24);
  assert.equal(cfg.rampMaxSessions, 4);

  // 5h 1.5% ≤ 2% → 用尽；周 1.5% > 1% → 可用；周 1.0% ≤ 1% → 用尽
  const futureReset = { reset5h: '2026-11-25T14:00:00Z', resetWeekly: '2026-11-30T10:00:00Z' };
  const q5Low = parseQuotaSummary(summaryDoc({ ...futureReset, gemini5h: 0.015, geminiWeekly: 0.5 }));
  assert.equal(groupStatus(q5Low.gemini, cfg, NOW).exhausted, true);
  const qWeekOk = parseQuotaSummary(summaryDoc({ ...futureReset, gemini5h: 0.5, geminiWeekly: 0.015 }));
  assert.equal(groupStatus(qWeekOk.gemini, cfg, NOW).exhausted, false);
  const qWeekOut = parseQuotaSummary(summaryDoc({ ...futureReset, gemini5h: 0.5, geminiWeekly: 0.01 }));
  assert.equal(groupStatus(qWeekOut.gemini, cfg, NOW).exhausted, true);

  // 兼容旧配置自定义 threshold（未单独写 fiveHourThreshold/weeklyThreshold 时沿用）
  const legacy = normalizeConfig({ threshold: 0.1 });
  assert.equal(legacy.fiveHourThreshold, 0.1);
  assert.equal(legacy.weeklyThreshold, 0.1);

  // spreadAccounts 白名单隔离主力号 + 新号爬坡上限=4
  const fresh = new Date(NOW).toISOString();
  const q = (g5, gw, reset5h = '2026-11-25T14:00:00Z') => ({
    checkedAt: fresh,
    groups: parseQuotaSummary(summaryDoc({ gemini5h: g5, geminiWeekly: gw, reset5h })),
  });
  const oldAdded = new Date(NOW - 72 * 3600_000).toISOString();
  const newAdded = new Date(NOW - 2 * 3600_000).toISOString();
  const accounts = [
    { email: 'main@example.com', addedAt: oldAdded },
    { email: 'alice@example.com', addedAt: oldAdded },
    { email: 'bob@example.com', addedAt: newAdded },
  ];
  assert.equal(isRamping(accounts[2], cfg, NOW), true);
  assert.equal(effectiveMaxSessions(accounts[2], cfg, NOW), 4);
  assert.equal(effectiveMaxSessions(accounts[1], cfg, NOW), 0);

  const spreadCfg = normalizeConfig({
    assignMode: 'spread',
    spreadAccounts: ['alice@example.com', 'bob@example.com'],
    spreadMaxAccounts: 2,
  });
  const state = {
    active: 'main@example.com',
    meta: {},
    quota: {
      'main@example.com': q(1, 1),
      'alice@example.com': q(0.95, 0.95),
      'bob@example.com': q(0.95, 0.95),
    },
    agents: {},
  };
  // 绝不选主力号 main@example.com
  const pick1 = chooseAccountForAgent({ accounts, state, cfg: spreadCfg, now: NOW, agentId: 's1', liveCounts: { 'alice@example.com': 4, 'bob@example.com': 4 } });
  assert.notEqual(pick1.email, 'main@example.com');
  // bob 新号爬坡达 4 会话上限后，优先分给已过爬坡期的 alice（即使 alice 已有 4 会话）
  const pickRamp = chooseAccountForAgent({ accounts, state, cfg: spreadCfg, now: NOW, agentId: 's2', liveCounts: { 'alice@example.com': 4, 'bob@example.com': 4 } });
  assert.equal(pickRamp.email, 'alice@example.com');
  // 5h 速率刹车：alice 窗口刚过 1h 已消耗 80%（超速），bob 仅用 5% → 明显优先 bob
  const fastBurnState = {
    ...state,
    quota: {
      ...state.quota,
      'alice@example.com': q(0.2, 0.95, '2026-11-25T14:00:00Z'),
      'bob@example.com': q(0.95, 0.95, '2026-11-25T14:00:00Z'),
    },
  };
  assert.ok(fiveHourBrakeFactor(fastBurnState.quota['alice@example.com'].groups.gemini, 0.02, NOW) < 0.25);
  const pickBrake = chooseAccountForAgent({ accounts, state: fastBurnState, cfg: spreadCfg, now: NOW, agentId: 's3', liveCounts: { 'alice@example.com': 1, 'bob@example.com': 1 } });
  assert.equal(pickBrake.email, 'bob@example.com');
});

test('core.js & service.js：5 级冷却状态机（ToS 自动停用、验证阶梯、429 抖动退避、503 爆发门限与防雪崩）', async () => {
  // 确定性 FNV 抖动
  const j1 = accountJitterFraction('alice@example.com');
  const j2 = accountJitterFraction('bob@example.com');
  assert.ok(j1 >= 0 && j1 < 1 && j2 >= 0 && j2 < 1 && j1 !== j2);
  assert.equal(fallbackCooldownMs(1, '', { withJitter: false }), 30_000);
  assert.equal(fallbackCooldownMs(6, '', { withJitter: false }), 15 * 60_000);
  assert.deepEqual([1, 2, 3, 4].map(verificationHoldMs), [30 * 60_000, 2 * 3600_000, 6 * 3600_000, 24 * 3600_000]);

  // 端到端通过 Rotator 验证冷却、组级隔离、防雪崩与手动清除
  const env = makeEnv();
  let clockMs = Date.now();
  const store = new Store(env.paths);
  store.saveAccount({ email: 'a@x', addedAt: '2026-11-01T00:00:00Z', disabled: false, note: '', tokenFile: tokenFileFor('a@x') });
  store.saveAccount({ email: 'b@x', addedAt: '2026-11-01T00:00:00Z', disabled: false, note: '', tokenFile: tokenFileFor('b@x') });
  store.writeConfig({ assignMode: 'spread', spreadAccounts: ['a@x', 'b@x'], spreadMaxAccounts: 2 });
  const fake = fakeGoogle();
  const rot = new Rotator({ store, fetchImpl: fake.fetchImpl, now: () => clockMs });
  await rot.activate('a@x');
  await rot.checkAccount('a@x');
  await rot.checkAccount('b@x');

  // L5: 单次 503 不冷却，2 分钟内第 2 次才短暂冷却 30s
  await rot.reportOutcome('a@x', { ok: false, status: 503, rawText: 'The model is overloaded', model: 'gemini-4-neon-low' });
  assert.equal(rot.snapshot().accounts.find(a => a.email === 'a@x').status.reason, 'ok');
  await rot.reportOutcome('a@x', { ok: false, status: 503, rawText: 'The model is overloaded', model: 'gemini-4-neon-low' });
  const snapA = rot.snapshot().accounts.find(a => a.email === 'a@x');
  assert.equal(snapA.status.reason, 'cooling');
  // 组级隔离：gemini 冷却不影响 partner
  assert.equal(accountStatus({
    account: store.getAccount('a@x'),
    meta: store.readState().meta['a@x'],
    quota: store.readState().quota['a@x'],
    cfg: normalizeConfig({ groups: ['partner'] }),
    now: clockMs,
  }).reason, 'ok');

  // 防雪崩保护：a@x 已冷却、池里只剩 b@x 健康，此时 b@x 连续 2 次 503 不应锁死全池！
  await rot.reportOutcome('b@x', { ok: false, status: 503, rawText: 'overloaded', model: 'gemini-4-neon-low' });
  await rot.reportOutcome('b@x', { ok: false, status: 503, rawText: 'overloaded', model: 'gemini-4-neon-low' });
  assert.equal(rot.snapshot().accounts.find(a => a.email === 'b@x').status.reason, 'ok', '最后一个可用账号不受 L5 瞬时冷却锁死');

  // 清除冷却立即恢复
  const cleared = await rot.clearCooldown('a@x');
  assert.equal(cleared.cleared, true);
  assert.equal(rot.snapshot().accounts.find(a => a.email === 'a@x').status.reason, 'ok');

  // L4: 429 冷却 → 阶梯退避；一次成功响应后清零
  await rot.reportOutcome('a@x', { ok: false, status: 429, rawText: 'RESOURCE_EXHAUSTED', model: 'gemini-4-neon-low' });
  assert.equal(rot.snapshot().accounts.find(a => a.email === 'a@x').status.reason, 'cooling');
  assert.equal(await rot.accountUnusable('a@x', { model: 'gemini-4-neon-low' }), true);
  await rot.reportOutcome('a@x', { ok: true, model: 'gemini-4-neon-low' });
  assert.equal(rot.snapshot().accounts.find(a => a.email === 'a@x').status.reason, 'ok');

  // L3: VALIDATION_REQUIRED 阶梯 30m → 2h
  let verMeta = {};
  const v1 = applyFailureToMeta({ email: 'a@x', meta: verMeta, failure: { kind: 'verification_required', url: 'https://v.test' }, now: clockMs });
  assert.equal(v1.meta.verification.level, 1);
  assert.equal(Date.parse(v1.meta.verification.until) - clockMs, 30 * 60_000);
  const v2 = applyFailureToMeta({ email: 'a@x', meta: v1.meta, failure: { kind: 'verification_required' }, now: clockMs + 31 * 60_000 });
  assert.equal(v2.meta.verification.level, 2);
  assert.equal(Date.parse(v2.meta.verification.until) - (clockMs + 31 * 60_000), 2 * 3600_000);

  // L1: ToS 403 自动停用并救回关联会话
  await rot.assignAgent({ agentId: 'sess-tos', pid: process.pid, proxy: true });
  await rot.rebindAgent('sess-tos', 'a@x', { applied: true });
  await rot.reportOutcome('a@x', {
    ok: false,
    status: 403,
    rawText: JSON.stringify({ error: { code: 403, message: 'This service has been disabled in this account for violation of Terms of Service.' } }),
  });
  assert.equal(store.getAccount('a@x').disabled, true);
  assert.equal(rot.snapshot().accounts.find(a => a.email === 'a@x').status.reason, 'suspended');
  assert.equal(store.readState().agents['sess-tos'].email, 'b@x', 'ToS 封禁后自动把会话救回到健康账号 b@x');
  // 人工重新启用后解除 suspended
  await rot.setDisabled('a@x', false);
  assert.equal(rot.snapshot().accounts.find(a => a.email === 'a@x').status.reason, 'ok');

  // 验证 applySuccessToMeta 清理 bursts
  const suc = applySuccessToMeta({ meta: { failureBursts: { 'gemini:transient': { count: 1 } } }, group: 'gemini', now: clockMs });
  assert.equal(suc.meta.failureBursts['gemini:transient'], undefined);
  env.cleanup();
});

test('proxy-transport.js + ccpa-proxy.js：代理优先级、脱敏、SOCKS5 鉴权隧道与动态换号切代理', async () => {
  assert.equal(maskProxyUrl('socks5h://alice:s3cr3t@198.51.100.1:1080'), 'socks5h://***@198.51.100.1:1080');
  assert.equal(maskProxyUrl('direct'), 'direct');
  assert.throws(() => normalizeProxyUrl('ftp://bad:21', { strict: true }));

  const cfg = normalizeConfig({ assignMode: 'fill', spreadAccounts: ['p@x'], spreadProxyUrl: 'http://pool:8080' });
  assert.deepEqual(
    resolveEffectiveProxy({ account: { email: 'p@x', proxyUrl: 'socks5h://acc:1080' }, cfg, env: { HTTPS_PROXY: 'http://env:7890' } }),
    { value: 'socks5h://acc:1080', source: 'account' },
  );
  assert.deepEqual(
    resolveEffectiveProxy({ account: { email: 'p@x' }, cfg, env: { HTTPS_PROXY: 'http://env:7890' } }),
    { value: 'http://pool:8080', source: 'pool' },
  );
  assert.equal(
    resolveEffectiveProxy({ account: { email: 'other@x' }, cfg, env: { HTTPS_PROXY: 'http://env:7890' } }).source,
    'env',
  );
  const directEnv = buildChildProxyEnv({ HTTPS_PROXY: 'http://env:7890', PATH: '/usr/bin' }, 'direct');
  assert.equal(directEnv.HTTPS_PROXY, undefined);

  // 真实 SOCKS5（带账密鉴权）+ 真实上游 HTTP 测试服务
  const upstream = http.createServer((req, res) => {
    if (req.url === '/fail429') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '12' });
      res.end(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'slow down' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url, auth: req.headers.authorization || '' }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upPort = upstream.address().port;
  const socksA = await startTestSocks5({ user: 'u1', pass: 'p1' });
  const socksB = await startTestSocks5({ user: 'u2', pass: 'p2' });

  try {
    // 1. makeProxyFetch 经 SOCKS5 隧道成功请求
    const pFetch = makeProxyFetch({ accountKey: 'a@x', explicitProxy: socksA.url });
    const r1 = await pFetch(`http://127.0.0.1:${upPort}/ping`);
    assert.equal(r1.status, 200);
    assert.equal((await r1.json()).ok, true);
    assert.equal(socksA.seen.length, 1);

    // 2. ccpa-proxy 动态切换账号代理 + 学习 UA + 捕获 429 上游结果
    let curAcc = 'a@x';
    let curProxy = socksA.url;
    const learnedUas = [];
    const outcomes = [];
    const ccpa = await startCloudCodeProxy({
      upstream: `http://127.0.0.1:${upPort}`,
      getToken: async () => `tok-${curAcc}`,
      getAccountKey: () => curAcc,
      getProxyUrl: () => curProxy,
      onUserAgent: ua => learnedUas.push(ua),
      onUpstreamOutcome: o => outcomes.push(o),
      env: {},
    });
    try {
      const cliUa = 'antigravity/cli/1.5.16 (aidev_client; os_type=linux; arch=amd64; auth_method=consumer; host_path=unknown/unknown)';
      const resA = await fetch(`${ccpa.url}/v1internal:test`, { headers: { Authorization: 'Bearer old', 'User-Agent': cliUa } });
      assert.equal(resA.status, 200);
      assert.equal((await resA.json()).auth, 'Bearer tok-a@x');
      assert.equal(socksA.seen.length, 2);
      assert.equal(learnedUas[0], cliUa);

      // 切换账号到 b@x + 代理切到 socksB + 触发 429
      curAcc = 'b@x';
      curProxy = socksB.url;
      const resB = await fetch(`${ccpa.url}/fail429`, { headers: { Authorization: 'Bearer old' } });
      assert.equal(resB.status, 429);
      await resB.text();
      await new Promise(r => setTimeout(r, 30));
      assert.equal(socksB.seen.length, 1);
      const errEvt = outcomes.find(o => !o.ok && o.status === 429);
      assert.ok(errEvt, 'ccpa-proxy 应实时回调 429 故障观测');
      assert.equal(errEvt.accountKey, 'b@x');
      assert.equal(errEvt.headers['retry-after'], '12');
      // 心跳类 2xx（/v1internal:test、fetchAvailableModels）不上报成功；推理请求成功才上报，并标 inference
      assert.ok(!outcomes.some(o => o.ok), '非推理请求的 200 不算账号恢复');
      const gen = await fetch(`${ccpa.url}/v1internal:streamGenerateContent?alt=sse`, { method: 'POST', headers: { Authorization: 'Bearer old' }, body: '{}' });
      assert.equal(gen.status, 200);
      await gen.text();
      assert.ok(outcomes.some(o => o.ok && o.inference && o.accountKey === 'b@x'));
    } finally {
      ccpa.close();
    }
  } finally {
    await socksA.close();
    await socksB.close();
    await new Promise(resolve => upstream.close(resolve));
  }
});

test('server.js API：白名单、代理脱敏保存、新号爬坡配置与清除冷却接口', async () => {
  const env = makeEnv();
  const store = new Store(env.paths);
  store.saveAccount({ email: 'a@x', addedAt: '2026-11-01T00:00:00Z', disabled: false, note: '', tokenFile: tokenFileFor('a@x') });
  store.saveAccount({ email: 'b@x', addedAt: '2026-11-01T00:00:00Z', disabled: false, note: '', tokenFile: tokenFileFor('b@x') });
  const fake = fakeGoogle();
  const daemon = createDaemon({ paths: env.paths, fetchImpl: fake.fetchImpl, port: 0, paseo: { available: false } });
  await daemon.start();
  const base = `http://127.0.0.1:${daemon.port}`;
  const req = (method, p, body) => fetch(`${base}${p}`, {
    method,
    headers: { [TOKEN_HEADER]: daemon.token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async r => ({ status: r.status, json: await r.json() }));

  try {
    await daemon.rotator.checkAccount('a@x');
    // 1. 更新配置（含带密码的池代理、白名单、5h/周阈值、爬坡参数）
    const cfgRes = await req('PUT', '/api/config', {
      spreadAccounts: ['a@x', 'b@x'],
      spreadProxyUrl: 'socks5h://bob:secretpass@198.51.100.2:1080',
      fiveHourThreshold: 0.02,
      weeklyThreshold: 0.01,
      rampHours: 24,
      rampMaxSessions: 4,
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.json.spreadProxyUrl, 'socks5h://***@198.51.100.2:1080', 'API 返回必须脱敏密码');
    assert.equal(store.readConfig().spreadProxyUrl, 'socks5h://bob:secretpass@198.51.100.2:1080', '磁盘保留完整代理供运行使用');

    // 2. 更新单账号代理与并发上限
    const accRes = await req('PUT', '/api/accounts/a%40x/settings', {
      proxyUrl: 'http://user:pw123@198.51.100.9:8888',
      maxSessions: 3,
      weight: 2,
      inSpreadPool: true,
    });
    assert.equal(accRes.status, 200);
    assert.equal(accRes.json.proxyDisplay, 'http://***@198.51.100.9:8888');
    assert.equal(accRes.json.proxyUrl, undefined, '不回显原始代理凭据');

    // 3. 触发冷却后通过 API 一键清除
    await daemon.rotator.reportOutcome('a@x', { ok: false, status: 429, rawText: 'RESOURCE_EXHAUSTED', model: 'gemini-4-neon-low' });
    let status = (await req('GET', '/api/status')).json;
    const accA = status.accounts.find(x => x.email === 'a@x');
    assert.equal(accA.status.reason, 'cooling');
    assert.equal(accA.effectiveProxySource, 'account');
    assert.equal(status.accounts.find(x => x.email === 'b@x').effectiveProxySource, 'pool');
    assert.ok(!JSON.stringify(status).includes('secretpass'), 'GET /api/status 不得包含池代理密码');
    assert.ok(!JSON.stringify(status).includes('pw123'), 'GET /api/status 不得包含账号代理密码');

    const clr = await req('POST', '/api/accounts/a%40x/cooldown/clear', {});
    assert.equal(clr.status, 200);
    assert.equal(clr.json.cleared, true);
    status = (await req('GET', '/api/status')).json;
    assert.equal(status.accounts.find(x => x.email === 'a@x').status.reason, 'ok');
  } finally {
    await daemon.stop();
    env.cleanup();
  }
});

test('负载均衡强会话粘性：白名单变更/满载不踢走健康会话、TTL 控制、换号后不回弹与跨进程 session/load 自动恢复粘性', async t => {
  const env = makeEnv();
  const FAKE_AGY = path.join(path.dirname(new URL(import.meta.url).pathname), 'testdata-fake-agy.js');
  let clockMs = Date.now();
  const store = new Store(env.paths);
  fs.mkdirSync(path.join(env.paths.agyDir, 'conversations'), { recursive: true });
  const fake = fakeGoogle();
  const rot = new Rotator({ store, fetchImpl: fake.fetchImpl, now: () => clockMs });
  for (const e of ['main@x', 'a@x', 'b@x']) {
    store.saveAccount({ email: e, addedAt: '2026-11-01T00:00:00Z', disabled: false, note: '', tokenFile: tokenFileFor(e) });
  }
  await rot.activate('main@x');
  await rot.checkAccount('main@x');
  await rot.checkAccount('a@x');
  await rot.checkAccount('b@x');

  // 1) core.js 纯逻辑：即使把 a@x 移出白名单（drain）且 a@x 超并发上限、b@x 更空闲，已有健康绑定仍严格粘在 a@x
  const drainCfg = normalizeConfig({
    assignMode: 'spread',
    spreadAccounts: ['b@x'],
    spreadMaxAccounts: 2,
    stickySessions: true,
    stickyTtlHours: 24,
  });
  const baseState = store.readState();
  baseState.agents = {
    'sticky-1': { email: 'a@x', startedAt: new Date(clockMs - 3600_000).toISOString(), lastActivityAt: new Date(clockMs - 1000).toISOString() },
  };
  const accounts = store.listAccounts();
  accounts.find(x => x.email === 'a@x').maxSessions = 1;
  const pickSticky = chooseAccountForAgent({ accounts, state: baseState, cfg: drainCfg, now: clockMs, agentId: 'sticky-1', liveCounts: { 'a@x': 5, 'b@x': 0 } });
  assert.equal(pickSticky.email, 'a@x');
  assert.equal(pickSticky.reason, 'sticky');

  // TTL 过期后（空闲超过 24h）才允许重新均衡到白名单内的 b@x
  assert.equal(isStickyValid(baseState.agents['sticky-1'], drainCfg, clockMs + 25 * 3600_000), false);
  const pickExpired = chooseAccountForAgent({ accounts, state: baseState, cfg: drainCfg, now: clockMs + 25 * 3600_000, agentId: 'sticky-1', liveCounts: { 'a@x': 0, 'b@x': 0 } });
  assert.equal(pickExpired.email, 'b@x');
  assert.equal(pickExpired.reason, 'spread');

  // stickyTtlHours = 0 表示永久粘性；stickySessions = false 允许未固定会话重启时重新均衡
  assert.equal(isStickyValid(baseState.agents['sticky-1'], { ...drainCfg, stickyTtlHours: 0 }, clockMs + 90 * 86400_000), true);
  const pickNoSticky = chooseAccountForAgent({ accounts, state: baseState, cfg: { ...drainCfg, stickySessions: false }, now: clockMs, agentId: 'sticky-1', liveCounts: { 'a@x': 1, 'b@x': 0 } });
  assert.equal(pickNoSticky.email, 'b@x');

  // 2) 真实 ACP 中间层验证：
  //    - 进程 1 在 spread 模式下创建对话 convId 落在 a@x
  //    - 中途把 a@x 移出 spreadAccounts（仅保留 b@x）→ 进程 1 的下一轮 prompt 仍粘在 a@x，不被踢走
  //    - 进程 1 退出后，一个全新匿名进程（proc-2，启动初始分给白名单 b@x）发 session/load(convId)
  //      → 中间层自动识别对话级粘性 sessionSticky[convId] === 'a@x'，在 session/load 前切回 a@x 并完成对话！
  store.writeConfig({
    assignMode: 'spread',
    spreadAccounts: ['a@x', 'b@x'],
    spreadMaxAccounts: 2,
    stickySessions: true,
    stickyTtlHours: 168,
    resumeMinGapSec: 0,
  });
  const agyBin = path.join(env.paths.root, 'fake-agy.sh');
  fs.writeFileSync(agyBin, `#!/usr/bin/env bash\nexec "${process.execPath}" "${FAKE_AGY}" "$@"\n`, { mode: 0o755 });
  const fakeEnv = { ...process.env, FAKE_GEMINI_DIR: env.paths.geminiDir, FAKE_AGY_DIR: env.paths.agyDir, FAKE_EXHAUSTED: path.join(env.paths.root, 'ex.json'), FAKE_CONV: path.join(env.paths.root, 'conv.json') };
  fs.writeFileSync(fakeEnv.FAKE_EXHAUSTED, '[]');

  async function openClient(agentId) {
    const assigned = await rot.assignAgent({ agentId, pid: process.pid, paseo: false, proxy: true });
    const input = new PassThrough();
    const output = new PassThrough();
    const proxy = createAcpProxy({ rotator: rot, key: assigned.key, email: assigned.email, appDataDir: assigned.appDataDir, agyBin, input, output, env: fakeEnv, logPollMs: 60_000, killGraceMs: 300, replayQuietMs: 60, replayMaxMs: 500, log: () => {} });
    t.after(() => proxy.stop());
    const waiters = [];
    const received = [];
    readline.createInterface({ input: output }).on('line', line => {
      const msg = JSON.parse(line);
      received.push(msg);
      for (const w of [...waiters]) {
        if (w.match(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
      }
    });
    let seq = 0;
    const req = (method, params) => {
      const id = ++seq;
      const p = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 10_000);
        waiters.push({ match: m => m.id === id, resolve: m => { clearTimeout(timer); resolve(m); } });
      });
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return p;
    };
    return { proxy, assigned, req };
  }

  const c1 = await openClient('agent-p1');
  await c1.req('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const created = await c1.req('session/new', { cwd: env.paths.root, mcpServers: [] });
  const convId = created.result.sessionId;
  const firstEmail = c1.proxy.email;
  const otherEmail = firstEmail === 'a@x' ? 'b@x' : 'a@x';
  const r1 = await c1.req('session/prompt', { sessionId: convId, prompt: [{ type: 'text', text: 'turn1' }] });
  assert.equal(r1.result.stopReason, 'end_turn');
  for (let i = 0; i < 20 && !store.readState().sessionSticky[convId]; i += 1) await new Promise(r => setTimeout(r, 25));
  assert.equal(store.readState().sessionSticky[convId]?.email, firstEmail, '应持久化对话级粘性归属');

  // 把 firstEmail 移出均衡白名单（仅让 otherEmail 接新会话），验证 c1 下一轮仍牢牢粘在 firstEmail 不被踢走
  store.writeConfig({ spreadAccounts: [otherEmail] });
  const r2 = await c1.req('session/prompt', { sessionId: convId, prompt: [{ type: 'text', text: 'turn2' }] });
  assert.equal(r2.result.stopReason, 'end_turn');
  assert.equal(c1.proxy.email, firstEmail, '调整均衡白名单不得踢走健康运行中的老会话');
  c1.proxy.stop();
  await new Promise(r => setTimeout(r, 50));

  // 全新进程（无 agentId，按白名单初始落到 otherEmail）加载原对话 convId → 自动恢复对话级粘性切回 firstEmail！
  const c2 = await openClient('');
  assert.equal(c2.proxy.email, otherEmail, '新匿名进程初始按新白名单落到 otherEmail');
  await c2.req('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const loaded = await c2.req('session/load', { sessionId: convId, cwd: env.paths.root, mcpServers: [] });
  assert.equal(loaded.error, undefined);
  assert.equal(c2.proxy.email, firstEmail, 'session/load 续聊应自动恢复到原对话粘性账号 firstEmail');
  const r3 = await c2.req('session/prompt', { sessionId: convId, prompt: [{ type: 'text', text: 'turn3' }] });
  assert.equal(r3.result.stopReason, 'end_turn');
  assert.equal(c2.proxy.email, firstEmail);

  // 3) 故障转移后粘性切换至新账号，旧账号清除冷却恢复后不回弹！
  store.writeConfig({ spreadAccounts: ['a@x', 'b@x'] });
  await rot.reportOutcome(firstEmail, { ok: false, status: 429, rawText: 'RESOURCE_EXHAUSTED', model: 'gemini-4-neon-low' });
  const r4 = await c2.req('session/prompt', { sessionId: convId, prompt: [{ type: 'text', text: 'turn4' }] });
  assert.equal(r4.result.stopReason, 'end_turn');
  assert.equal(c2.proxy.email, otherEmail, '原账号冷却后应自动换到健康池账号');
  assert.equal(store.readState().sessionSticky[convId]?.email, otherEmail, '换号后对话级粘性应提交给新账号');

  await rot.clearCooldown(firstEmail);
  assert.equal(rot.stickyAccountForSession(convId), otherEmail, '旧账号恢复后粘性应保持在新账号，不反复回弹');
  const r5 = await c2.req('session/prompt', { sessionId: convId, prompt: [{ type: 'text', text: 'turn5' }] });
  assert.equal(r5.result.stopReason, 'end_turn');
  assert.equal(c2.proxy.email, otherEmail);
  c2.proxy.stop();

  // 4) spread 模式下 ToS 封禁救回：只迁往均衡池白名单内健康账号，不误迁到池外主力号 main@x
  store.writeConfig({ spreadAccounts: ['a@x', 'b@x'] });
  await rot.assignAgent({ agentId: 'pool-s1', pid: process.pid, proxy: true });
  await rot.rebindAgent('pool-s1', 'a@x', { applied: true, sessionIds: ['conv-rescue'] });
  await rot.reportOutcome('a@x', {
    ok: false,
    status: 403,
    rawText: JSON.stringify({ error: { code: 403, message: 'This service has been disabled in this account for violation of Terms of Service.' } }),
  });
  assert.equal(store.readState().agents['pool-s1'].email, 'b@x', 'spread 故障救回必须落在均衡池 b@x，不得落入池外主力号 main@x');
  assert.equal(store.readState().sessionSticky['conv-rescue']?.email, 'b@x');

  env.cleanup();
});

test('负载均衡粘性故障切换策略：默认(stickyFailover=true)不可用自动切号；强粘性锁(stickyFailover=false)禁止自动切号，仅允许手动改绑', async t => {
  const env = makeEnv();
  const FAKE_AGY = path.join(path.dirname(new URL(import.meta.url).pathname), 'testdata-fake-agy.js');
  const store = new Store(env.paths);
  fs.mkdirSync(path.join(env.paths.agyDir, 'conversations'), { recursive: true });
  const fake = fakeGoogle();
  const rot = new Rotator({ store, fetchImpl: fake.fetchImpl });
  for (const e of ['a@x', 'b@x']) {
    store.saveAccount({ email: e, addedAt: '2026-11-01T00:00:00Z', disabled: false, note: '', tokenFile: tokenFileFor(e) });
  }
  await rot.activate('a@x');
  await rot.checkAccount('a@x');
  await rot.checkAccount('b@x');

  // 默认 stickyFailover === true
  assert.equal(normalizeConfig({}).stickyFailover, true);

  // 开启强粘性锁（stickyFailover=false）
  store.writeConfig({
    assignMode: 'spread',
    spreadAccounts: ['a@x', 'b@x'],
    spreadMaxAccounts: 2,
    stickySessions: true,
    stickyFailover: false,
    stickyTtlHours: 168,
    resumeMinGapSec: 0,
  });

  // 1) core.js：账号冷却/停用时，强粘性锁仍锁在原账号不自动切；改为 stickyFailover=true 则自动切 b@x
  await rot.reportOutcome('a@x', { ok: false, status: 429, rawText: 'RESOURCE_EXHAUSTED', model: 'gemini-4-neon-low' });
  const stCool = store.readState();
  stCool.agents = { s1: { email: 'a@x', startedAt: new Date().toISOString() } };
  stCool.sessionSticky = { 'conv-lock': { email: 'a@x', updatedAt: new Date().toISOString() } };
  const accounts = store.listAccounts();
  const strictCfg = store.readConfig();
  const lockedAgent = chooseAccountForAgent({ accounts, state: stCool, cfg: strictCfg, agentId: 's1' });
  assert.deepEqual(lockedAgent, { email: 'a@x', reason: 'sticky-locked', usable: false });
  const lockedConv = chooseAccountForAgent({ accounts, state: stCool, cfg: strictCfg, sessionId: 'conv-lock' });
  assert.deepEqual(lockedConv, { email: 'a@x', reason: 'session-sticky-locked', usable: false });

  const autoCfg = normalizeConfig({ ...strictCfg, stickyFailover: true });
  const autoFailover = chooseAccountForAgent({ accounts, state: stCool, cfg: autoCfg, agentId: 's1' });
  assert.equal(autoFailover.email, 'b@x', '默认 stickyFailover=true 遇到不可用账号应自动切到 b@x');
  await rot.clearCooldown('a@x');

  // 2) ACP 中间层：强粘性锁下账号进入冷却后，发新一轮不自动切号；手动 moveAgent 改绑后下一轮立即生效！
  const agyBin = path.join(env.paths.root, 'fake-agy.sh');
  fs.writeFileSync(agyBin, `#!/usr/bin/env bash\nexec "${process.execPath}" "${FAKE_AGY}" "$@"\n`, { mode: 0o755 });
  const exFile = path.join(env.paths.root, 'ex.json');
  fs.writeFileSync(exFile, '[]');
  const fakeEnv = { ...process.env, FAKE_GEMINI_DIR: env.paths.geminiDir, FAKE_AGY_DIR: env.paths.agyDir, FAKE_EXHAUSTED: exFile, FAKE_CONV: path.join(env.paths.root, 'conv.json') };

  const assigned = await rot.assignAgent({ agentId: 'strict-1', pid: process.pid, paseo: false, proxy: true });
  const input = new PassThrough();
  const output = new PassThrough();
  const proxy = createAcpProxy({ rotator: rot, key: assigned.key, email: assigned.email, appDataDir: assigned.appDataDir, agyBin, input, output, env: fakeEnv, logPollMs: 60_000, killGraceMs: 300, replayQuietMs: 60, replayMaxMs: 500, log: () => {} });
  t.after(() => proxy.stop());
  const waiters = [];
  readline.createInterface({ input: output }).on('line', line => {
    const msg = JSON.parse(line);
    for (const w of [...waiters]) {
      if (w.match(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
    }
  });
  let seq = 0;
  const req = (method, params) => {
    const id = ++seq;
    const p = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 10_000);
      waiters.push({ match: m => m.id === id, resolve: m => { clearTimeout(timer); resolve(m); } });
    });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return p;
  };

  await req('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const created = await req('session/new', { cwd: env.paths.root, mcpServers: [] });
  const convId = created.result.sessionId;
  const orig = proxy.email;
  const alt = orig === 'a@x' ? 'b@x' : 'a@x';

  // 原账号触发 429 冷却且假 agy 模拟额度报错 → 强粘性锁禁止自动换号，把错误交还客户端并保留原账号
  await rot.reportOutcome(orig, { ok: false, status: 429, rawText: 'RESOURCE_EXHAUSTED', model: 'gemini-4-neon-low' });
  fs.writeFileSync(exFile, JSON.stringify([orig]));
  const errTurn = await req('session/prompt', { sessionId: convId, prompt: [{ type: 'text', text: 'hit-limit' }] });
  assert.ok(errTurn.error, '强粘性锁下原账号不可用不应自动切号，应将报错交还客户端');
  assert.equal(proxy.email, orig, '强粘性锁下不得自动切换账号');
  assert.ok(store.readEvents(20).some(e => e.type === 'sticky-hold'), '应记录强粘性锁定事件');

  // ToS 403 在强粘性锁下也不自动迁移该会话
  await rot.reportOutcome(orig, {
    ok: false,
    status: 403,
    rawText: JSON.stringify({ error: { code: 403, message: 'This service has been disabled in this account for violation of Terms of Service.' } }),
  });
  assert.equal(store.readState().agents['strict-1'].email, orig, '强粘性锁下 ToS 封禁也不得自动改绑，保留待手动切换');

  // 人工手动改绑（moveAgent）必须放行，且下一轮立即切到 alt 并成功完成！
  await rot.moveAgent('strict-1', alt);
  const okTurn = await req('session/prompt', { sessionId: convId, prompt: [{ type: 'text', text: 'after-manual-move' }] });
  assert.equal(okTurn.result?.stopReason, 'end_turn');
  assert.equal(proxy.email, alt, '手动改绑后下一轮必须顺利切换到目标账号');
  assert.equal(store.readState().sessionSticky[convId]?.email, alt);
  proxy.stop();

  // 3) 切回默认 stickyFailover=true 后，同会话再遇不可用（如 503 爆发冷却或额度耗尽）立即自动切回健康账号！
  await rot.setDisabled(orig, false);
  await rot.clearCooldown(orig);
  store.writeConfig({ stickyFailover: true });
  const p2Assign = await rot.assignAgent({ agentId: 'strict-1', pid: process.pid, paseo: false, proxy: true });
  assert.equal(p2Assign.email, alt, '恢复 stickyFailover=true 后，健康绑定仍粘在 alt');
  await rot.reportOutcome(alt, { ok: false, status: 429, rawText: 'RESOURCE_EXHAUSTED', model: 'gemini-4-neon-low' });
  const p3Assign = await rot.assignAgent({ agentId: 'strict-1', pid: process.pid, paseo: false, proxy: true });
  assert.equal(p3Assign.email, orig, '默认 stickyFailover=true 下原账号冷却后自动切换到健康账号');

  env.cleanup();
});

test('google.js：识别影子封 403 TOS_VIOLATION（结构化 reason 与文本），文本带 (code 403) 时不再当网络错误', () => {
  const body = { error: { code: 403, status: 'PERMISSION_DENIED', message: 'The caller does not have permission', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'TOS_VIOLATION' }] } };
  assert.equal(google.classifyUpstreamError({ status: 403, body, rawText: JSON.stringify(body) }).kind, 'tos_suspended');
  assert.equal(google.classifyUpstreamError({ status: 403, rawText: JSON.stringify(body) }).kind, 'tos_suspended', '只有原始响应体也能认');
  assert.equal(google.classifyUpstreamError({ message: '⚠ PERMISSION_DENIED (code 403): TOS_VIOLATION' }).kind, 'tos_suspended');
  assert.equal(google.classifyUpstreamError({ message: '403 TOS_VIOLATION' }).kind, 'tos_suspended');
  assert.equal(google.classifyUpstreamError({ message: '⚠ PERMISSION_DENIED (code 403): The caller does not have permission' }), null, '认不出的 403 不当网络错误');
  assert.equal(google.classifyUpstreamError({ status: 0, error: 'x', message: 'read ECONNRESET' }).kind, 'network', '真正的连接错误仍是网络');
  assert.equal(google.classifyUpstreamError({ status: 429, message: 'TOS_VIOLATION' })?.kind === 'tos_suspended', false, '非 403 状态不判 ToS');
  assert.ok(google.isTosLogLine('E1126 16:00:00.000000 1 errorreport.go:282] generating: transport error (PermissionDenied, HTTP 403): TOS_VIOLATION'));
  assert.ok(!google.isTosLogLine('I1126 16:00:00.000000 1 monitor] reason="TOS_VIOLATION mentioned in prompt"'), '只看 E/W 级别');
  // 状态未知时，裸词 TOS_VIOLATION 要带 403 / PERMISSION_DENIED 才算：工具输出或提示词里提到它不能把账号停掉
  assert.notEqual(google.classifyUpstreamError({ message: '⚠ tool failed: grep TOS_VIOLATION google.js' })?.kind, 'tos_suspended');
  assert.ok(!google.isTosLogLine('E1126 16:00:00.000000 1 tool.go:10] bash exited 1: rg TOS_VIOLATION'));
  assert.equal(google.classifyUpstreamError({ status: 403, message: 'TOS_VIOLATION' }).kind, 'tos_suspended', '已知 403 时裸词即可');
});
