import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateAccount, estimatePool, fitCapacity, intervals, quotaSeries, readingsOf, segments, weightedUsage } from './capacity.js';

const H = 3600_000;
const T0 = Date.parse('2026-11-20T00:00:00Z');
const iso = t => new Date(t).toISOString();

// 模拟一个账号：Gemini 5h 窗口真实容量 capUnits（等效输入 token），每 10 分钟查一次额度，期间有若干轮请求
function simulate({ capUnits = 2_000_000, hours = 20, external = [], seed = 3, email = 'a@x', startAt = T0 } = {}) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const history = [];
  const records = [];
  let windowStart = null;
  let used = 0;
  for (let t = startAt; t < startAt + hours * H; t += 10 * 60_000) {
    if (windowStart !== null && t >= windowStart + 5 * H) { windowStart = null; used = 0; }
    // 这 10 分钟里的请求（结束时间落在区间内）
    if (rnd() < 0.7) {
      const usage = { input: Math.round(5000 + rnd() * 20000), cachedRead: Math.round(rnd() * 200000), output: Math.round(500 + rnd() * 4000), thought: Math.round(rnd() * 1000) };
      usage.total = usage.input + usage.cachedRead + usage.output;
      const end = t + 2 * 60_000 + rnd() * 7 * 60_000;
      if (windowStart === null) windowStart = end - 60_000;
      records.push({ at: iso(end), startedAt: iso(end - 60_000), account: email, model: 'gemini-4-neon-high', outcome: 'ok', usage });
      used += weightedUsage(usage) / capUnits;
    }
    const ext = external.find(e => t >= e.at && t < e.at + 10 * 60_000);
    if (ext) { if (windowStart === null) windowStart = t; used += ext.rise; }
    const reading = t + 10 * 60_000;
    const remaining = Math.max(0, 1 - used);
    const resetAt = windowStart === null ? reading + 5 * H : windowStart + 5 * H;
    history.push({ at: iso(reading), email, groups: { gemini: { fiveHour: { remaining, resetAt: iso(resetAt) }, weekly: { remaining: 0.8, resetAt: iso(T0 + 5 * 86400_000) } } } });
  }
  return { history, records, now: startAt + hours * H };
}

test('weightedUsage：缓存读 0.1、输出与思考 6 倍', () => {
  assert.equal(weightedUsage({ input: 100, cachedRead: 1000, output: 10, thought: 5 }), 100 + 100 + 60 + 30);
  assert.equal(weightedUsage(null), 0);
});

test('segments：重置时间变化或剩余回升就另起一段', () => {
  const r = [
    { t: 1, remaining: 1, resetAt: 1000 }, { t: 2, remaining: 0.9, resetAt: 1000 + 60_000 }, { t: 3, remaining: 0.8, resetAt: 1000 },
    { t: 4, remaining: 0.95, resetAt: 1000 }, // 提前重置
    { t: 5, remaining: 0.9, resetAt: 9_000_000 },
  ];
  assert.deepEqual(segments(r).map(s => s.length), [3, 1, 1]);
  assert.deepEqual(segments([{ t: 1, remaining: 0.9, resetAt: null }, { t: 2, remaining: 0.8, resetAt: null }, { t: 3, remaining: 1, resetAt: null }]).map(s => s.length), [2, 1]);
});

test('estimateAccount：从读数增量与用量估出 5h 容量，换算成 token', () => {
  const sim = simulate();
  const est = estimateAccount({ email: 'a@x', ...sim });
  const e = est.gemini.fiveHour;
  assert.equal(e.fit, 'ok');
  assert.ok(Math.abs(e.units / 2_000_000 - 1) < 0.05, `units=${e.units}`);
  assert.ok(e.unitsLo <= e.units && e.units <= e.unitsHi);
  assert.ok(e.tokens > e.units, 'token 总量大于等效输入 token（缓存读多）');
  assert.equal(e.confidence, 'high');
  assert.ok(e.evidence.windows >= 2);
  assert.ok(e.evidence.externalShare < 0.01);
  // 周窗口一直 80%，没有增量：数据不足
  assert.equal(est.gemini.weekly.fit, 'insufficient');
});

