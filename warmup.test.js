import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_CONFIG,
  isWarmupEnabled,
  isWindowUnused,
  normalizeConfig,
  pickWarmupModel,
  updateWarmupTracking,
  warmupCandidate,
} from './core.js';
import * as google from './google.js';
import { createDaemon, TOKEN_HEADER } from './server.js';
import { Rotator } from './service.js';
import { Store, defaultPaths } from './store.js';

const MIN = 60_000;
const H = 3600_000;
const T0 = Date.parse('2026-12-08T10:00:00.000Z');
const iso = ms => new Date(ms).toISOString();

function makeTempStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rotate-warmup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = defaultPaths({
    HOME: root,
    AGY_ROTATE_AGY_DIR: path.join(root, 'agy'),
    AGY_ROTATE_CONFIG_DIR: path.join(root, 'config'),
    AGY_ROTATE_STATE_DIR: path.join(root, 'state'),
  });
  return { root, paths, store: new Store(paths) };
}

function seedAccount(store, email, { access = 'tok-1', refresh = 'ref-1', disabled = false, autoWarmup } = {}) {
  const acc = {
    email,
    disabled,
    addedAt: iso(T0 - 48 * H),
    tokenFile: {
      token: { access_token: access, refresh_token: refresh, expiry: iso(T0 + 2 * H) },
      id_token_email: email,
    },
    access: { token: access, expiresAt: iso(T0 + 2 * H) },
  };
  if (autoWarmup !== undefined) acc.autoWarmup = autoWarmup;
  store.saveAccount(acc);
}

test('isWarmupEnabled + normalizeConfig：默认关闭，支持全局一键开启与按账号覆盖', () => {
  assert.equal(DEFAULT_CONFIG.autoWarmup, false);
  assert.equal(DEFAULT_CONFIG.warmupIdleMin, 60);
  const def = normalizeConfig({});
  assert.equal(def.autoWarmup, false);
  assert.equal(def.warmupIdleMin, 60);
  assert.equal(normalizeConfig({ warmupIdleMin: 1 }).warmupIdleMin, 5);
  assert.equal(normalizeConfig({ warmupIdleMin: 9999 }).warmupIdleMin, 1440);

  assert.equal(isWarmupEnabled({ email: 'a@x' }, def), false);
  assert.equal(isWarmupEnabled({ email: 'a@x', autoWarmup: true }, def), true, '全局关闭时单账号开启生效');
  const on = normalizeConfig({ autoWarmup: true });
  assert.equal(isWarmupEnabled({ email: 'a@x' }, on), true, '全局开启时未覆写账号默认开启');
  assert.equal(isWarmupEnabled({ email: 'a@x', autoWarmup: false }, on), false, '全局开启时单账号关闭生效');
});

test('pickWarmupModel：按额度组挑最低开销可用模型，避开禁用模型并兼容模型池', () => {
  const models = {
    enabled: ['gemini-4-neon-low', 'gemini-4-carbon-low', 'gemini-4-neon-high', 'claude-sonnet-5-5-low'],
    disabled: [],
  };
  assert.equal(pickWarmupModel(models, 'gemini', DEFAULT_CONFIG), 'gemini-4-neon-low');
  assert.equal(pickWarmupModel(models, 'gemini', { ...DEFAULT_CONFIG, modelPoolModel: 'gemini-4-carbon-high' }), 'gemini-4-carbon-low');
  assert.equal(pickWarmupModel(models, 'partner', DEFAULT_CONFIG), 'claude-sonnet-5-5-low');
  assert.equal(
    pickWarmupModel({ enabled: ['gemini-4-hydrogen-low'], disabled: ['gemini-4-neon', 'gemini-4-carbon'] }, 'gemini', DEFAULT_CONFIG),
    'gemini-4-hydrogen-low',
  );
});

