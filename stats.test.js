import assert from 'node:assert/strict';
import test from 'node:test';
import { errorKind, pageRequests, percentiles, summarize, usageBreakdown } from './stats.js';

const now = Date.parse('2026-11-22T12:00:00Z');
const rec = (minAgo, extra) => ({ at: new Date(now - minAgo * 60_000).toISOString(), durationMs: 1000, turnId: `t${minAgo}`, attempt: 1, key: 's1', account: 'a@x', model: 'm1', outcome: 'ok', usage: { input: 100, cachedRead: 300, output: 10, thought: 0, total: 410 }, ...extra });

test('summarize：一轮以最后一次尝试为准；成功率不含取消；缓存命中率按 token 计', () => {
  const records = [
    rec(2000), // 超出 24h，不计
    rec(50, { turnId: 'x', outcome: 'error', errorCode: 'RESOURCE_EXHAUSTED', usage: null }),
    rec(49, { turnId: 'x', attempt: 2, account: 'b@x', durationMs: 3000 }),
    rec(30, { outcome: 'cancelled', usage: null }),
    rec(10, { outcome: 'error', errorCode: 'UNAVAILABLE', usage: null }),
    rec(5, { model: 'm2', usage: { input: 300, cachedRead: 100, output: 5, thought: 1, total: 406 } }),
  ];
  const s = summarize(records, { range: '24h', now });
  assert.deepEqual({ ...s.turns, successRate: undefined }, { total: 4, ok: 2, error: 1, cancelled: 1, continued: 1, successRate: undefined });
  assert.equal(s.turns.successRate, 2 / 3);
  assert.equal(s.totals.attempts, 5);
  assert.equal(s.totals.successRate, 2 / 4);
  assert.equal(s.totals.input, 400);
  assert.equal(s.totals.cachedRead, 400);
  assert.equal(s.totals.cacheHitRate, 0.5);
  assert.deepEqual(s.errors.map(e => [e.code, e.label, e.count]).sort(), [['quota', '额度用尽', 1], ['unavailable', '服务不可用', 1]]);
  assert.deepEqual(s.byAccount.map(a => [a.key, a.attempts]).sort(), [['a@x', 4], ['b@x', 1]]);
  assert.equal(s.duration.n, 2);
  assert.equal(s.series.length, 25);
  assert.equal(s.series.reduce((n, b) => n + b.attempts, 0), 5);
});

test('pageRequests：最新在前，按 at 游标翻页并过滤', () => {
  const records = [rec(5), rec(4, { account: 'b@x' }), rec(3), rec(2), rec(1)];
  const p1 = pageRequests(records, { account: 'a@x' }, 2);
  assert.equal(p1.total, 4);
  assert.ok(p1.hasMore);
  assert.deepEqual(p1.items.map(r => r.turnId), ['t1', 't2']);
  const p2 = pageRequests(records, { account: 'a@x', before: p1.items.at(-1).at }, 2);
  assert.deepEqual(p2.items.map(r => r.turnId), ['t3', 't5']);
  assert.equal(p2.hasMore, false);
  // summary 是整个筛选结果的汇总，翻页不变
  assert.equal(p2.total, 4);
  assert.equal(p2.summary.attempts, 4);
  assert.equal(p2.summary.cacheHitRate, 0.75);
});

test('errorKind：按文案归类 agy 的报错', () => {
  const e = error => errorKind({ outcome: 'error', errorCode: '', error });
  assert.equal(e('⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h6m16s.'), 'quota');
  assert.equal(errorKind({ outcome: 'error', errorCode: 'RESOURCE_EXHAUSTED', error: '' }), 'quota');
  assert.equal(e('There was a network issue connecting to the server.'), 'network');
  assert.equal(e('⚠ UNAVAILABLE (code 503): The service is currently unavailable.'), 'unavailable');
  assert.equal(e('⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.'), 'region');
  assert.equal(e('something odd'), 'other');
  assert.equal(errorKind({ outcome: 'ok' }), '');
  const p = pageRequests([rec(2, { outcome: 'error', error: 'There was a network issue' }), rec(1)], { kind: 'network' });
  assert.deepEqual(p.items.map(r => r.errorKind), ['network']);
});