test('estimateAccount：空闲时别处的用量计入外部占比，不压低容量', () => {
  const sim = simulate({ hours: 30, seed: 11, external: [{ at: T0 + 26 * H, rise: 0.2 }] });
  // 让外部用量落在没有请求的区间：去掉那个区间的请求
  sim.records = sim.records.filter(r => Math.abs(Date.parse(r.at) - (T0 + 26 * H + 5 * 60_000)) > 6 * 60_000);
  const e = estimateAccount({ email: 'a@x', ...sim }).gemini.fiveHour;
  assert.equal(e.fit, 'ok');
  assert.ok(Math.abs(e.units / 2_000_000 - 1) < 0.08, `units=${e.units}`);
  assert.ok(e.evidence.externalShare > 0.02);
});

test('fitCapacity：增量不足 3 个百分点为数据不足；读到 0 的区间不算', () => {
  assert.equal(fitCapacity([{ from: 0, to: 1, rise: 0.01, usage: 100, endRemaining: 0.99, segIndex: 0 }], 1).status, 'insufficient');
  const fit = fitCapacity([
    { from: 0, to: 1, rise: 0.1, usage: 1000, endRemaining: 0.9, segIndex: 0 },
    { from: 1, to: 2, rise: 0.1, usage: 1000, endRemaining: 0.8, segIndex: 0 },
    { from: 2, to: 3, rise: 0.8, usage: 99999, endRemaining: 0, truncated: true, segIndex: 0 },
  ], 3);
  assert.equal(fit.status, 'ok');
  assert.equal(fit.units, 10000);
  assert.equal(fit.confidence, 'medium'); // 只有一个窗口
});

test('intervals：窗口起点在用量记录范围内时，补一段从 100% 到第一次读数', () => {
  const resetAt = T0 + 6 * H;
  const readings = [{ t: T0 + 2 * H, remaining: 0.9, resetAt }];
  const records = [{ at: iso(T0 + 1.5 * H), startedAt: iso(T0 + 1.4 * H), usage: { input: 1000, cachedRead: 0, output: 0, thought: 0, total: 1000 } }];
  const ivs = intervals(readings, records, 'fiveHour', { coveredSince: T0 });
  assert.equal(ivs.length, 1);
  assert.ok(ivs[0].origin);
  assert.ok(Math.abs(ivs[0].rise - 0.1) < 1e-9);
  assert.equal(ivs[0].usage, 1000);
  // 记录开始得比窗口起点晚：不知道全部用量，不补
  assert.equal(intervals(readings, records, 'fiveHour', { coveredSince: T0 + 1.2 * H }).length, 0);
});

test('当前窗口：按最近 1 小时的速度预测用尽时刻', () => {
  const resetAt = T0 + 4 * H;
  const history = [0, 1, 2, 3, 4, 5, 6].map(i => ({ at: iso(T0 + i * 10 * 60_000), email: 'a@x', groups: { gemini: { fiveHour: { remaining: 0.6 - i * 0.02, resetAt: iso(resetAt) } } } }));
  const e = estimateAccount({ email: 'a@x', history, records: [], now: T0 + H }).gemini.fiveHour;
  assert.ok(Math.abs(e.burnPerHour - 0.12) < 1e-9);
  assert.ok(Math.abs(e.exhaustAt - (T0 + H + (0.48 / 0.12) * H)) < 1000);
  assert.equal(e.exhaustBeforeReset, false);
  // 过了重置时间：视为 100%
  const later = estimateAccount({ email: 'a@x', history, records: [], now: resetAt + 1 }).gemini.fiveHour;
  assert.equal(later.remaining, 1);
  assert.equal(later.reset, true);
});

test('quotaSeries：沿用上一次读数，过了重置时间算 100%', () => {
  const history = [{ at: iso(T0 + 30 * 60_000), email: 'a@x', groups: { gemini: { fiveHour: { remaining: 0.5, resetAt: iso(T0 + 2.5 * H) } } } }];
  const series = quotaSeries({ email: 'a@x', history, range: '24h', now: T0 + 5 * H }).gemini;
  const at = h => series.find(p => p.t === iso(T0 + h * H));
  assert.equal(series.find(p => Date.parse(p.t) < T0 - H).fiveHour, null);
  assert.equal(at(0).fiveHour, 0.5);
  assert.equal(at(1).fiveHour, 0.5);
  assert.equal(at(3).fiveHour, 1);
  assert.equal(readingsOf(history, 'b@x', 'gemini', 'fiveHour').length, 0);
});

