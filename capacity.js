// 额度容量估算（纯函数）：参照 AsterGate 的 increments estimator 实现。
// Google 只给每个窗口的剩余比例，不给 token 上限。两次读数之间「已用比例的增量」对应这段时间经中间层的用量，
// 两者之比就是整个窗口的容量。用量先按 token 类型折算成「等效输入 token」再用稳健回归（Tukey bisquare + 非对称损失）拟合，
// 最后按账号最近的用量结构换回 token；若同一账号 5h 与每周窗口有稳定的同步比例，可用已拟合窗口推算另一窗口。
import { GROUPS, WINDOWS, modelGroup } from './core.js';
import { RANGES, usageBreakdown } from './stats.js';

export const WINDOW_MS = { fiveHour: 5 * 3600_000, weekly: 7 * 86400_000 };
// 折算权重：按 Gemini 3 Pro 公开价的比例（每百万 token 输入 $2、缓存读 $0.2、输出 $12，思考计入输出）。
// Antigravity 没公开各模型的额度权重，这只是假设；用量结构稳定时对估算影响不大
export const TOKEN_WEIGHTS = { input: 1, cachedRead: 0.1, output: 6, thought: 6 };

const RESET_TOLERANCE_MS = 2 * 60_000; // 同一窗口的重置时间上游会抖动约 1 分钟
const EARLY_RESET = 0.005; // 剩余比例回升超过 0.5 个百分点：窗口提前重置，后面的读数另起一段
const EXHAUSTED = 0.001; // 读数到 0 的区间不算：额度用完后的用量不再扣
const HALF_LIFE_MS = 72 * 3600_000; // 越近的区间权重越大，套餐变化几天内就能跟上
const MIN_RISE = 0.03; // 保留区间的增量合计不到 3 个百分点：数据不足
const EXTERNAL_RISE = 0.002; // 没有经中间层用量的区间，增量超过 0.2 个百分点才算「别处的用量」
const BURN_LOOKBACK_MS = { fiveHour: 3600_000, weekly: 24 * 3600_000 };
const BURN_MIN_SPAN_MS = { fiveHour: 15 * 60_000, weekly: 2 * 3600_000 };
const TUKEY_CUTOFF = 4.0;

export function weightedUsage(u, fallbackTokensPerUnit = null) {
  const b = usageBreakdown(u);
  if (!b) return 0;
  // 取消/中断轮次只有 steps 汇总总 token、无缓存拆分：按同账号实际用量结构（tokensPerUnit）折算等效输入 token
  if (b.estimated) return fallbackTokensPerUnit > 0 ? b.total / fallbackTokensPerUnit : 0;
  // b.output 已避免重复计算 thought（若原始 output 已含 thought，则不再额外加 thought）
  return b.input * TOKEN_WEIGHTS.input + b.cachedRead * TOKEN_WEIGHTS.cachedRead
    + b.visibleOutput * TOKEN_WEIGHTS.output + b.thought * TOKEN_WEIGHTS.thought;
}

const groupOfRecord = r => modelGroup(r.model) || 'gemini'; // 没选模型时 agy 用默认的 Gemini

// 按结束时间排好序的用量，区间查询用二分定位（读数几千条 × 记录几万条时不能逐条扫）
export function usageIndex(records) {
  const list = [];
  let maxSpan = 0;
  for (const r of records) {
    const b = usageBreakdown(r.usage, r.steps);
    if (!b) continue;
    const end = Date.parse(r.at);
    const start = Math.min(end, Date.parse(r.startedAt || r.at) || end);
    const steps = Array.isArray(r.steps) ? r.steps.filter(x => x[1] > 0) : [];
    const stepSum = steps.reduce((n, x) => n + x[1], 0);
    if (stepSum > 0) {
      // 有每次模型调用的时间：按各次的 token 比例把这一轮的用量放到对应时刻
      for (const [sec, used] of steps) {
        const t = Math.min(end, start + sec * 1000);
        const f = used / stepSum;
        list.push({
          start: t,
          end: t,
          usage: b.estimated
            ? { input: 0, cachedRead: 0, output: 0, visibleOutput: 0, thought: 0, total: used, estimated: true }
            : {
              input: b.input * f,
              cachedRead: b.cachedRead * f,
              output: b.output * f,
              visibleOutput: b.visibleOutput * f,
              thought: b.thought * f,
              total: b.total * f,
              estimated: false,
            },
        });
      }
      continue;
    }
    maxSpan = Math.max(maxSpan, end - start);
    list.push({ start, end, usage: b });
  }
  list.sort((a, b) => a.end - b.end);
  return { list, maxSpan };
}

