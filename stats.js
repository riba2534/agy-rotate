// 请求记录的筛选与统计（纯函数）。一条记录 = 中间层发给 agy 的一次 session/prompt；
// 同一轮因额度换号继续时会有多条（attempt 1、2…），用 turnId 关联。

import { isQuotaMessage } from './core.js';

export const RANGES = {
  '1h': { span: 3600_000, bucket: 5 * 60_000 },
  '24h': { span: 24 * 3600_000, bucket: 3600_000 },
  '7d': { span: 7 * 24 * 3600_000, bucket: 6 * 3600_000 },
  '30d': { span: 30 * 24 * 3600_000, bucket: 24 * 3600_000 },
};

const OUTCOMES = ['ok', 'error', 'cancelled'];

// 统一拆分 usage：实测 agy 返回的 outputTokens 已包含 thoughtTokens（input + cachedRead + output === total）。
// 若遇到 output 不含 thought 的数据（input + cachedRead + output + thought === total），自动兼容不重复也不漏算。
// 若取消/中断轮次没有最终 usage，但 steps 里有每次模型调用的实时用量，也汇总为 estimated 总量（不污染缓存命中率）。
// 返回：{ input, cachedRead, output（总输出，含思考）, visibleOutput（非思考输出）, thought, total, includesThought, estimated }
export function usageBreakdown(u, steps = null) {
  if (u) {
    const input = Math.max(0, Number(u.input) || 0);
    const cachedRead = Math.max(0, Number(u.cachedRead) || 0);
    const rawOutput = Math.max(0, Number(u.output) || 0);
    const thought = Math.max(0, Number(u.thought) || 0);
    const rawTotal = Math.max(0, Number(u.total) || 0);
    if (u.estimated || (rawTotal > 0 && !input && !cachedRead && !rawOutput && !thought)) {
      return { input: 0, cachedRead: 0, output: 0, visibleOutput: 0, thought: 0, total: rawTotal, includesThought: false, estimated: true };
    }
    const sum3 = input + cachedRead + rawOutput;
    const sum4 = sum3 + thought;
    const includesThought = thought > 0 && rawTotal > 0 && rawOutput >= thought
      && Math.abs(sum3 - rawTotal) <= Math.abs(sum4 - rawTotal);
    const output = includesThought ? rawOutput : rawOutput + thought;
    const visibleOutput = includesThought ? rawOutput - thought : rawOutput;
    const total = rawTotal > 0 ? rawTotal : (includesThought ? sum3 : sum4);
    return { input, cachedRead, output, visibleOutput, thought, total, includesThought, estimated: false };
  }
  if (Array.isArray(steps) && steps.length) {
    const stepTotal = steps.reduce((n, s) => n + (Number(s?.[1]) > 0 ? Number(s[1]) : 0), 0);
    if (stepTotal > 0) return { input: 0, cachedRead: 0, output: 0, visibleOutput: 0, thought: 0, total: stepTotal, includesThought: false, estimated: true };
  }
  return null;
}

// 失败原因归类：agy 的报错多是一句文案（「⚠ Individual quota reached…」「There was a network issue…」），没有统一的错误码
export const ERROR_KINDS = { quota: '额度用尽', network: '网络错误', unavailable: '服务不可用', region: '地区限制', auth: '认证 / 权限', other: '其他错误' };
export function errorKind(r) {
  if (r.outcome !== 'error') return '';
  const text = `${r.errorCode || ''} ${r.error || ''}`;
  if (r.errorCode === 'RESOURCE_EXHAUSTED' || isQuotaMessage(text)) return 'quota';
  if (/\bUNAUTHENTICATED\b|\bPERMISSION_DENIED\b|\(code 40[13]\)|invalid_grant/i.test(text)) return 'auth';
  if (/location is not supported|\bregion\b|\bcountry\b/i.test(text)) return 'region';
  if (/network issue|ECONN|ETIMEDOUT|EPIPE|socket hang up|fetch failed|connection (?:reset|refused|closed|aborted)|reset by peer|broken pipe|timed out|i\/o timeout|TLS handshake timeout|context deadline exceeded|stream idle timeout|unexpected EOF|:\s*EOF\b|\bEOF$|no such host|server closed idle connection|\bproxy\b/i.test(text)) return 'network';
  if (/\bUNAVAILABLE\b|\(code 50[0-4]\)|Bad Gateway|Service Unavailable|overloaded|\bDEADLINE_EXCEEDED\b/i.test(text) || /\bINTERNAL\b/.test(text)) return 'unavailable';
  return 'other';
}

export function filterRequests(records, { account = '', outcome = '', kind = '', model = '', key = '', since = 0, before = '' } = {}) {
  return records.filter(r =>
    (!account || r.account === account)
    && (!outcome || r.outcome === outcome)
    && (!kind || errorKind(r) === kind)
    && (!model || r.model === model)
    && (!key || r.key === key)
    && (!since || Date.parse(r.at) >= since)
    && (!before || r.at < before));
}