test('isWindowUnused / updateWarmupTracking / warmupCandidate：准确识别重置后闲置满 1 小时与护栏', () => {
  const cfg = normalizeConfig({ autoWarmup: true, warmupIdleMin: 60 });
  const acc = { email: 'a@x', disabled: false };

  // 1) 活跃消耗中的窗口（resetAt 未到、remaining 80%）：不预热，并记录 trackedReset
  const activeQuota = {
    checkedAt: iso(T0),
    groups: { gemini: { fiveHour: { remaining: 0.8, resetAt: iso(T0 + 2 * H) }, weekly: { remaining: 0.9, resetAt: iso(T0 + 5 * 24 * H) } } },
  };
  const meta1 = updateWarmupTracking({ prevMeta: { paidTier: 'Google AI Pro' }, quota: activeQuota, now: T0 });
  assert.equal(meta1.warmup.trackedReset.gemini, iso(T0 + 2 * H));
  assert.equal(warmupCandidate({ account: acc, meta: meta1, quota: activeQuota, cfg, now: T0 + 30 * MIN }).due, false);

  // 2) 刚过重置时刻 30 分钟（< 60m）：继续等待
  const wait30 = warmupCandidate({ account: acc, meta: meta1, quota: activeQuota, cfg, now: T0 + 2 * H + 30 * MIN });
  assert.equal(wait30.due, false);
  assert.equal(wait30.reason, 'waiting-idle');

  // 3) 过了重置时刻 65 分钟（>= 60m）且期间没有服务过请求：满足自动预热条件，并要求先现查额度
  const due65 = warmupCandidate({ account: acc, meta: meta1, quota: activeQuota, cfg, now: T0 + 2 * H + 65 * MIN });
  assert.equal(due65.due, true);
  assert.equal(due65.group, 'gemini');
  assert.equal(due65.needsFreshCheck, true);
  assert.equal(due65.reason, 'reset-passed');

  // 4) 若在重置后 10 分钟实际用过（lastServedAt > resetAt）：不触发预热
  const servedMeta = { ...meta1, lastServedAt: iso(T0 + 2 * H + 10 * MIN) };
  assert.equal(warmupCandidate({ account: acc, meta: servedMeta, quota: activeQuota, cfg, now: T0 + 2 * H + 65 * MIN }).due, false);

  // 5) 刚预热过（90 分钟冷却内）：即使剩余仍是 100% 也不重复触发
  const cooledMeta = { ...meta1, warmup: { ...meta1.warmup, lastAt: iso(T0 + 2 * H + 65 * MIN) } };
  const cooled = warmupCandidate({ account: acc, meta: cooledMeta, quota: activeQuota, cfg, now: T0 + 3 * H });
  assert.equal(cooled.due, false);
  assert.equal(cooled.reason, 'cooldown');

  // 6) 已锁定 resetAt（比如 20 分钟前刚预热，resetAt 距离 checkedAt 仅 4h40m，非浮动）：不视为未使用
  const lockedCheck = isWindowUnused(
    { remaining: 1, resetAt: iso(T0 + 4 * H + 40 * MIN) },
    'fiveHour',
    { checkedAtMs: T0, now: T0 },
  );
  assert.equal(lockedCheck.unused, false);

  // 6b) Google 实测预热 51 token 后返回 0.99998856（< 1）：即使刚过 1 秒，也立即判定为已开始计时
  assert.equal(
    isWindowUnused({ remaining: 0.99998856, resetAt: iso(T0 + 5 * H) }, 'fiveHour', { checkedAtMs: T0, now: T0 }).unused,
    false,
  );

  // 7) Starter 账号在默认不调度时跳过
  const starterMeta = { ...meta1, paidTier: 'Antigravity Starter Quota' };
  assert.equal(warmupCandidate({ account: acc, meta: starterMeta, quota: activeQuota, cfg, now: T0 + 2 * H + 65 * MIN }).reason, 'starter');
});