// 一轮的用量按 [startedAt, at] 均匀摊到时间段上（一轮可能跨过一次读数）
function usageIn(index, from, to, pick = weightedUsage) {
  const { list, maxSpan } = Array.isArray(index) ? usageIndex(index) : index;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].end <= from) lo = mid + 1; else hi = mid;
  }
  let sum = 0;
  for (let i = lo; i < list.length && list[i].end <= to + maxSpan; i += 1) {
    const { start, end, usage: u } = list[i];
    if (start > to) continue;
    const span = end - start;
    const share = span > 0 ? (Math.min(end, to) - Math.max(start, from)) / span : 1;
    if (share > 0) sum += pick(u) * share;
  }
  return sum;
}

// 一个账号、一个额度组、一个窗口的读数：[{ t, remaining, resetAt }]，按时间排序
export function readingsOf(history, email, group, win) {
  const out = [];
  for (const s of history) {
    if (s.email !== email) continue;
    const w = s.groups?.[group]?.[win];
    if (!w || w.remaining === null || w.remaining === undefined) continue;
    out.push({ t: Date.parse(s.at), remaining: w.remaining, resetAt: Date.parse(w.resetAt) || null });
  }
  return out.sort((a, b) => a.t - b.t);
}

function sameWindow(prev, r) {
  if (!prev) return false;
  const sameReset = (!prev.resetAt && !r.resetAt)
    || (prev.resetAt && r.resetAt && Math.abs(prev.resetAt - r.resetAt) <= RESET_TOLERANCE_MS);
  return sameReset && r.remaining <= prev.remaining + EARLY_RESET;
}

// 读数按重置时间分段：重置时间变了（超出抖动）或剩余比例回升，就是新窗口
export function segments(readings) {
  const segs = [];
  let cur = null;
  for (const r of readings) {
    const prev = cur?.at(-1);
    if (!sameWindow(prev, r)) {
      cur = [r];
      segs.push(cur);
    } else cur.push(r);
  }
  return segs;
}

// 区间：相邻两次读数（同一窗口），以及窗口起点（重置时间 − 窗口长度，那一刻剩余 100%）到第一次读数
// busySince：这个账号上还没结束的一轮最早从什么时候开始；它的用量要等结束才写进记录，之后的区间先不算
export function intervals(readings, records, win, { coveredSince = Infinity, busySince = Infinity, tokensPerUnit = null } = {}) {
  const index = Array.isArray(records) ? usageIndex(records) : records;
  const out = [];
  segments(readings).forEach((seg, segIndex) => {
    const first = seg[0];
    const start = first.resetAt ? first.resetAt - WINDOW_MS[win] : NaN;
    // 起点在用量记录覆盖范围内、且早于第一次读数，才知道这段的全部用量
    if (Number.isFinite(start) && start >= coveredSince && start < first.t && first.remaining < 1 - EXHAUSTED) {
      out.push({ from: start, to: first.t, rise: 1 - first.remaining, endRemaining: first.remaining, segIndex, origin: true });
    }
    for (let i = 1; i < seg.length; i += 1) {
      out.push({ from: seg[i - 1].t, to: seg[i].t, rise: seg[i - 1].remaining - seg[i].remaining, endRemaining: seg[i].remaining, segIndex });
    }
  });
  const done = out.filter(iv => iv.to <= busySince);
  const pick = tokensPerUnit > 0 ? u => weightedUsage(u, tokensPerUnit) : weightedUsage;
  for (const iv of done) {
    iv.usage = usageIn(index, iv.from, iv.to, pick);
    iv.truncated = iv.endRemaining <= EXHAUSTED;
  }
  return done;
}