test('estimatePool：估不出的账号借同套餐中位数', () => {
  const a = simulate({ email: 'a@x' });
  const history = [...a.history, { at: iso(a.now - 60_000), email: 'b@x', groups: { gemini: { fiveHour: { remaining: 0.5, resetAt: iso(a.now + H) } } } }];
  const { accounts, pool } = estimatePool({ accounts: [{ email: 'a@x', tier: 'Pro', usable: true }, { email: 'b@x', tier: 'Pro', usable: true }], history, records: a.records, now: a.now });
  const capA = accounts['a@x'].gemini.fiveHour.tokens;
  assert.equal(accounts['b@x'].gemini.fiveHour.borrowedTokens, capA);
  const p = pool.gemini.fiveHour;
  assert.deepEqual([p.own, p.borrowed, p.missing], [1, 1, 0]);
  assert.ok(Math.abs(p.tokens - 2 * capA) < 1);
  assert.ok(Math.abs(p.remainingTokens - (accounts['a@x'].gemini.fiveHour.remainingTokens + capA * 0.5)) < 1);
});

test('steps：按每次模型调用的时间分配用量；进行中的轮次之后的区间先不算', () => {
  const readings = [{ t: T0, remaining: 1, resetAt: T0 + 5 * H }, { t: T0 + 10 * 60_000, remaining: 0.9, resetAt: T0 + 5 * H }, { t: T0 + 20 * 60_000, remaining: 0.8, resetAt: T0 + 5 * H }];
  // 一轮从 T0+5min 到 T0+19min，两次调用分别在 +6min（100）和 +14min（300）
  const usage = { input: 400, cachedRead: 0, output: 0, thought: 0, total: 400 };
  const rec = { at: iso(T0 + 19 * 60_000), startedAt: iso(T0 + 5 * 60_000), usage, steps: [[60, 100], [540, 300]] };
  const ivs = intervals(readings, [rec], 'fiveHour');
  assert.deepEqual(ivs.map(iv => Math.round(iv.usage)), [100, 300]);
  // 没有 steps 时在 [startedAt, at] 均匀摊开：5/14 与 9/14
  const flat = intervals(readings, [{ ...rec, steps: undefined }], 'fiveHour');
  assert.deepEqual(flat.map(iv => Math.round(iv.usage)), [Math.round(400 * 5 / 14), Math.round(400 * 9 / 14)]);
  assert.equal(intervals(readings, [rec], 'fiveHour', { busySince: T0 + 15 * 60_000 }).length, 1);
});

test('weightedUsage：agy 的 output 已含 thought 时不按 12 倍重复计权', () => {
  assert.equal(weightedUsage({ input: 100, cachedRead: 1000, output: 10, thought: 6, total: 1110 }), 100 + 100 + 60);
});

test('稳健回归：单次未记录外部消耗的大跌幅区间不拉低容量，并计入外部占比', () => {
  const ivs = [
    { from: 0, to: 1, rise: 0.12, usage: 720_000, endRemaining: 0.88, segIndex: 0 },
    { from: 1, to: 2, rise: 0.08, usage: 440_000, endRemaining: 0.80, segIndex: 0 },
    { from: 2, to: 3, rise: 0.09, usage: 500_000, endRemaining: 0.71, segIndex: 0 },
    { from: 3, to: 4, rise: 0.30, usage: 150_000, endRemaining: 0.41, segIndex: 0 }, // 外部/子代理未记录消耗
    { from: 4, to: 5, rise: 0.05, usage: 320_000, endRemaining: 0.36, segIndex: 0 },
  ];
  const fit = fitCapacity(ivs, 5);
  assert.equal(fit.status, 'ok');
  assert.ok(fit.units > 5_000_000 && fit.units < 6_800_000, `units=${fit.units}`);
  assert.equal(fit.evidence.outliers, 1);
  assert.ok(fit.evidence.externalShare > 0.35, `externalShare=${fit.evidence.externalShare}`);
});