test('google.warmupGenerate：按官方 CLI 协议发极轻 SSE 请求并解析 usageMetadata', async () => {
  let seen = null;
  const mockFetch = async (url, init) => {
    seen = { url, headers: init.headers, body: JSON.parse(init.body) };
    const sse = [
      `data: ${JSON.stringify({ response: { modelVersion: 'gemini-4-neon-low', candidates: [{ content: { parts: [{ text: 'hi' }] } }] } })}`,
      `data: ${JSON.stringify({ response: { usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 } } })}`,
      'data: [DONE]',
      '',
    ].join('\n');
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const r = await google.warmupGenerate('tok-xyz', 'proj-1', 'gemini-4-neon-low', { fetchImpl: mockFetch });
  assert.equal(seen.url, `${google.INFERENCE_HOST}/v1internal:streamGenerateContent?alt=sse`);
  assert.equal(seen.headers.Authorization, 'Bearer tok-xyz');
  assert.equal(seen.body.project, 'proj-1');
  assert.equal(seen.body.model, 'gemini-4-neon-low');
  assert.equal(seen.body.userAgent, 'antigravity');
  assert.equal(seen.body.requestType, 'agent');
  assert.equal(seen.body.request.generationConfig.maxOutputTokens, 16);
  assert.equal(r.totalTokens, 16);
  assert.equal(r.text, 'hi');
});

test('Rotator.warmupTick + warmupAccount：自动预热先复查实时额度、发极轻请求后刷新窗口并进入冷却；已外部使用时跳过', async t => {
  const { store } = makeTempStore(t);
  let now = T0;
  seedAccount(store, 'idle@x', { autoWarmup: true });
  seedAccount(store, 'external@x', { autoWarmup: true });
  seedAccount(store, 'off@x'); // 默认关闭，全局也关闭

  const staleCheckedAt = iso(now - 3 * H);
  const pastResetAt = iso(now - 70 * MIN); // 70 分钟前重置
  await store.updateState(s => {
    s.active = 'off@x';
    for (const email of ['idle@x', 'external@x', 'off@x']) {
      s.meta[email] = {
        project: 'aicode-consumers',
        paidTier: 'Google AI Pro',
        assistCheckedAt: iso(now),
        models: { enabled: ['gemini-4-neon-low', 'gemini-4-neon-high'], disabled: [], checkedAt: iso(now) },
      };
      s.quota[email] = {
        checkedAt: staleCheckedAt,
        source: 'summary',
        groups: {
          gemini: {
            fiveHour: { remaining: 0.6, resetAt: pastResetAt },
            weekly: { remaining: 0.8, resetAt: iso(now + 5 * 24 * H) },
          },
        },
      };
    }
  });

  const warmedEmails = [];
  let idleWarmed = false;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    if (u.includes(':retrieveUserQuotaSummary')) {
      const auth = init.headers.Authorization;
      // 区分哪个账号：这里用不同 token
      if (auth === 'Bearer tok-ext') {
        // external@x 已被别的机器使用了（remaining 92%，resetAt 锁定在 4h 后）
        return new Response(JSON.stringify({
          groups: [{
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.92, resetTime: iso(now + 4 * H) },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.78, resetTime: iso(now + 5 * 24 * H) },
            ],
          }],
        }), { status: 200 });
      }
      // idle@x：预热前满额浮动（now + 5h），预热后剩余 0.9995 且锁定 resetTime
      return new Response(JSON.stringify({
        groups: [{
          displayName: 'Gemini Models',
          buckets: [
            {
              bucketId: 'gemini-5h',
              window: '5h',
              remainingFraction: idleWarmed ? 0.9995 : 1,
              resetTime: idleWarmed ? iso(now + 5 * H - 1000) : iso(now + 5 * H),
            },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: idleWarmed ? 0.9998 : 1, resetTime: iso(now + 7 * 24 * H) },
          ],
        }],
      }), { status: 200 });
    }
    if (u.includes(':streamGenerateContent')) {
      warmedEmails.push({ auth: init.headers.Authorization, model: body.model });
      idleWarmed = true;
      const sse = `data: ${JSON.stringify({ response: { modelVersion: body.model, candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } } })}\n\n`;
      return new Response(sse, { status: 200 });
    }
    throw new Error(`unexpected url: ${u}`);
  };
  // 给两个账号不同 access token 以便 mock 区分
  seedAccount(store, 'idle@x', { access: 'tok-idle', autoWarmup: true });
  seedAccount(store, 'external@x', { access: 'tok-ext', autoWarmup: true });

  const rotator = new Rotator({ store, fetchImpl, now: () => now, clientSecret: 'sec' });
  const results = await rotator.warmupTick({ limit: 5 });

  assert.equal(warmedEmails.length, 1, '只应对真正闲置满额的 idle@x 发一次预热请求');
  assert.equal(warmedEmails[0].auth, 'Bearer tok-idle');
  assert.equal(warmedEmails[0].model, 'gemini-4-neon-low');

  const rIdle = results.find(r => r.email === 'idle@x');
  const rExt = results.find(r => r.email === 'external@x');
  assert.equal(rIdle?.action, 'warmed');
  assert.equal(rIdle?.totalTokens, 12);
  assert.equal(rIdle?.after?.fiveHour?.remaining, 0.9995);
  assert.equal(rExt?.action, 'already-active', 'external@x 实查已在使用中，跳过不发请求');
  assert.equal(results.some(r => r.email === 'off@x'), false, 'off@x 未开启预热，不应进入扫描');

  // 立刻再跑一次 warmupTick：idle@x 进入冷却且窗口已开始，不应重复触发
  const second = await rotator.warmupTick({ limit: 5 });
  assert.equal(second.length, 0);

  // 事件日志应记录 warmup
  assert.ok(store.readEvents(10).some(e => e.type === 'warmup' && e.email === 'idle@x'));
});