// 同一账号同一额度组下，连续两次读数中 Δ5h / Δweekly 的中位数比例（不含 origin 段，排除 0% 与重置）。
// 实测 Antigravity 同套餐下 Δ5h / Δweekly 极稳定（例如 Ultra 4.0、Pro 3.5），用于在某个窗口增量不足时交叉推算。
export function pairedWindowRatio(history, email, group) {
  const samples = history
    .filter(s => s.email === email && s.groups?.[group]?.fiveHour && s.groups?.[group]?.weekly)
    .map(s => ({
      t: Date.parse(s.at),
      f: { remaining: s.groups[group].fiveHour.remaining, resetAt: Date.parse(s.groups[group].fiveHour.resetAt) || null },
      w: { remaining: s.groups[group].weekly.remaining, resetAt: Date.parse(s.groups[group].weekly.resetAt) || null },
    }))
    .filter(x => x.f.remaining !== null && x.f.remaining !== undefined && x.w.remaining !== null && x.w.remaining !== undefined)
    .sort((a, b) => a.t - b.t);
  const ratios = [];
  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const cur = samples[i];
    if (!sameWindow(prev.f, cur.f) || !sameWindow(prev.w, cur.w)) continue;
    if (cur.f.remaining <= EXHAUSTED || cur.w.remaining <= EXHAUSTED) continue;
    const d5 = prev.f.remaining - cur.f.remaining;
    const dw = prev.w.remaining - cur.w.remaining;
    if (d5 >= 0.0005 && dw >= 0.0001) ratios.push(d5 / dw);
  }
  if (ratios.length < 3) return null;
  ratios.sort((a, b) => a - b);
  const med = median(ratios);
  const p25 = quantile(ratios, 0.25);
  const p75 = quantile(ratios, 0.75);
  if (!(med >= 1) || (p75 - p25) / med > 0.15) return null;
  return { ratio: med, pairs: ratios.length };
}

// 确定性的伪随机数，bootstrap 结果可复现
function lcg(seed) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647);
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
}

function intervalSigma(pred) {
  return Math.max(0.005, 0.25 * pred);
}

function tukeyWeight(res, sigma) {
  const z = Math.abs(res) / (TUKEY_CUTOFF * sigma);
  return z >= 1 ? 0 : (1 - z * z) ** 2;
}