test('percentiles', () => {
  assert.equal(percentiles([]), null);
  assert.deepEqual(percentiles([5, 1, 3, 2, 4, 6, 7, 8, 9, 10]), { n: 10, min: 1, p50: 5, p90: 9, max: 10, mean: 6 });
});

test('usageBreakdown：agy 的 outputTokens 已含 thoughtTokens，不重复统计 output 和 total', () => {
  // 真实 agy 数据：input + cachedRead + output === total
  const b = usageBreakdown({ input: 55810, cachedRead: 1780531, output: 15293, thought: 7894, total: 1851634 });
  assert.equal(b.includesThought, true);
  assert.equal(b.output, 15293);
  assert.equal(b.visibleOutput, 15293 - 7894);
  assert.equal(b.thought, 7894);
  assert.equal(b.input + b.cachedRead + b.output, b.total);
  // output 不含 thought 的旧口径（input + cachedRead + output + thought === total）也能兼容
  const sep = usageBreakdown({ input: 300, cachedRead: 100, output: 5, thought: 1, total: 406 });
  assert.equal(sep.includesThought, false);
  assert.equal(sep.output, 6);
  assert.equal(sep.visibleOutput, 5);
  assert.equal(sep.thought, 1);
  // summarize 汇总后各分项之和等于 total
  const s = summarize([rec(5, { usage: { input: 55810, cachedRead: 1780531, output: 15293, thought: 7894, total: 1851634 } })], { range: '24h', now });
  assert.equal(s.totals.output, 15293);
  assert.equal(s.totals.visibleOutput, 7399);
  assert.equal(s.totals.thought, 7894);
  assert.equal(s.totals.input + s.totals.cachedRead + s.totals.output, s.totals.total);
});

test('errorKind：v1internal URL 不误判为 INTERNAL，准确区分网络错误与 Bad Gateway', () => {
  const e = error => errorKind({ outcome: 'error', errorCode: '', error });
  const base = '⚠ agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": ';
  assert.equal(e(`${base}unexpected EOF`), 'network');
  assert.equal(e(`${base}TLS handshake timeout`), 'network');
  assert.equal(e(`${base}context deadline exceeded`), 'network');
  assert.equal(e(`${base}Bad Gateway`), 'unavailable');
  assert.equal(e('⚠ INTERNAL (code 500): Internal error encountered.'), 'unavailable');
  assert.equal(e('⚠ UNAUTHENTICATED (code 401): invalid credentials'), 'auth');
});

test('usageBreakdown 与 summarize：取消/中断轮次缺 usage 时从 steps 补回总量，不污染缓存命中率', () => {
  const cancelledWithSteps = rec(15, { outcome: 'cancelled', usage: null, steps: [[10, 50_000], [40, 150_000]] });
  const b = usageBreakdown(cancelledWithSteps.usage, cancelledWithSteps.steps);
  assert.equal(b.estimated, true);
  assert.equal(b.total, 200_000);
  const normal = rec(5, { usage: { input: 100, cachedRead: 900, output: 20, thought: 0, total: 1020 } });
  const s = summarize([cancelledWithSteps, normal], { range: '24h', now });
  assert.equal(s.totals.estimated, 200_000);
  assert.equal(s.totals.total, 201_020);
  assert.equal(s.totals.cacheHitRate, 0.9, '未拆分轮次不拉低缓存命中率');
  const page = pageRequests([cancelledWithSteps, normal], {}, 10);
  assert.equal(page.items.find(x => x.outcome === 'cancelled').estimatedTokens, 200_000);
  assert.equal(page.summary.estimated, 200_000);
});