test('跨窗口比例推算：5h 已拟合且每周下降不足 3% 时，按稳定 Δ5h/Δweekly 推算每周容量', () => {
  const history = [];
  const records = [];
  let r5 = 1;
  let rw = 1;
  const reset5 = T0 + 5 * H;
  const resetW = T0 + 7 * 24 * H;
  for (let i = 0; i < 6; i += 1) {
    const t = T0 + (i + 1) * 10 * 60_000;
    const usage = { input: 200_000, cachedRead: 2_000_000, output: 10_000, thought: 4_000, total: 2_210_000 };
    records.push({ at: iso(t - 60_000), startedAt: iso(t - 120_000), account: 'u@x', model: 'gemini-4-neon-xhigh', outcome: 'ok', usage });
    r5 -= 0.01;
    rw -= 0.0025; // 严格 4.0 倍
    history.push({ at: iso(t), email: 'u@x', groups: { gemini: { fiveHour: { remaining: r5, resetAt: iso(reset5) }, weekly: { remaining: rw, resetAt: iso(resetW) } } } });
  }
  const est = estimateAccount({ email: 'u@x', history, records, now: T0 + 70 * 60_000 }).gemini;
  assert.equal(est.fiveHour.fit, 'ok');
  assert.equal(est.weekly.fit, 'derived');
  assert.equal(est.weekly.derivedFrom, 'fiveHour');
  assert.ok(Math.abs(est.weekly.windowRatio - 4) < 0.01);
  assert.ok(Math.abs(est.weekly.tokens / est.fiveHour.tokens - 4) < 0.01);
});

test('steps 兜底：取消轮次无 usage 但有 steps 时按账号用量结构折算进区间与本窗口用量，不虚高外部占比', () => {
  const reset5 = T0 + 5 * H;
  const resetW = T0 + 7 * 24 * H;
  // 完整记录建立用量结构：input=100k, cachedRead=900k, output=10k → total=1.01M, weighted=100k+90k+60k=250k (tokensPerUnit=4.04)
  const fullUsage = { input: 100_000, cachedRead: 900_000, output: 10_000, thought: 0, total: 1_010_000 };
  const history = [
    { at: iso(T0), email: 'c@x', groups: { gemini: { fiveHour: { remaining: 1.0, resetAt: iso(reset5) }, weekly: { remaining: 1.0, resetAt: iso(resetW) } } } },
    { at: iso(T0 + 10 * 60_000), email: 'c@x', groups: { gemini: { fiveHour: { remaining: 0.95, resetAt: iso(reset5) }, weekly: { remaining: 0.99, resetAt: iso(resetW) } } } },
    { at: iso(T0 + 20 * 60_000), email: 'c@x', groups: { gemini: { fiveHour: { remaining: 0.90, resetAt: iso(reset5) }, weekly: { remaining: 0.98, resetAt: iso(resetW) } } } },
  ];
  const records = [
    { at: iso(T0 + 8 * 60_000), startedAt: iso(T0 + 2 * 60_000), account: 'c@x', model: 'gemini-4-neon-xhigh', outcome: 'ok', usage: fullUsage },
    // 第二段是取消轮次：usage=null 但 steps 消耗了 1.01M（等效 250k units）
    { at: iso(T0 + 18 * 60_000), startedAt: iso(T0 + 11 * 60_000), account: 'c@x', model: 'gemini-4-neon-xhigh', outcome: 'cancelled', usage: null, steps: [[60, 410_000], [300, 600_000]] },
  ];
  const est = estimateAccount({ email: 'c@x', history, records, now: T0 + 25 * 60_000 }).gemini.fiveHour;
  assert.equal(est.fit, 'ok');
  assert.equal(est.windowTokens, 2_020_000, '本窗口用量包含取消轮次的 steps 汇总');
  assert.equal(est.evidence.externalShare, 0, '取消轮次不再被误判为外部未记录消耗');
  assert.ok(Math.abs(est.units - 5_000_000) < 100_000, `units=${est.units}`);
});