// 稳健多起点 IRLS（参照 AsterGate increments）：
// 某个区间若有未记录的外部/子代理消耗，rise 会远大于 usage/T；Tukey bisquare 将其降权，
// 非对称损失（超出预期的 rise 惩罚 1 倍，低于预期的 rise 惩罚 2.5 倍）并按区间有效幅度加权，
// 既不被单次未记录爆发拉低，也不会被极小的尾部抖动区间带偏。
function robustSolve(kept, recencyOf) {
  const ratioOf = (list, wt) => {
    let u = 0;
    let r = 0;
    for (const iv of list) {
      const w = wt(iv);
      u += w * iv.usage;
      r += w * iv.rise;
    }
    return r > 0 ? u / r : null;
  };
  const plain = ratioOf(kept, recencyOf);
  if (!plain) return null;
  const positive = kept.filter(iv => iv.rise > 0);
  if (positive.length < 3) {
    return { units: plain, weights: new Map(kept.map(iv => [iv, 1])) };
  }
  const locals = positive.map(iv => iv.usage / iv.rise).sort((a, b) => a - b);
  const seeds = [...new Set([plain, quantile(locals, 0.25), quantile(locals, 0.5), quantile(locals, 0.75)].filter(v => v > 0))];
  const lossOf = T => {
    let loss = 0;
    for (const iv of kept) {
      const pred = iv.usage / T;
      const sigma = intervalSigma(pred);
      const res = iv.rise - pred;
      const u = Math.min(1, Math.abs(res) / (TUKEY_CUTOFF * sigma));
      const rho = (1 - (1 - u * u) ** 3) / 6;
      const asym = res > 0 ? 1 : 2.5;
      // 区间幅度权重封顶在 0.15，避免单次大爆发主导损失，同时防止极小噪声区间盖过正常区间
      const mass = Math.min(0.15, Math.max(0.005, iv.rise));
      loss += recencyOf(iv) * mass * asym * rho;
    }
    return loss;
  };
  let bestT = plain;
  let bestLoss = Infinity;
  let bestWeights = null;
  for (const seed of seeds) {
    let T = seed;
    let weights = new Map();
    for (let iter = 0; iter < 15; iter += 1) {
      weights = new Map();
      let uSum = 0;
      let rSum = 0;
      for (const iv of kept) {
        const pred = iv.usage / T;
        const sigma = intervalSigma(pred);
        const tw = tukeyWeight(iv.rise - pred, sigma);
        weights.set(iv, tw);
        const w = recencyOf(iv) * tw;
        uSum += w * iv.usage;
        rSum += w * iv.rise;
      }
      if (!(rSum > 0) || !(uSum > 0)) break;
      const next = uSum / rSum;
      if (Math.abs(next - T) / T < 1e-4) { T = next; break; }
      T = next;
    }
    const inlierRise = kept.reduce((s, iv) => s + ((weights.get(iv) ?? 0) > 0.1 ? iv.rise : 0), 0);
    const keptCount = [...weights.values()].filter(v => v > 0.1).length;
    if (keptCount < 2 || inlierRise < MIN_RISE) continue;
    const loss = lossOf(T);
    if (loss < bestLoss) {
      bestLoss = loss;
      bestT = T;
      bestWeights = weights;
    }
  }
  if (!bestWeights) return { units: plain, weights: new Map(kept.map(iv => [iv, 1])) };
  return { units: bestT, weights: bestWeights };
}