// 最新的在前；before 是上一页最后一条的 at（游标）
// summary 是筛选结果整体（不受分页影响）的汇总；before 只用于翻页，不影响 summary
export function pageRequests(records, filters = {}, limit = 100) {
  const { before, ...rest } = filters;
  const all = filterRequests(records, rest);
  const list = before ? all.filter(r => r.at < before) : all;
  const items = [];
  for (let i = list.length - 1; i >= 0 && items.length < limit; i -= 1) {
    const rec = list[i];
    const kind = errorKind(rec);
    const b = !rec.usage ? usageBreakdown(null, rec.steps) : null;
    const extra = {};
    if (kind) extra.errorKind = kind;
    if (b?.estimated) extra.estimatedTokens = b.total;
    items.push(Object.keys(extra).length ? { ...rec, ...extra } : rec);
  }
  const summary = rates(all.reduce(add, emptyTotals()));
  summary.duration = percentiles(all.filter(r => r.outcome === 'ok').map(r => r.durationMs));
  return { items, total: all.length, remaining: list.length, hasMore: list.length > items.length, summary };
}

export function percentiles(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const at = q => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)];
  return { n: s.length, min: s[0], p50: at(0.5), p90: at(0.9), max: s.at(-1), mean: Math.round(s.reduce((a, b) => a + b, 0) / s.length) };
}

function emptyTotals() {
  return { attempts: 0, ok: 0, error: 0, cancelled: 0, input: 0, cachedRead: 0, output: 0, visibleOutput: 0, thought: 0, estimated: 0, total: 0, withUsage: 0 };
}

function add(t, r) {
  t.attempts += 1;
  if (OUTCOMES.includes(r.outcome)) t[r.outcome] += 1;
  const u = usageBreakdown(r.usage, r.steps);
  if (u) {
    if (u.estimated) {
      t.estimated += u.total;
    } else {
      t.withUsage += 1;
      t.input += u.input;
      t.cachedRead += u.cachedRead;
      t.output += u.output;
      t.visibleOutput += u.visibleOutput;
      t.thought += u.thought;
    }
    t.total += u.total;
  }
  return t;
}

// 派生比例：成功率不含主动取消；缓存命中率 = 缓存读 / (未缓存输入 + 缓存读)
function rates(t) {
  const decided = t.ok + t.error;
  const prompt = t.input + t.cachedRead;
  return { ...t, successRate: decided ? t.ok / decided : null, cacheHitRate: prompt ? t.cachedRead / prompt : null };
}

function groupBy(list, keyOf) {
  const m = new Map();
  for (const r of list) {
    const k = keyOf(r) || '';
    if (!m.has(k)) m.set(k, emptyTotals());
    add(m.get(k), r);
  }
  return [...m].map(([k, t]) => ({ key: k, ...rates(t) })).sort((a, b) => b.total - a.total || b.attempts - a.attempts);
}

export function summarize(records, { range = '24h', now = Date.now() } = {}) {
  const { span, bucket } = RANGES[range] || RANGES['24h'];
  const since = now - span;
  const list = records.filter(r => Date.parse(r.at) >= since);

  // 一轮以最后一次尝试的结果为准：额度报错后换号继续成功，这一轮算成功
  const turnMap = new Map();
  for (const r of list) {
    const prev = turnMap.get(r.turnId);
    if (!prev || r.attempt >= prev.attempt) turnMap.set(r.turnId, r);
  }
  const turns = { total: turnMap.size, ok: 0, error: 0, cancelled: 0, continued: 0 };
  for (const r of turnMap.values()) {
    if (OUTCOMES.includes(r.outcome)) turns[r.outcome] += 1;
    if (r.attempt > 1) turns.continued += 1;
  }
  const turnDecided = turns.ok + turns.error;
  turns.successRate = turnDecided ? turns.ok / turnDecided : null;

  const totals = rates(list.reduce(add, emptyTotals()));
  const errors = groupBy(list.filter(r => r.outcome === 'error'), errorKind).map(e => ({ code: e.key, label: ERROR_KINDS[e.key] || e.key, count: e.attempts }));

  // 时间序列：桶起点对齐到 bucket 的整数倍（本地时区偏移不影响 5 分钟 / 1 小时桶；天桶按 UTC+8 对齐）
  const offset = bucket >= 24 * 3600_000 ? 8 * 3600_000 : 0;
  const align = t => Math.floor((t + offset) / bucket) * bucket - offset;
  const first = align(since);
  const series = [];
  for (let t = first; t <= now; t += bucket) series.push({ t: new Date(t).toISOString(), ...emptyTotals() });
  for (const r of list) {
    const i = Math.floor((align(Date.parse(r.at)) - first) / bucket);
    if (series[i]) add(series[i], r);
  }

  return {
    range,
    since: new Date(since).toISOString(),
    now: new Date(now).toISOString(),
    bucketMs: bucket,
    turns,
    totals,
    duration: percentiles(list.filter(r => r.outcome === 'ok').map(r => r.durationMs)),
    errors,
    byAccount: groupBy(list, r => r.account),
    byModel: groupBy(list, r => r.model || '默认'),
    bySession: groupBy(list, r => r.key).slice(0, 20),
    series: series.map(rates),
  };
}