test('守护进程 API：支持全局一键开关、单账号开关与 POST /api/accounts/:email/warmup 手动预热', async t => {
  const { paths, store } = makeTempStore(t);
  const realNow = Date.now();
  store.saveAccount({
    email: 'u@x',
    disabled: false,
    addedAt: iso(realNow - 48 * H),
    tokenFile: {
      token: { access_token: 'tok-u', refresh_token: 'ref-u', expiry: iso(realNow + 2 * H) },
      id_token_email: 'u@x',
    },
    access: { token: 'tok-u', expiresAt: iso(realNow + 2 * H) },
  });
  await store.updateState(s => {
    s.active = 'u@x';
    s.meta['u@x'] = {
      project: 'aicode-consumers',
      paidTier: 'Google AI Ultra',
      assistCheckedAt: iso(realNow),
      models: { enabled: ['gemini-4-neon-low'], disabled: [], checkedAt: iso(realNow) },
    };
    s.quota['u@x'] = {
      checkedAt: iso(realNow),
      source: 'summary',
      groups: { gemini: { fiveHour: { remaining: 1, resetAt: iso(realNow + 5 * H) } } },
    };
  });
  let genCount = 0;
  const fetchImpl = async url => {
    const u = String(url);
    if (u.includes(':streamGenerateContent')) {
      genCount += 1;
      const sse = `data: ${JSON.stringify({ response: { modelVersion: 'gemini-4-neon-low', usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10 } } })}\n\n`;
      return new Response(sse, { status: 200 });
    }
    if (u.includes(':retrieveUserQuotaSummary')) {
      return new Response(JSON.stringify({
        groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.999, resetTime: iso(realNow + 5 * H) }] }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ models: { 'gemini-4-neon-low': { disabled: false } } }), { status: 200 });
  };
  const daemon = createDaemon({ paths, fetchImpl, port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());
  const headers = { [TOKEN_HEADER]: daemon.token, 'Content-Type': 'application/json' };
  const base = `http://127.0.0.1:${daemon.port}`;

  // 1) 全局一键开启 autoWarmup + 修改 warmupIdleMin
  const cfgRes = await fetch(`${base}/api/config`, { method: 'PUT', headers, body: JSON.stringify({ autoWarmup: true, warmupIdleMin: 45 }) });
  assert.equal(cfgRes.status, 200);
  const cfgBody = await cfgRes.json();
  assert.equal(cfgBody.autoWarmup, true);
  assert.equal(cfgBody.warmupIdleMin, 45);

  // 2) 单账号覆盖关闭 autoWarmup
  const setRes = await fetch(`${base}/api/accounts/${encodeURIComponent('u@x')}/settings`, { method: 'PUT', headers, body: JSON.stringify({ autoWarmup: false }) });
  assert.equal(setRes.status, 200);
  const stRes = await fetch(`${base}/api/status`, { headers });
  const snap = await stRes.json();
  const u = snap.accounts.find(a => a.email === 'u@x');
  assert.equal(u.autoWarmup, false);
  assert.equal(u.effectiveWarmup, false);

  // 3) 手动立即预热
  const wmRes = await fetch(`${base}/api/accounts/${encodeURIComponent('u@x')}/warmup`, { method: 'POST', headers, body: '{}' });
  assert.equal(wmRes.status, 200);
  const wmBody = await wmRes.json();
  assert.equal(wmBody.action, 'warmed');
  assert.equal(wmBody.totalTokens, 10);
  assert.equal(genCount, 1);

  // 4) 批量一键手动预热：刚预热过的 u@x（remaining=0.999）已计时，应自动跳过不重复发请求
  const allRes = await fetch(`${base}/api/warmup-all`, { method: 'POST', headers, body: '{}' });
  assert.equal(allRes.status, 200);
  const allBody = await allRes.json();
  assert.equal(allBody.warmed, 0);
  assert.equal(allBody.alreadyActive, 1);
  assert.equal(genCount, 1);
});