// 拟合：保留有经中间层用量、且没读到 0 的区间，用稳健加权回归估出容量；异常偏大的 rise 归入外部/未记录占比
export function fitCapacity(ivs, now) {
  const kept = ivs.filter(iv => iv.usage > 0 && !iv.truncated && iv.rise >= 0);
  const idle = ivs.filter(iv => iv.usage <= 0 && !iv.truncated && iv.rise > EXTERNAL_RISE);
  const allRise = ivs.filter(iv => !iv.truncated && iv.rise > 0).reduce((a, iv) => a + iv.rise, 0);
  const recency = iv => 0.5 ** (Math.max(0, now - iv.to) / HALF_LIFE_MS);

  const solved = kept.length ? robustSolve(kept, recency) : null;
  const units = solved?.units ?? null;
  const inliers = solved ? kept.filter(iv => (solved.weights.get(iv) ?? 0) > 0.1) : [];
  const usedList = inliers.length ? inliers : kept;
  const keptRise = usedList.reduce((a, iv) => a + iv.rise, 0);
  const outliers = kept.length - usedList.length;

  // 外部 / 未记录消耗占比：空闲区间的下降 + 异常区间超出预期的下降
  let extRise = idle.reduce((a, iv) => a + iv.rise, 0);
  if (units) {
    for (const iv of kept) {
      const pred = iv.usage / units;
      const sigma = intervalSigma(pred);
      const excess = iv.rise - pred;
      if (excess > Math.max(0.005, 2 * sigma)) extRise += excess;
    }
  }
  const externalShare = allRise > 0 ? Math.min(1, extRise / allRise) : 0;
  const evidence = {
    intervals: usedList.length,
    outliers,
    keptRise,
    externalShare,
    windows: new Set(usedList.map(iv => iv.segIndex)).size,
  };
  if (keptRise < MIN_RISE || !usedList.length || !units) return { status: 'insufficient', evidence };

  const wOf = iv => recency(iv) * (solved.weights.get(iv) ?? 1);
  const ratio = list => {
    let u = 0;
    let r = 0;
    for (const iv of list) { const w = wOf(iv); u += w * iv.usage; r += w * iv.rise; }
    return r > 0 ? u / r : null;
  };
  // 80% 区间：对内点区间做 bootstrap，再加 5% 的下限
  const rnd = lcg(usedList.length * 7919 + Math.round(keptRise * 1e6));
  const boots = [];
  for (let b = 0; b < 300; b += 1) {
    const sample = usedList.map(() => usedList[Math.floor(rnd() * usedList.length)]);
    const v = ratio(sample);
    if (v) boots.push(v);
  }
  boots.sort((a, b) => a - b);
  let lo = Math.min(quantile(boots, 0.1) ?? units, units * 0.95);
  let hi = Math.max(quantile(boots, 0.9) ?? units, units * 1.05);
  // 别处的用量只会让增量显得「便宜」，容量可能读低：区间上沿按外部占比放宽
  if (evidence.externalShare >= 0.1) hi /= 1 - Math.min(0.5, evidence.externalShare);
  const halfWidth = (hi - lo) / 2 / units;
  const levels = ['high', 'medium', 'low'];
  let level = halfWidth <= 0.15 ? 0 : halfWidth <= 0.3 ? 1 : 2;
  if (usedList.length < 3 || evidence.windows < 2) level = Math.max(level, 1);
  if (evidence.externalShare >= 0.3) level = Math.min(2, level + 1);
  return { status: 'ok', units, lo, hi, confidence: levels[level], evidence };
}

// 用量结构：把等效输入 token 换回 token 总量，用最近 24 小时的完整拆分记录，没有就用全部完整记录
function mixOf(records, now) {
  const full = records.filter(r => {
    const b = usageBreakdown(r.usage);
    return b && !b.estimated;
  });
  const recent = full.filter(r => now - Date.parse(r.at) <= 24 * 3600_000);
  const list = recent.length ? recent : full;
  let tokens = 0;
  let units = 0;
  let input = 0;
  let cached = 0;
  for (const r of list) {
    const b = usageBreakdown(r.usage);
    if (!b || b.estimated) continue;
    tokens += b.total;
    units += weightedUsage(b);
    input += b.input;
    cached += b.cachedRead;
  }
  if (!units) return null;
  return { tokensPerUnit: tokens / units, cacheHitRate: input + cached ? cached / (input + cached) : null, basis: recent.length ? '24h' : 'all', requests: list.length };
}

// 当前窗口：剩余、重置时间、按最近速度的用尽时刻（读数里的速度，包含别处的用量）
function currentWindow(readings, win, now) {
  const last = readings.at(-1);
  if (!last) return null;
  const reset = last.resetAt && last.resetAt <= now;
  const cur = { remaining: reset ? 1 : last.remaining, resetAt: reset ? null : last.resetAt, readAt: last.t, reset };
  if (reset) return cur;
  // 没用过的窗口：剩余为精确 1 且重置时间随查询时刻滑动（= 查询时刻 + 窗口长度），还没开始计时
  const floating = !last.resetAt || Math.abs((last.resetAt - last.t) - WINDOW_MS[win]) <= 15 * 60_000;
  if (last.remaining >= 1 - 1e-7 && floating) return { ...cur, unused: true };
  const seg = segments(readings).at(-1);
  const since = now - BURN_LOOKBACK_MS[win];
  const recent = seg.filter(r => r.t >= since);
  const base = recent.length >= 2 ? recent[0] : seg.length >= 2 ? seg.at(-2) : null;
  if (base && last.t - base.t >= BURN_MIN_SPAN_MS[win]) {
    const perHour = (base.remaining - last.remaining) / ((last.t - base.t) / 3600_000);
    cur.burnPerHour = Math.max(0, perHour);
    cur.burnSpanMs = last.t - base.t;
    if (perHour > 0) {
      const exhaustAt = last.t + (last.remaining / perHour) * 3600_000;
      cur.exhaustAt = exhaustAt;
      cur.exhaustBeforeReset = Boolean(last.resetAt && exhaustAt < last.resetAt);
    }
  }
  return cur;
}

function applyMix(est, mix) {
  if (!mix || !est.units) return;
  est.mix = mix;
  est.tokens = est.units * mix.tokensPerUnit;
  est.tokensLo = est.unitsLo * mix.tokensPerUnit;
  est.tokensHi = est.unitsHi * mix.tokensPerUnit;
  est.remainingTokens = est.tokens * est.remaining;
}

// 一个账号所有额度组 × 窗口的估算
export function estimateAccount({ email, history, records, now = Date.now(), live = [] }) {
  const mine = records.filter(r => r.account === email);
  const coveredSince = records.length ? Date.parse(records[0].at) : Infinity;
  const out = {};
  for (const group of GROUPS) {
    const groupRecords = mine.filter(r => groupOfRecord(r) === group);
    const index = usageIndex(groupRecords);
    const mix = mixOf(groupRecords, now);
    const busy = live.filter(l => l.account === email && (modelGroup(l.model) || 'gemini') === group);
    const busySince = busy.length ? Math.min(...busy.map(l => Date.parse(l.startedAt))) : Infinity;
    for (const win of WINDOWS) {
      const readings = readingsOf(history, email, group, win);
      if (!readings.length) continue;
      const cur = currentWindow(readings, win, now);
      const allIvs = intervals(readings, index, win, { coveredSince, busySince: Infinity, tokensPerUnit: mix?.tokensPerUnit || null });
      const doneIvs = Number.isFinite(busySince) ? allIvs.filter(iv => iv.to <= busySince) : allIvs;
      const fit = fitCapacity(doneIvs, now);
      const windowStart = cur.resetAt ? cur.resetAt - WINDOW_MS[win] : null;
      const est = {
        ...cur,
        readings: readings.length,
        windowStart,
        windowTokens: windowStart ? Math.round(usageIn(index, windowStart, now, u => u.total || 0)) : 0,
        // 进行中的轮次已用的 token（agy 每次调用后报告，结束前没有类型拆分）
        liveTokens: busy.reduce((n, l) => n + (l.tokens || 0), 0),
        liveTurns: busy.length,
        deferredIntervals: allIvs.length - doneIvs.length,
        fit: fit.status,
        evidence: fit.evidence,
      };
      if (fit.status === 'ok') {
        Object.assign(est, { units: fit.units, unitsLo: fit.lo, unitsHi: fit.hi, confidence: fit.confidence });
        applyMix(est, mix);
      }
      (out[group] ??= {})[win] = est;
    }
    // 同账号同组 5h 与每周窗口有稳定的同步比例时，用已拟合的窗口推算数据不足的另一窗口（如 Ultra 周额度下降慢于 3%）
    const paired = pairedWindowRatio(history, email, group);
    const fh = out[group]?.fiveHour;
    const wk = out[group]?.weekly;
    if (paired && fh && wk) {
      if (fh.fit === 'ok' && wk.fit !== 'ok') {
        Object.assign(wk, {
          fit: 'derived',
          derivedFrom: 'fiveHour',
          windowRatio: paired.ratio,
          ratioPairs: paired.pairs,
          units: fh.units * paired.ratio,
          unitsLo: fh.unitsLo * paired.ratio,
          unitsHi: fh.unitsHi * paired.ratio,
          confidence: fh.confidence === 'high' ? 'medium' : fh.confidence,
        });
        applyMix(wk, mix);
      } else if (wk.fit === 'ok' && fh.fit !== 'ok') {
        Object.assign(fh, {
          fit: 'derived',
          derivedFrom: 'weekly',
          windowRatio: paired.ratio,
          ratioPairs: paired.pairs,
          units: wk.units / paired.ratio,
          unitsLo: wk.unitsLo / paired.ratio,
          unitsHi: wk.unitsHi / paired.ratio,
          confidence: wk.confidence === 'high' ? 'medium' : wk.confidence,
        });
        applyMix(fh, mix);
      }
    }
  }
  return out;
}

// 账号池合计：自己估不出的账号借同套餐账号的中位数（标 borrowed），都没有的不计入
export function estimatePool({ accounts, history, records, now = Date.now(), live = [] }) {
  const perAccount = {};
  for (const a of accounts) perAccount[a.email] = estimateAccount({ email: a.email, history, records, now, live });
  const pool = {};
  for (const group of GROUPS) {
    for (const win of WINDOWS) {
      const byTier = {};
      for (const a of accounts) {
        const e = perAccount[a.email][group]?.[win];
        if (e?.tokens) (byTier[a.tier || ''] ??= []).push(e.tokens);
      }
      let tokens = 0;
      let remainingTokens = 0;
      let own = 0;
      let derived = 0;
      let borrowed = 0;
      let missing = 0;
      for (const a of accounts) {
        const e = perAccount[a.email][group]?.[win];
        if (!e) continue; // 这个账号没有这个窗口（或还没读数）
        let cap = e.tokens;
        if (!cap && byTier[a.tier || '']?.length) {
          cap = median(byTier[a.tier || '']);
          e.borrowedTokens = cap;
          e.borrowedRemainingTokens = cap * e.remaining;
        }
        if (!a.usable) continue;
        if (e.tokens) {
          if (e.fit === 'derived') derived += 1;
          else own += 1;
        } else if (cap) {
          borrowed += 1;
        } else { missing += 1; continue; }
        tokens += cap;
        remainingTokens += cap * e.remaining;
      }
      if (own + derived + borrowed + missing) (pool[group] ??= {})[win] = { tokens, remainingTokens, own: own + derived, fitted: own, derived, borrowed, missing };
    }
  }
  return { accounts: perAccount, pool };
}

// 额度走势：按用量统计的时间桶，每个桶取桶末时刻的剩余比例。没有读数的桶沿用上一次读数，过了重置时间算 100%
export function quotaSeries({ email, history, range = '24h', now = Date.now() }) {
  const { span, bucket } = RANGES[range] || RANGES['24h'];
  const since = now - span;
  const offset = bucket >= 24 * 3600_000 ? 8 * 3600_000 : 0;
  const align = t => Math.floor((t + offset) / bucket) * bucket - offset;
  const first = align(since);
  const out = {};
  for (const group of GROUPS) {
    const byWin = {};
    for (const win of WINDOWS) byWin[win] = readingsOf(history, email, group, win);
    if (!WINDOWS.some(w => byWin[w].length)) continue;
    const series = [];
    const idx = Object.fromEntries(WINDOWS.map(w => [w, 0]));
    for (let t = first; t <= now; t += bucket) {
      const end = Math.min(now, t + bucket);
      const point = { t: new Date(t).toISOString() };
      for (const win of WINDOWS) {
        const list = byWin[win];
        while (idx[win] < list.length && list[idx[win]].t <= end) idx[win] += 1;
        const last = list[idx[win] - 1];
        point[win] = !last ? null : last.resetAt && last.resetAt <= end ? 1 : last.remaining;
      }
      series.push(point);
    }
    out[group] = series;
  }
  return out;
}
