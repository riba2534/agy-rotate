// 纯逻辑：额度解析、账号可用性判定、故障自动冷却状态机、负载均衡选号、轮换护栏、凭证变化分类。
// 不碰磁盘和网络，便于单测。

import { normalizeProxyUrl } from './proxy-transport.js';

export const GROUPS = ['gemini', 'partner', 'argon'];

// agy 日志里表示额度/限流的行（E/W 级别）；只用来提前触发复查，是否换号以额度接口为准
export const QUOTA_LOG_RE = /RESOURCE_EXHAUSTED|quota[^\n]{0,80}(exhaust|exceed)|exhausted[^\n]{0,40}quota|\b429\b[^\n]{0,80}(Too Many|quota|rate)/i;
export const isQuotaLogLine = line => /^[EW]\d{4}/.test(line) && QUOTA_LOG_RE.test(line);
// agy 把 API 错误作为一条消息发给客户端（2026-11-22 实测格式：「⚠ FAILED_PRECONDITION (code 400): …」）
export const isQuotaMessage = text => /RESOURCE_EXHAUSTED|\(code 429\)|verify your account|individual quota|quota (?:has been )?(?:reached|exceeded|exhausted)|exceeded your (?:current )?quota|(?:reached|exceeded) your (?:usage )?limit|upgrade your subscription to increase your limit/i.test(String(text || ''));
// 临时性错误：agy 遇到这些不会自己重试，直接以「⚠ …」结束本轮。401 是 access token 过期的时序问题
// （2026-11-23 实测：token 01:44:55 过期，01:45:07 的请求 401，agy 01:45:16 才刷新），网络/5xx 错误多是出网代理抖动或上游瞬时故障
export const isTransientMessage = text => {
  const s = String(text || '');
  if (isQuotaMessage(s)) return false;
  return /UNAUTHENTICATED|\(code 401\)|network issue|\(code 50[0-4]\)|\bINTERNAL\b|\bUNAVAILABLE\b|DEADLINE_EXCEEDED|Bad Gateway|overloaded|connection (?:reset|refused|closed|aborted)|reset by peer|broken pipe|timed out|i\/o timeout|TLS handshake timeout|context deadline exceeded|stream idle timeout|unexpected EOF|:\s*EOF\b|\bEOF$|no such host|server closed idle connection|ECONN|ETIMEDOUT|EPIPE|socket hang up|fetch failed/i.test(s);
};
// 2026-11-26 实测：账号套餐降级后会话的模型被禁用，agy 每轮报「⚠ NOT_FOUND (code 404): Requested entity was not found.」
export const isModelNotFoundMessage = text => /NOT_FOUND|\(code 404\)|Requested entity was not found/i.test(String(text || ''));
export const isRegionMessage = text => /User location is not supported|location is not supported/i.test(String(text || ''));

// 提炼 agy 报错的真实原因，去掉固定前缀与冗长 URL，方便事件日志和表格预览一眼看出根因
export function summarizeError(text, maxLen = 100) {
  let s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(/^⚠\s*/, '');
  s = s.replace(/^agent executor error:\s*/i, '');
  s = s.replace(/^generating and executing:\s*/i, '');
  s = s.replace(/^request failed:\s*/i, '');
  s = s.replace(/^(?:Post|Get|Put|Delete)\s+"https?:\/\/([^/"?]+)[^"]*":\s*(.+)$/i, '$2 ($1)');
  if (s.length > maxLen) s = `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  return s;
}
export const GROUP_LABELS = { gemini: 'Gemini', partner: 'Claude/GPT', argon: 'Argon' };
export const WINDOWS = ['fiveHour', 'weekly'];
export const WINDOW_LABELS = { fiveHour: '5h', weekly: '周' };

export const DEFAULT_CONFIG = {
  autoRotate: true,
  // macOS 可选护栏：仅在普通 agy 的钥匙串刷新紧邻文件消失时恢复。
  keyringRefreshRecovery: false,
  // 本机模型池：仅使用模型目录中明确支持该模型的账号；空值表示不限定。
  modelPoolModel: '',
  // 账号「可用」要求这些组都还有额度；agy 默认模型是 Gemini，所以默认只看 gemini
  groups: ['gemini'],
  // 兼容旧配置字段；5h 与每周窗口已拆分为独立留量阈值（避免抽干到 0%，可单独调整）
  threshold: 0.03,
  fiveHourThreshold: 0.02,
  weeklyThreshold: 0.01,
  // 当前账号的额度巡检间隔（秒），实际会加 ±10% 抖动
  checkIntervalSec: 600,
  // 正在服务（最近 5 分钟有推理成功）的账号多久读一次额度（秒，±20% 抖动）。参考 AsterGate：忙碌账号每分钟读一次，
  // 闲置账号按上面的间隔。2026-11-26 实测几十个会话压在一个号上时 5h 额度每分钟掉 5%～15%，10 分钟一查会直接用到 0
  busyCheckIntervalSec: 60,
  // 两次自动切换的最小间隔（秒），防止来回抖动
  minSwitchIntervalSec: 300,
  // 每 24 小时自动切换次数上限：超过就停在当前账号，等人处理（风控护栏）
  maxSwitchesPerDay: 8,
  // 其他账号的额度快照多久内算「新鲜」，不新鲜的在换号前才现查（秒）
  candidateFreshSec: 1800,
  // 看到 agy 日志里出现额度报错后，最快多久复查一次当前账号（秒）
  logTriggerMinGapSec: 120,
  port: 18120,
  // 管理页面额外监听的地址（比如开发机内网 IP），默认只监听本机
  listen: ['127.0.0.1'],
  // Paseo 会话分配账号：fill = 新会话都用当前账号、用尽才换（同一时刻尽量只有一个账号在用）；
  // spread = 在负载均衡池（spreadAccounts）内按负载与额度节奏分配，最多同时用 spreadMaxAccounts 个账号
  assignMode: 'fill',
  spreadMaxAccounts: 2,
  // 指定参与负载均衡的账号邮箱白名单；为空表示所有启用账号都可参与，非空则严格限定在该列表内
  spreadAccounts: [],
  // 负载均衡会话粘性：同一会话（及跨进程续聊的同一对话 ID）始终固定在同一健康账号，保留提示词缓存，不因改白名单/权重/额度波动乱跳
  stickySessions: true,
  // 粘性账号不可用（额度用尽/冷却/停用/失效/验证/封禁）时是否允许自动切到池内其他健康账号：
  // true（默认）= 自动切号并把粘性交给新账号；false = 强粘性锁，禁止一切自动切号，仅允许手动改绑或在原账号恢复后继续
  stickyFailover: true,
  // 会话粘性保持时长（小时，默认 168h = 7 天；0 = 永久保持）
  stickyTtlHours: 168,
  // 负载均衡池默认出网代理（支持 http:// / https:// / socks5:// / socks5h:// / direct / 留空沿用全局环境）
  spreadProxyUrl: '',
  // 新号爬坡保护（参考 AsterGate antigravitytraffic）：新加入 rampHours 小时内限制最大并发会话数为 rampMaxSessions（0 = 关闭）
  rampHours: 24,
  rampMaxSessions: 4,
  // 故障自动冷却（参考 AsterGate failurepolicy / transientcooldown / verificationhold）与 ToS 封禁自动停用
  cooldownEnabled: true,
  tosAutoDisable: true,
  // Antigravity Starter Quota（免费入门套餐，或 Ultra/Pro 到期降级后）默认不参与调度：额度小、没有 neon 等模型、海外出口常被按地区拒绝
  scheduleStarter: false,
  // 会话因额度用尽停下后：换到有额度的账号，重启该会话的 agy acp，并发一条继续的消息
  autoResume: true,
  resumePrompt: '上一轮因为模型额度用尽中断了，现已切换到有额度的账号。请从中断的地方继续完成之前的任务。',
  // 同一会话两次自动继续的最小间隔（秒）与 24 小时上限，防止报错循环
  resumeMinGapSec: 180,
  maxResumesPerDay: 6,
  // 一轮因临时性错误（token 过期 401、网络错误、503）结束：不换号，等一会儿在同一轮里发继续；连续失败上限（成功推进后重置）
  retryPrompt: '上一轮因为临时错误（认证过期或网络问题）中断了。请从中断的地方继续完成之前的任务。',
  retryDelaySec: 20,
  maxRetriesPerTurn: 4,
  // 旧版中间层的会话空闲后自动让 Paseo 重新拉起升级，对话自动恢复。reload 会让 agy 结束整棵级联树
  // （ForceStopCascadeTree），所以只在：没有进行中的一轮、Paseo 不是运行中、10 分钟内没有活动、不在等额度、
  // agy 没有子进程且 15 分钟内日志里没有模型 / 工具 / 子代理调用时才动，每分钟最多 2 个。换号时中间层本来就会
  // 在两轮之间重启 agy，风险与此相同。取代旧的 autoUpgradeProxy（默认关）：旧版设置页保存时会把默认的 false
  // 一起写进配置，分不清是不是有意关闭，所以换了新名字
  proxyAutoUpgrade: true,
  // 守护进程定时检查并自动更新 agy-rotate（仅在 Git 主分支工作区干净且可 fast-forward 时自动 pull）；只重启守护进程，不碰 Paseo 会话
  autoUpdate: true,
  updateCheckIntervalSec: 3600,
  // 额度重置后自动预热：模型额度重置后超过 warmupIdleMin 分钟（默认 60 分钟）没有真实使用，自动发一条极轻请求启动窗口计时。
  // 默认关闭；可全局一键开启，或按单个账号单独开启/关闭（account.autoWarmup = true / false / null）
  autoWarmup: false,
  warmupIdleMin: 60,
};

export function normalizeConfig(raw = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...raw };
  cfg.modelPoolModel = typeof raw.modelPoolModel === 'string' ? raw.modelPoolModel.trim().toLowerCase() : '';
  cfg.groups = Array.isArray(cfg.groups) ? cfg.groups.filter(g => GROUPS.includes(g)) : DEFAULT_CONFIG.groups;
  if (!cfg.groups.length) cfg.groups = [...DEFAULT_CONFIG.groups];
  cfg.autoRotate = cfg.autoRotate !== false;
  cfg.keyringRefreshRecovery = raw.keyringRefreshRecovery === true;
  cfg.proxyAutoUpgrade = raw.proxyAutoUpgrade !== false;
  delete cfg.autoUpgradeProxy;
  cfg.autoUpdate = cfg.autoUpdate !== false;
  cfg.autoWarmup = raw.autoWarmup === true;
  cfg.stickySessions = cfg.stickySessions !== false;
  cfg.stickyFailover = cfg.stickyFailover !== false;
  cfg.cooldownEnabled = cfg.cooldownEnabled !== false;
  cfg.tosAutoDisable = cfg.tosAutoDisable !== false;
  cfg.scheduleStarter = Boolean(raw.scheduleStarter);
  cfg.assignMode = cfg.assignMode === 'spread' ? 'spread' : 'fill';
  // 负载均衡白名单：数组或逗号分隔字符串，统一小写去重
  const rawSpreadAccounts = Array.isArray(raw.spreadAccounts)
    ? raw.spreadAccounts
    : (typeof raw.spreadAccounts === 'string' ? raw.spreadAccounts.split(',') : DEFAULT_CONFIG.spreadAccounts);
  cfg.spreadAccounts = [...new Set(rawSpreadAccounts.map(s => String(s || '').trim().toLowerCase()).filter(Boolean))];
  cfg.spreadProxyUrl = normalizeProxyUrl(raw.spreadProxyUrl ?? DEFAULT_CONFIG.spreadProxyUrl);
  // 管理页面监听地址；127.0.0.1 总在第一位
  const listen = (Array.isArray(cfg.listen) ? cfg.listen : String(cfg.listen || '').split(','))
    .map(h => String(h).trim()).filter(h => /^[0-9a-fA-F.:]+$/.test(h) && h !== '0.0.0.0' && h !== '::');
  cfg.listen = ['127.0.0.1', ...new Set(listen.filter(h => h !== '127.0.0.1'))];
  cfg.autoResume = cfg.autoResume !== false;
  cfg.resumePrompt = typeof cfg.resumePrompt === 'string' && cfg.resumePrompt.trim() ? cfg.resumePrompt.trim().slice(0, 2000) : DEFAULT_CONFIG.resumePrompt;
  cfg.retryPrompt = typeof cfg.retryPrompt === 'string' && cfg.retryPrompt.trim() ? cfg.retryPrompt.trim().slice(0, 2000) : DEFAULT_CONFIG.retryPrompt;
  for (const key of ['threshold', 'fiveHourThreshold', 'weeklyThreshold', 'checkIntervalSec', 'busyCheckIntervalSec', 'minSwitchIntervalSec', 'maxSwitchesPerDay', 'candidateFreshSec', 'logTriggerMinGapSec', 'port', 'spreadMaxAccounts', 'stickyTtlHours', 'rampHours', 'rampMaxSessions', 'resumeMinGapSec', 'maxResumesPerDay', 'retryDelaySec', 'maxRetriesPerTurn', 'updateCheckIntervalSec', 'warmupIdleMin']) {
    const value = Number(cfg[key]);
    cfg[key] = Number.isFinite(value) && value >= 0 ? value : DEFAULT_CONFIG[key];
  }
  cfg.threshold = Math.min(cfg.threshold, 0.5);
  // 若旧配置自定义过非默认的 threshold 且未单独设置 5h/周阈值，则兼容沿用；否则使用新的默认 5h=2% / 周=1%
  const customLegacyThreshold = raw.threshold !== undefined && Number.isFinite(Number(raw.threshold)) && Number(raw.threshold) !== DEFAULT_CONFIG.threshold;
  if (raw.fiveHourThreshold === undefined && customLegacyThreshold) cfg.fiveHourThreshold = cfg.threshold;
  if (raw.weeklyThreshold === undefined && customLegacyThreshold) cfg.weeklyThreshold = cfg.threshold;
  cfg.fiveHourThreshold = Math.min(cfg.fiveHourThreshold, 0.5);
  cfg.weeklyThreshold = Math.min(cfg.weeklyThreshold, 0.5);
  cfg.checkIntervalSec = Math.max(cfg.checkIntervalSec, 120);
  cfg.busyCheckIntervalSec = Math.min(cfg.checkIntervalSec, Math.max(cfg.busyCheckIntervalSec, 30));
  cfg.updateCheckIntervalSec = Math.max(cfg.updateCheckIntervalSec, 300);
  cfg.spreadMaxAccounts = Math.max(1, Math.round(cfg.spreadMaxAccounts));
  cfg.stickyTtlHours = Math.min(8760, Math.max(0, Math.round(cfg.stickyTtlHours)));
  cfg.rampHours = Math.min(720, Math.max(0, cfg.rampHours));
  cfg.rampMaxSessions = Math.max(0, Math.round(cfg.rampMaxSessions));
  cfg.warmupIdleMin = Math.min(1440, Math.max(5, Math.round(cfg.warmupIdleMin)));
  return cfg;
}

// ------------------------------------------------------------------ 额度解析

function familyOf(groupName, bucketId) {
  if (String(bucketId || '').startsWith('gemini-argon-')) return 'argon';
  const name = String(groupName || '').toLowerCase();
  if (name.includes('argon')) return 'argon';
  if (name.includes('gemini')) return 'gemini';
  if (name.includes('claude') || name.includes('gpt') || name.includes('partner')) return 'partner';
  return '';
}

function windowOf(raw) {
  switch (String(raw || '').toLowerCase().trim()) {
    case '5h': case 'five-hour': case 'five_hour': return 'fiveHour';
    case 'weekly': case 'week': case '7d': case 'seven_day': case 'seven-day': return 'weekly';
    default: return '';
  }
}

function fraction(bucket) {
  for (const value of [bucket.remainingFraction, bucket.remaining_fraction, bucket.remaining?.remainingFraction]) {
    const n = Number(value);
    if (value !== undefined && value !== null && Number.isFinite(n)) return Math.max(0, Math.min(1, n));
  }
  return null;
}

function isoOrNull(value) {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// retrieveUserQuotaSummary → { gemini: { fiveHour: {remaining, resetAt}, weekly: {...} }, partner: ..., argon: ... }
export function parseQuotaSummary(doc) {
  const groups = {};
  for (const group of doc?.groups || []) {
    for (const bucket of group?.buckets || []) {
      const family = familyOf(group.displayName || group.display_name, bucket.bucketId || bucket.bucket_id);
      const win = windowOf(bucket.window);
      if (!family || !win) continue;
      const remaining = fraction(bucket);
      const resetAt = isoOrNull(bucket.resetTime || bucket.reset_time);
      if (remaining === null && !resetAt) continue;
      groups[family] ??= {};
      groups[family][win] = { remaining, resetAt };
    }
  }
  return groups;
}

// fetchAvailableModels 的兜底：只有按模型的剩余比例，没有 5h/周之分，记成 fiveHour
export function parseModelsCatalog(doc) {
  const groups = {};
  for (const [id, info] of Object.entries(doc?.models || {})) {
    const quota = info?.quotaInfo;
    if (!quota) continue;
    const lower = id.toLowerCase();
    const family = lower.includes('argon') ? 'argon' : lower.startsWith('gemini') ? 'gemini' : (lower.startsWith('claude') || lower.startsWith('gpt')) ? 'partner' : '';
    if (!family) continue;
    let remaining = quota.isExhausted ? 0 : fraction(quota);
    if (remaining === null) continue;
    const prev = groups[family]?.fiveHour;
    // 同组取最紧的那个模型，重置时间跟着它走
    if (!prev || remaining < prev.remaining) groups[family] = { fiveHour: { remaining, resetAt: isoOrNull(quota.resetTime) } };
  }
  return groups;
}

// fetchAvailableModels 里账号能用 / 被禁用的模型。套餐降级后（2026-11-26 实测 Google AI Ultra 到期变 Antigravity Starter Quota），
// 目录里 gemini-4-neon-low/medium/high/xhigh 只剩一条 gemini-4-neon-disabled（disabled: true），agy 再用 neon 就报 404 NOT_FOUND
export function parseModelAvailability(doc) {
  const enabled = new Set();
  const disabled = new Set();
  for (const [id, info] of Object.entries(doc?.models || {})) {
    const lower = id.toLowerCase();
    if (info?.disabled || lower.endsWith('-disabled')) disabled.add(lower.replace(/-disabled$/, ''));
    else enabled.add(lower);
  }
  return { enabled: [...enabled].sort(), disabled: [...disabled].sort() };
}

// 会话的模型在账号的模型目录里被禁用、且没有同名的可用档位 → 这个账号跑不了它；目录未知或认不出的模型当作可用
export function modelUnavailable(models, modelId) {
  const m = String(modelId || '').toLowerCase();
  if (!m || !models?.disabled?.length) return false;
  if (models.enabled?.includes(m)) return false;
  return models.disabled.some(base => m === base || m.startsWith(`${base}-`));
}

// 入门套餐（paidTier 形如「Antigravity Starter Quota」）
export const isStarterTier = meta => /starter/i.test(String(meta?.paidTier || ''));

// 默认「刷新额度」跳过的账号：停用、ToS 封禁、凭证失效、需要验证、不参与调度的 Starter。
// 冷却 / 额度用尽的号是健康的，照常刷新（要看它恢复没有）。返回跳过原因，空串表示要刷新
export function refreshSkipReason(account, meta = {}, cfg = DEFAULT_CONFIG) {
  if (account?.disabled) return '已停用';
  if (meta?.suspended) return 'ToS 封禁';
  if (meta?.invalid) return '凭证失效';
  if (meta?.verification) return '需要验证';
  if (!cfg?.scheduleStarter && isStarterTier(meta)) return 'Starter 不调度';
  return '';
}

// 额度汇总里有哪些组 / 窗口（如 gemini:5h,weekly）：构成变了多半是套餐变了（实测降级后 gemini 只剩每周窗口）
export function quotaShape(groups) {
  return Object.keys(groups || {}).sort().map(g => `${g}:${WINDOWS.filter(w => groups[g]?.[w]).join(',')}`).join(';');
}

// ------------------------------------------------------------------ 故障冷却与退避策略（参考 AsterGate）

const FALLBACK_COOLDOWN_BASE_MS = 30_000;
const FALLBACK_COOLDOWN_CAP_MS = 15 * 60_000;
const BACKOFF_FORGET_MS = 30 * 60_000;
const QUOTA_RESET_GRACE_MS = 2 * 60_000;
const MAX_HINTED_COOLDOWN_MS = 24 * 3600_000;
const VERIFICATION_RESTS_MS = [30 * 60_000, 2 * 3600_000, 6 * 3600_000, 24 * 3600_000];
const VERIFICATION_FORGET_MS = 24 * 3600_000;
const TRANSIENT_WINDOW_MS = 2 * 60_000;
const TRANSIENT_THRESHOLD = 2;
const NETWORK_THRESHOLD = 4;

// 确定性每账号抖动比例 [0, 1)，与 AsterGate failurepolicy.AccountJitterFraction 同算法（FNV-1a 64-bit）：
// 同账号抖动可预测，不同账号错峰恢复，避免多号同步起落暴露单操作员特征
export function accountJitterFraction(email) {
  const s = String(email || '').trim().toLowerCase();
  if (!s) return 0;
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < s.length; i += 1) {
    hash ^= BigInt(s.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return Number(hash >> 11n) / 9007199254740992; // 2^53
}

// 无 reset hint 时的指数退避：30s → 1m → 2m → 4m → 8m → 15m，叠加 [0, base) 确定性抖动
export function fallbackCooldownMs(level = 1, email = '', { withJitter = true } = {}) {
  const n = Math.max(1, Math.round(Number(level) || 1));
  let base = FALLBACK_COOLDOWN_BASE_MS;
  for (let i = 1; i < n; i += 1) {
    base = Math.min(FALLBACK_COOLDOWN_CAP_MS, base * 2);
  }
  if (!withJitter || !email) return base;
  return Math.round(base * (1 + accountJitterFraction(email)));
}

// 账号验证（403 VALIDATION_REQUIRED）阶梯冷却：30m → 2h → 6h → 24h
export function verificationHoldMs(level = 1) {
  const idx = Math.min(VERIFICATION_RESTS_MS.length, Math.max(1, Math.round(Number(level) || 1))) - 1;
  return VERIFICATION_RESTS_MS[idx];
}

export const COOLDOWN_KIND_LABELS = {
  quota_exhausted: '额度耗尽',
  rate_limited: '触发限流 (429)',
  overloaded: '服务过载 (503/529)',
  timeout: '上游超时 (504)',
  network: '连续网络错误',
  region: '地区限制 (400)',
  verification_required: '需要账号验证',
  tos_suspended: 'Google ToS 封禁',
};

// 返回当前生效中的冷却项（账号级优先，其次匹配指定额度组里最晚到期的组级冷却）；无生效冷却返回 null
export function activeCooldownOf(meta = {}, groups = GROUPS, now = Date.now()) {
  if (!meta || typeof meta !== 'object') return null;
  let active = null;
  const consider = (entry, scope, group = '') => {
    if (!entry?.until) return;
    const untilMs = Date.parse(entry.until);
    if (!Number.isFinite(untilMs) || untilMs <= now) return;
    if (!active || untilMs > active.untilMs) {
      active = { ...entry, scope, group, untilMs };
    }
  };
  consider(meta.cooldown, 'account', '');
  const gc = meta.groupCooldowns || {};
  const holds = meta.quotaHolds || {};
  const list = Array.isArray(groups) && groups.length ? groups : GROUPS;
  for (const g of list) {
    consider(gc[g], 'group', g);
    consider(holds[g], 'group', g);
  }
  return active;
}

// 把一次分类后的上游故障应用到账号 meta（纯函数，返回新 meta 及副作用动作描述）
export function applyFailureToMeta({ email = '', meta = {}, failure, group = '', cfg = DEFAULT_CONFIG, now = Date.now(), allowTransientCooldown = true } = {}) {
  const next = {
    ...meta,
    groupCooldowns: { ...(meta.groupCooldowns || {}) },
    failureBursts: { ...(meta.failureBursts || {}) },
    ...(meta.quotaHolds ? { quotaHolds: { ...meta.quotaHolds } } : {}),
  };
  if (!failure || !failure.kind) return { meta: next, changed: false, event: null };
  const nowIso = new Date(now).toISOString();

  // L1：Google ToS 封禁 → 标 suspended，按开关自动停用
  if (failure.kind === 'tos_suspended') {
    const first = !next.suspended;
    next.suspended = { at: next.suspended?.at || nowIso, message: failure.detail || 'Google Terms of Service suspension' };
    return {
      meta: next,
      changed: true,
      autoDisable: Boolean(cfg.tosAutoDisable),
      rescueSessions: true,
      event: first ? { type: 'tos-suspended', message: `${email} 被 Google 判定违反服务条款（403 ToS），已自动隔离${cfg.tosAutoDisable ? '并停用' : ''}：${next.suspended.message}` } : null,
    };
  }

  // L2：凭证吊销
  if (failure.kind === 'invalid_grant') {
    const first = !next.invalid;
    next.invalid = { at: nowIso, reason: failure.detail || 'invalid_grant' };
    return {
      meta: next,
      changed: true,
      rescueSessions: true,
      event: first ? { type: 'invalid', message: `${email} 的凭证已失效（${next.invalid.reason}），需要重新登录：agy-rotate login` } : null,
    };
  }

  // L3：账号验证挑战 → 按 30m → 2h → 6h → 24h 阶梯冷却（同 AsterGate verificationhold）
  if (failure.kind === 'verification_required') {
    const prev = next.verification || null;
    const prevUntil = prev?.until ? Date.parse(prev.until) : 0;
    if (prev && prevUntil > now) {
      // 同一轮冷却内不重复爬阶梯
      if (failure.url && !prev.url) next.verification = { ...prev, url: failure.url };
      return { meta: next, changed: Boolean(failure.url && !prev.url), event: null };
    }
    const lastSuccess = next.lastSuccessAt ? Date.parse(next.lastSuccessAt) : 0;
    const shouldClimb = Boolean(prev && prevUntil && now < prevUntil + VERIFICATION_FORGET_MS && !(lastSuccess > prevUntil));
    const level = shouldClimb ? Math.min(VERIFICATION_RESTS_MS.length, (prev.level || 1) + 1) : 1;
    const waitMs = verificationHoldMs(level);
    const until = new Date(now + waitMs).toISOString();
    next.verification = {
      at: prev?.at || nowIso,
      checkedAt: nowIso,
      url: failure.url || prev?.url || next.validationUrl || '',
      message: failure.detail || prev?.message || '需要账号验证',
      level,
      until,
    };
    return {
      meta: next,
      changed: true,
      rescueSessions: true,
      event: { type: 'verify-required', message: `${email} 需要 Google 账号验证（第 ${level} 级，休眠 ${fmtDuration(waitMs)}）：${next.verification.message}` },
    };
  }

  if (cfg.cooldownEnabled === false) return { meta: next, changed: false, event: null };

  const targetGroups = group && GROUPS.includes(group) ? [group] : (cfg.groups?.length ? cfg.groups : ['gemini']);

  // L4：429 额度用尽 / 限流 → 组级冷却（优先 Retry-After / 文本重置时间 + 2m 缓冲；无 hint 走 30s..15m + 确定性抖动）
  if (failure.kind === 'quota_exhausted' || failure.kind === 'rate_limited') {
    let appliedUntil = 0;
    let appliedLevel = 1;
    for (const g of targetGroups) {
      const prev = next.groupCooldowns[g];
      const prevUntil = prev?.until ? Date.parse(prev.until) : 0;
      const lastSuccess = next.lastSuccessAt ? Date.parse(next.lastSuccessAt) : 0;
      const stillEvidence = prev && prevUntil && now < prevUntil + BACKOFF_FORGET_MS && !(lastSuccess > prevUntil);
      const level = prevUntil > now ? (prev.level || 1) : (stillEvidence ? Math.min(6, (prev.level || 1) + 1) : 1);
      let durationMs;
      let hinted = false;
      if (failure.retryHintMs > 0) {
        const grace = failure.kind === 'quota_exhausted' ? QUOTA_RESET_GRACE_MS : 0;
        durationMs = Math.min(MAX_HINTED_COOLDOWN_MS, failure.retryHintMs + grace);
        hinted = true;
      } else {
        durationMs = fallbackCooldownMs(level, email, { withJitter: true });
      }
      const untilMs = Math.max(prevUntil, now + durationMs);
      next.groupCooldowns[g] = {
        until: new Date(untilMs).toISOString(),
        at: nowIso,
        kind: failure.kind,
        reason: COOLDOWN_KIND_LABELS[failure.kind] || failure.kind,
        detail: failure.detail || '',
        level,
        hinted,
      };
      // 带「Resets in …」的额度耗尽是 Google 的硬限流：另记一份 quotaHolds，只有推理真的成功或到期才解除。
      // 2026-11-26 实测：限流后额度汇总会显示接近满额（每周窗口从限流时刻重新起算），而旧版中间层收到 agy 的心跳 200
      // 就会清掉 groupCooldowns，被限流的号随即又被选中、一两次调用后再报 Individual quota reached
      if (hinted && failure.kind === 'quota_exhausted') {
        next.quotaHolds = { ...(next.quotaHolds || {}), [g]: { until: next.groupCooldowns[g].until, at: nowIso, detail: failure.detail || '' } };
      }
      appliedUntil = Math.max(appliedUntil, untilMs);
      appliedLevel = Math.max(appliedLevel, level);
    }
    return {
      meta: next,
      changed: true,
      cooled: true,
      event: {
        type: 'cooldown',
        message: `${email}（${targetGroups.map(g => GROUP_LABELS[g] || g).join('/')}）触发${COOLDOWN_KIND_LABELS[failure.kind]}，自动冷却 ${fmtDuration(appliedUntil - now)}（第 ${appliedLevel} 级）`,
      },
    };
  }

  // L5a：地区限制（400）→ 短暂组级冷却 10s（或按 hint），方便立刻绕开而不锁死账号
  if (failure.kind === 'region') {
    if (!allowTransientCooldown) return { meta: next, changed: false, event: null };
    const waitMs = Math.min(5 * 60_000, Math.max(10_000, failure.retryHintMs || 10_000));
    const untilIso = new Date(now + waitMs).toISOString();
    for (const g of targetGroups) {
      next.groupCooldowns[g] = {
        until: untilIso,
        at: nowIso,
        kind: 'region',
        reason: COOLDOWN_KIND_LABELS.region,
        detail: failure.detail || '',
        level: 1,
        hinted: Boolean(failure.retryHintMs),
      };
    }
    return {
      meta: next,
      changed: true,
      cooled: true,
      event: { type: 'cooldown', message: `${email} 遇到地区限制，短冷却 ${fmtDuration(waitMs)} 以便绕行` },
    };
  }

  // L5b：503 过载 / 529 / 504 超时 / 连续网络错误 → 2 分钟滑窗爆发门限（单次不冷却，防雪崩！）
  if (failure.kind === 'overloaded' || failure.kind === 'timeout' || failure.kind === 'network') {
    const burstKey = failure.kind === 'network' ? 'network' : `${targetGroups[0]}:transient`;
    const threshold = failure.kind === 'network' ? NETWORK_THRESHOLD : TRANSIENT_THRESHOLD;
    const prev = next.failureBursts[burstKey];
    const prevLast = prev?.lastAt ? Date.parse(prev.lastAt) : 0;
    const prevFirst = prev?.firstAt ? Date.parse(prev.firstAt) : 0;
    const inWindow = Boolean(prev && now - prevLast <= TRANSIENT_WINDOW_MS && now - prevFirst <= TRANSIENT_WINDOW_MS);
    const count = inWindow ? (prev.count || 0) + 1 : 1;
    next.failureBursts[burstKey] = { count, firstAt: inWindow ? prev.firstAt : nowIso, lastAt: nowIso };
    if (count < threshold || !allowTransientCooldown) {
      return { meta: next, changed: true, cooled: false, event: null };
    }
    // 触发短暂自愈冷却并重置计数
    delete next.failureBursts[burstKey];
    if (failure.kind === 'network') {
      const waitMs = 60_000;
      next.cooldown = {
        until: new Date(now + waitMs).toISOString(),
        at: nowIso,
        kind: 'network',
        reason: COOLDOWN_KIND_LABELS.network,
        detail: failure.detail || '',
        level: 1,
        hinted: false,
      };
      return {
        meta: next,
        changed: true,
        cooled: true,
        event: { type: 'cooldown', message: `${email} 在 2 分钟内连续网络失败 ${count} 次，短暂冷却 ${fmtDuration(waitMs)}` },
      };
    }
    const waitMs = failure.kind === 'timeout' ? 60_000 : Math.min(60_000, Math.max(30_000, failure.retryHintMs || 30_000));
    const untilIso = new Date(now + waitMs).toISOString();
    for (const g of targetGroups) {
      next.groupCooldowns[g] = {
        until: untilIso,
        at: nowIso,
        kind: failure.kind,
        reason: COOLDOWN_KIND_LABELS[failure.kind],
        detail: failure.detail || '',
        level: 1,
        hinted: Boolean(failure.retryHintMs),
      };
    }
    return {
      meta: next,
      changed: true,
      cooled: true,
      event: { type: 'cooldown', message: `${email}（${targetGroups.map(g => GROUP_LABELS[g] || g).join('/')}）2 分钟内连续${COOLDOWN_KIND_LABELS[failure.kind]} ${count} 次，短暂冷却 ${fmtDuration(waitMs)}` },
    };
  }

  return { meta: next, changed: false, event: null };
}

// 一次成功响应：重置滑窗爆发计数、清除已到期/该组的退避阶梯，记录最近成功时间
// inference：推理请求真的成功了（不是 fetchAvailableModels / loadCodeAssist 这类心跳），才解除该组的额度硬限流
export function applySuccessToMeta({ meta = {}, group = '', now = Date.now(), inference = false } = {}) {
  const nowIso = new Date(now).toISOString();
  const next = {
    ...meta,
    lastSuccessAt: nowIso,
    groupCooldowns: { ...(meta.groupCooldowns || {}) },
    failureBursts: { ...(meta.failureBursts || {}) },
  };
  let changed = !meta.lastSuccessAt || now - (Date.parse(meta.lastSuccessAt) || 0) > 60_000;
  // 真实推理成功单独记：额度巡检也会走这里，lastSuccessAt 分不出账号是不是正在服务
  if (inference) {
    if (!meta.lastServedAt || now - (Date.parse(meta.lastServedAt) || 0) > 60_000) changed = true;
    next.lastServedAt = nowIso;
  }
  if (next.failureBursts.network) { delete next.failureBursts.network; changed = true; }
  if (group && next.failureBursts[`${group}:transient`]) { delete next.failureBursts[`${group}:transient`]; changed = true; }
  if (next.cooldown && Date.parse(next.cooldown.until || 0) <= now) { delete next.cooldown; changed = true; }
  if (group && next.groupCooldowns[group]) {
    delete next.groupCooldowns[group];
    changed = true;
  }
  const holdUntil = Date.parse(next.quotaHolds?.[group]?.until || 0) || 0;
  if (group && next.quotaHolds?.[group] && (inference || holdUntil <= now)) {
    next.quotaHolds = { ...next.quotaHolds };
    delete next.quotaHolds[group];
    changed = true;
  }
  return { meta: next, changed };
}

// ------------------------------------------------------------------ 可用性

function resolveWindowThreshold(thresholdSpec, win) {
  if (typeof thresholdSpec === 'number') return thresholdSpec;
  if (thresholdSpec && typeof thresholdSpec === 'object') {
    if (win === 'fiveHour' && Number.isFinite(thresholdSpec.fiveHourThreshold)) return thresholdSpec.fiveHourThreshold;
    if (win === 'weekly' && Number.isFinite(thresholdSpec.weeklyThreshold)) return thresholdSpec.weeklyThreshold;
    if (win === 'fiveHour' && Number.isFinite(thresholdSpec.fiveHour)) return thresholdSpec.fiveHour;
    if (win === 'weekly' && Number.isFinite(thresholdSpec.weekly)) return thresholdSpec.weekly;
    if (Number.isFinite(thresholdSpec.threshold)) return thresholdSpec.threshold;
  }
  return DEFAULT_CONFIG.threshold;
}

// ------------------------------------------------------------------ 消耗速度与预留线（参考 AsterGate 的忙碌账号读数与保护线）

// 最近这么久有推理成功算「正在服务」：只对这类账号按消耗速度外推（AsterGate CCHostTrafficWindow 同为 5 分钟）
export const BUSY_WINDOW_MS = 5 * 60_000;
// 外推最多看这么远：读数太旧时速度已不可信，不能无限外推把账号一直判成到线
export const MAX_PROJECTION_MS = 10 * 60_000;

export function isBusy(meta, now = Date.now()) {
  return now - (Date.parse(meta?.lastServedAt || 0) || 0) < BUSY_WINDOW_MS;
}

// 额度读数是一阵一阵更新的（2026-11-27 实测：换到一个号的第一分钟从 100% 跳到 66%，之后又平几分钟），两次读数相减
// 会把一次跳变放大成每分钟三十几个百分点，在还剩六成时就判到线、来回换号。所以留最近几次读数，用 5 分钟窗口里
// 最早一次到这次的跌幅算速度，跨度不足 3 分钟按 3 分钟算。只比同一窗口（重置时间差不到 2 分钟）。
// 返回 { burn: { [group]: { [win]: { perMin, at } } }, samples }
export const BURN_WINDOW_MS = 5 * 60_000;
export const BURN_MIN_SPAN_MS = 3 * 60_000;
export function updateBurn(prev, next, now = Date.now()) {
  const snap = {};
  for (const [g, grp] of Object.entries(next?.groups || {})) {
    for (const win of WINDOWS) {
      const w = grp?.[win];
      if (Number.isFinite(w?.remaining)) (snap[g] ??= {})[win] = { r: w.remaining, reset: w.resetAt || '' };
    }
  }
  // 旧数据没有 samples：把上一次读数当作一个样本
  let history = Array.isArray(prev?.samples) ? prev.samples : [];
  if (!history.length && prev?.groups && prev.checkedAt) {
    const old = {};
    for (const [g, grp] of Object.entries(prev.groups)) {
      for (const win of WINDOWS) if (Number.isFinite(grp?.[win]?.remaining)) (old[g] ??= {})[win] = { r: grp[win].remaining, reset: grp[win].resetAt || '' };
    }
    history = [{ at: prev.checkedAt, w: old }];
  }
  history = history.filter(s => now - (Date.parse(s.at) || 0) <= BURN_WINDOW_MS && now - (Date.parse(s.at) || 0) >= 0);
  const burn = {};
  for (const [g, wins] of Object.entries(snap)) {
    for (const [win, cur] of Object.entries(wins)) {
      const base = history.find(s => {
        const o = s.w?.[g]?.[win];
        return o && Number.isFinite(o.r) && Math.abs((Date.parse(o.reset) || 0) - (Date.parse(cur.reset) || 0)) < 120_000;
      });
      if (!base) continue;
      const span = now - Date.parse(base.at);
      if (span < 20_000) continue;
      const perMin = Math.max(0, base.w[g][win].r - cur.r) / (Math.max(span, BURN_MIN_SPAN_MS) / 60_000);
      if (perMin > 0) (burn[g] ??= {})[win] = { perMin: Math.round(perMin * 1e6) / 1e6, at: new Date(now).toISOString() };
    }
  }
  const samples = [...history, { at: new Date(now).toISOString(), w: snap }].slice(-8);
  return { burn, samples };
}

// 正在服务的账号：余量按「上次读数 − 速度 ×（距读数时间 + 到下次读数的时间）」估，到预留线就提前停用，
// 不等真的读到线（读数间隔内会继续烧，几十个会话时一分钟就能掉 10% 以上）
export function projectedGroups(quota, meta, cfg, now = Date.now()) {
  if (!quota?.groups || !quota.burn || !isBusy(meta, now)) return null;
  const checkedAt = Date.parse(quota.checkedAt || 0) || 0;
  const lookahead = ((cfg?.busyCheckIntervalSec ?? DEFAULT_CONFIG.busyCheckIntervalSec) * 1.2 + 30) * 1000;
  const horizonMin = Math.min(Math.max(0, now - checkedAt) + lookahead, MAX_PROJECTION_MS) / 60_000;
  let changed = false;
  const groups = {};
  for (const [g, grp] of Object.entries(quota.groups)) {
    groups[g] = { ...grp };
    for (const win of WINDOWS) {
      const rate = quota.burn?.[g]?.[win]?.perMin;
      if (!(rate > 0) || !Number.isFinite(grp?.[win]?.remaining)) continue;
      groups[g][win] = { ...grp[win], remaining: Math.max(0, grp[win].remaining - rate * horizonMin), projected: true };
      changed = true;
    }
  }
  return changed ? groups : null;
}

// 一个组：任一窗口剩余 ≤ 该窗口阈值（5h 默认 2%，周默认 1%）且重置时间未到 → 用尽；可用时刻取最晚的重置时间
export function groupStatus(group, thresholdSpec, now = Date.now()) {
  if (!group) return { known: false, exhausted: false, remaining: null, availableAt: null };
  let exhausted = false;
  let availableAt = null;
  let remaining = null;
  for (const win of WINDOWS) {
    const w = group[win];
    if (!w) continue;
    const lim = resolveWindowThreshold(thresholdSpec, win);
    if (w.remaining !== null && w.remaining !== undefined) remaining = remaining === null ? w.remaining : Math.min(remaining, w.remaining);
    if (w.remaining === null || w.remaining === undefined || w.remaining > lim) continue;
    const reset = w.resetAt ? Date.parse(w.resetAt) : NaN;
    // 已过重置时间的「用尽」快照不再可信，当作未知
    if (Number.isFinite(reset) && reset <= now) continue;
    exhausted = true;
    if (Number.isFinite(reset) && (availableAt === null || reset > availableAt)) availableAt = reset;
  }
  return { known: true, exhausted, remaining, availableAt };
}

// 模型所属的额度组：Claude / GPT 走 partner，Argon 单独一组，其余 Gemini（Neon / Hydrogen / Flash）；认不出返回空
export function modelGroup(modelId) {
  const m = String(modelId || '').toLowerCase();
  if (/claude|gpt|partner/.test(m)) return 'partner';
  if (m.includes('argon')) return 'argon';
  if (m.includes('gemini')) return 'gemini';
  return '';
}

// agy 刚报过额度错误时，判定用尽的阈值放宽到这个比例：额度汇总可能比实际拒绝慢一步（还显示几个百分点就已经 429）
export const QUOTA_HINT_THRESHOLD = 0.1;

// 某个会话的判定配置：知道它用的模型，就只看该模型所属的额度组；quotaHint = agy 刚报过额度错误
export function sessionConfig(cfg, { model = '', quotaHint = false } = {}) {
  const group = modelGroup(model);
  const requestedModel = String(model || '').toLowerCase();
  const poolFamily = String(cfg.modelPoolModel || '').replace(/-(low|medium|high|xhigh)$/, '');
  const fiveHourThreshold = quotaHint ? Math.max(cfg.fiveHourThreshold ?? cfg.threshold, QUOTA_HINT_THRESHOLD) : (cfg.fiveHourThreshold ?? cfg.threshold);
  const weeklyThreshold = quotaHint ? Math.max(cfg.weeklyThreshold ?? cfg.threshold, QUOTA_HINT_THRESHOLD) : (cfg.weeklyThreshold ?? cfg.threshold);
  return {
    ...cfg,
    // 已有 ACP 会话使用自己的模型；只有模型属于当前模型池时才应用池过滤。
    modelPoolModel: poolFamily && (requestedModel === poolFamily || requestedModel.startsWith(`${poolFamily}-`)) ? cfg.modelPoolModel : '',
    groups: group ? [group] : cfg.groups,
    // accountStatus 据此排除套餐里没有这个模型的账号
    model: requestedModel,
    threshold: quotaHint ? Math.max(cfg.threshold, QUOTA_HINT_THRESHOLD) : cfg.threshold,
    fiveHourThreshold,
    weeklyThreshold,
  };
}

// 新号爬坡判定（参考 AsterGate antigravitytraffic.Ramping）
export function isRamping(account, cfg = DEFAULT_CONFIG, now = Date.now()) {
  const hours = Number(cfg?.rampHours ?? DEFAULT_CONFIG.rampHours);
  if (!(hours > 0) || !account?.addedAt) return false;
  const added = Date.parse(account.addedAt);
  return Number.isFinite(added) && now - added < hours * 3600_000;
}

// 账号当前有效最大并发会话数（0 = 不限）：取账号手动上限与新号爬坡上限的较小正值
export function effectiveMaxSessions(account, cfg = DEFAULT_CONFIG, now = Date.now()) {
  const explicit = Number(account?.maxSessions) > 0 ? Math.round(Number(account.maxSessions)) : 0;
  const rampCap = isRamping(account, cfg, now) && Number(cfg?.rampMaxSessions) > 0 ? Math.round(Number(cfg.rampMaxSessions)) : 0;
  if (explicit && rampCap) return Math.min(explicit, rampCap);
  return explicit || rampCap || 0;
}

// 账号在当前配置下能不能用：{ usable, reason, availableAt, score, fresh, cooldown }
export function accountStatus({ account, meta = {}, quota, cfg, now = Date.now() }) {
  if (meta?.suspended) return { usable: false, reason: 'suspended', detail: meta.suspended.message || '' };
  if (account?.disabled) return { usable: false, reason: 'disabled' };
  if (meta?.invalid) return { usable: false, reason: 'invalid' };
  if (meta?.verification) {
    const until = Date.parse(meta.verification.until || 0);
    return { usable: false, reason: 'verify', availableAt: Number.isFinite(until) && until > now ? until : null };
  }
  if (!cfg?.scheduleStarter && isStarterTier(meta)) return { usable: false, reason: 'starter', detail: meta.paidTier };
  // 模型池必须是明确可用；目录缺失或刷新失败时不把未知账号当作候选。
  if (cfg?.modelPoolModel && (meta?.models?.error || !Array.isArray(meta?.models?.enabled) || !meta.models.enabled.includes(cfg.modelPoolModel))) {
    return { usable: false, reason: 'model-pool', detail: '当前模型池不支持或模型目录未确认' };
  }
  // 放在冷却之前：套餐里没有这个模型不会随冷却结束恢复，会话应当尽快迁走
  if (cfg?.model && modelUnavailable(meta?.models, cfg.model)) return { usable: false, reason: 'model', detail: meta.paidTier || '' };
  const cd = cfg?.cooldownEnabled === false ? null : activeCooldownOf(meta, cfg?.groups || GROUPS, now);
  if (cd) {
    return { usable: false, reason: 'cooling', availableAt: cd.untilMs, cooldown: cd };
  }
  if (!quota?.groups) return { usable: true, reason: 'unknown', fresh: false, score: null };
  let availableAt = null;
  let score = null;
  let exhausted = false;
  let projected = false;
  const proj = projectedGroups(quota, meta, cfg, now);
  for (const g of cfg.groups) {
    const s = groupStatus(quota.groups[g], cfg, now);
    if (s.exhausted) {
      exhausted = true;
      if (s.availableAt !== null && (availableAt === null || s.availableAt > availableAt)) availableAt = s.availableAt;
    }
    if (s.remaining !== null) score = score === null ? s.remaining : Math.min(score, s.remaining);
    // 读数还在线上，但照现在的消耗速度下次读数前就会过线：提前停用
    if (!s.exhausted && proj?.[g]) {
      const p = groupStatus(proj[g], cfg, now);
      if (p.exhausted) {
        exhausted = true;
        projected = true;
        if (p.availableAt !== null && (availableAt === null || p.availableAt > availableAt)) availableAt = p.availableAt;
      }
    }
  }
  const checkedAt = Date.parse(quota.checkedAt || 0) || 0;
  const fresh = now - checkedAt <= cfg.candidateFreshSec * 1000;
  if (exhausted) return { usable: false, reason: 'exhausted', availableAt, score, fresh, ...(projected ? { projected: true } : {}) };
  return { usable: true, reason: fresh ? 'ok' : 'stale', fresh, score };
}

// 会话不能再用这个账号、需要换号的原因（accountStatus().reason）
export const UNUSABLE_REASONS = ['exhausted', 'cooling', 'verify', 'invalid', 'disabled', 'suspended', 'model', 'starter', 'model-pool'];
// 其中不会自己恢复的：会话应当改绑到别的账号（missing = 账号已从池里删除）
export const DEAD_REASONS = ['invalid', 'disabled', 'verify', 'suspended', 'missing', 'model', 'starter', 'model-pool'];

// 候选排序：新鲜且可用的在前（剩余多的优先），其次是未知/过期的（最久没用过的优先）；不可用的不返回
export function rankCandidates({ accounts, state, cfg, now = Date.now(), exclude = [] }) {
  const list = [];
  for (const account of accounts) {
    if (exclude.includes(account.email)) continue;
    const status = accountStatus({ account, meta: state.meta?.[account.email], quota: state.quota?.[account.email], cfg, now });
    if (!status.usable) continue;
    const lastActivated = Date.parse(state.meta?.[account.email]?.lastActivatedAt || 0) || 0;
    list.push({ email: account.email, status, lastActivated });
  }
  list.sort((a, b) => {
    if (a.status.fresh !== b.status.fresh) return a.status.fresh ? -1 : 1;
    const sa = a.status.score ?? 0.5;
    const sb = b.status.score ?? 0.5;
    if (Math.abs(sa - sb) > 0.05) return sb - sa;
    return a.lastActivated - b.lastActivated;
  });
  return list;
}

export function switchesInLastDay(state, now = Date.now()) {
  return (state.switches || []).filter(s => s.auto && now - Date.parse(s.at) < 86400_000).length;
}

// login 命令进行中（超过 30 分钟视为残留，不再生效）
export const LOGIN_TTL_MS = 30 * 60_000;
export function loginActive(state, now = Date.now()) {
  return Boolean(state.login && now - (Date.parse(state.login.since) || 0) < LOGIN_TTL_MS);
}

// 自动轮换护栏：返回 null 表示可以切，否则返回原因
export function rotationBlocked(state, cfg, now = Date.now()) {
  if (!cfg.autoRotate) return '自动轮换已关闭';
  if (loginActive(state, now)) return '正在添加账号（login 进行中）';
  if (state.tokenFileMissing) return '凭证文件不存在（可能执行了 /logout），等新登录或手动 use';
  const last = (state.switches || []).filter(s => s.auto).at(-1);
  if (last && now - Date.parse(last.at) < cfg.minSwitchIntervalSec * 1000) return `距上次自动切换不足 ${cfg.minSwitchIntervalSec}s`;
  if (switchesInLastDay(state, now) >= cfg.maxSwitchesPerDay) return `24 小时内自动切换已达上限 ${cfg.maxSwitchesPerDay} 次`;
  return null;
}

// ------------------------------------------------------------------ 负载均衡权重与会话选号（参考 AsterGate paced_quota）

// 5h 窗口消耗速率刹车（对标 AsterGate pacebrake）：消耗速度 ≤60% 可持续速率时不降权；超速线性刹车最低到 0.15
export function fiveHourBrakeFactor(groupQuota, fiveHourThreshold = 0.02, now = Date.now()) {
  const w = groupQuota?.fiveHour;
  if (!w || w.remaining === null || w.remaining === undefined) return 1;
  const line = Math.max(0.1, 1 - fiveHourThreshold);
  const used = Math.max(0, 1 - w.remaining);
  let progress = 1;
  if (w.resetAt) {
    const resetMs = Date.parse(w.resetAt);
    if (Number.isFinite(resetMs)) {
      if (resetMs <= now) return 1; // 窗口已重置
      progress = Math.min(1, Math.max(0.05, 1 - (resetMs - now) / (5 * 3600_000)));
    }
  }
  const pace = used / (line * progress);
  if (pace <= 0.6) return 1;
  if (pace >= 1.0) return 0.15;
  return 1 - 0.85 * ((pace - 0.6) / 0.4);
}

// 周余量因子（参考 AsterGate sticky_quota + antigravitytraffic.NeutralMissingQuota）：
// 未知额度的新号按中性值 0.65 计算，不被当作最空闲账号一拥而上
export function weeklyHeadroomFactor(groupQuota, weeklyThreshold = 0.01) {
  const w = groupQuota?.weekly;
  if (!w || w.remaining === null || w.remaining === undefined) return 0.65;
  const usable = Math.max(0, w.remaining - weeklyThreshold);
  const lowBalance = usable < 0.2 ? Math.max(0.1, (usable / 0.2) ** 2) : 1;
  return Math.max(0.1, (0.35 + 0.65 * Math.min(1, usable)) * lowBalance);
}

export function spreadPoolAccounts(accounts, cfg = DEFAULT_CONFIG) {
  const allow = Array.isArray(cfg?.spreadAccounts) ? cfg.spreadAccounts : [];
  if (!allow.length) return accounts;
  const set = new Set(allow.map(e => String(e).toLowerCase()));
  return accounts.filter(a => set.has(a.email));
}

function parseTs(value) {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

// 是否处于「强粘性锁」模式（负载均衡 + 开启会话粘性 + 禁止异常自动切号，仅允许手动换号）
export function isStrictSticky(cfg = DEFAULT_CONFIG) {
  return Boolean(cfg?.assignMode === 'spread' && cfg?.stickySessions !== false && cfg?.stickyFailover === false);
}

// 判定一条会话/对话粘性记录在当前配置与时刻下是否仍然有效
export function isStickyValid(record, cfg = DEFAULT_CONFIG, now = Date.now()) {
  if (!record?.email) return false;
  if (cfg?.stickySessions === false) return false;
  const ttlHours = Number(cfg?.stickyTtlHours ?? DEFAULT_CONFIG.stickyTtlHours);
  if (!(ttlHours > 0)) return true; // 0 = 永久保持
  const ts = Math.max(
    parseTs(record.lastActivityAt),
    parseTs(record.lastPromptAt),
    parseTs(record.updatedAt),
    parseTs(record.at),
    parseTs(record.startedAt),
  );
  if (!ts) return true;
  return now - ts <= ttlHours * 3600_000;
}

// 清理过期与超出上限的对话级粘性表（sessionId → { email, at, updatedAt, key }）
export function pruneSessionSticky(map = {}, cfg = DEFAULT_CONFIG, now = Date.now(), maxEntries = 3000) {
  const entries = Object.entries(map || {}).filter(([, v]) => v?.email && isStickyValid(v, { ...cfg, stickySessions: true }, now));
  if (entries.length > maxEntries) {
    entries.sort((a, b) => Math.max(parseTs(b[1].updatedAt), parseTs(b[1].at)) - Math.max(parseTs(a[1].updatedAt), parseTs(a[1].at)));
    entries.length = maxEntries;
  }
  return Object.fromEntries(entries);
}

// 给一个 Paseo / ACP 会话选账号。
// fill 模式（集中使用）优先跟进当前全局 active 账号（避免切了当前账号后老会话重启仍粘在旧账号上）；
// spread 模式（负载均衡）对已有健康绑定实行强会话粘性（参考 AsterGate StickyQuota / AffinitySticky：
// 只要原账号健康且未过粘性 TTL，即使调整白名单、权重、并发上限或另一账号额度更多也不迁移）；
// 新会话及跨进程按 sessionId 续聊时：优先恢复对话级粘性，其次在 spreadAccounts 白名单内按
// 「活跃会话 / (权重 × 5h刹车 × 周余量)」均衡分配，并遵守新号爬坡与账号并发软上限。
export function chooseAccountForAgent({ accounts, state, cfg, now = Date.now(), agentId, sessionId = '', liveCounts = {}, exclude = [] }) {
  const byEmail = new Map(accounts.map(a => [a.email, a]));
  const statusOf = email => accountStatus({ account: byEmail.get(email), meta: state.meta?.[email], quota: state.quota?.[email], cfg, now });
  const binding = agentId ? state.agents?.[agentId] : null;

  if (cfg.assignMode === 'fill') {
    const activeUsable = Boolean(state.active && byEmail.has(state.active) && !exclude.includes(state.active) && statusOf(state.active).usable);
    if (activeUsable && !binding?.pinned) {
      return { email: state.active, reason: 'fill-active', usable: true };
    }
    if (binding && byEmail.has(binding.email) && !exclude.includes(binding.email) && statusOf(binding.email).usable) {
      return { email: binding.email, reason: 'sticky', usable: true };
    }
    const usable = rankCandidates({ accounts, state, cfg, now, exclude });
    if (!usable.length) {
      if (cfg.modelPoolModel) return { email: null, reason: 'none-usable', usable: false };
      const fallback = [binding?.email, state.active, ...accounts.map(a => a.email)]
        .find(e => e && byEmail.has(e) && !byEmail.get(e).disabled && !state.meta?.[e]?.invalid && !state.meta?.[e]?.suspended);
      return { email: fallback || null, reason: 'none-usable', usable: false };
    }
    if (state.active && usable.some(c => c.email === state.active)) return { email: state.active, reason: 'fill-active', usable: true };
    return { email: usable[0].email, reason: 'fill-next', usable: true };
  }

  // spread 负载均衡模式
  const poolScope = spreadPoolAccounts(accounts, cfg);
  const strictSticky = isStrictSticky(cfg);
  // 1) Agent 级会话粘性：手动 pinned 或开启会话粘性且未过 TTL → 健康时绝不因改白名单/权重/并发而踢走；
  //    默认（stickyFailover=true）在原账号不可用时自动切到池内其他健康账号；强粘性锁（stickyFailover=false）禁止自动切号
  if (binding && byEmail.has(binding.email) && !exclude.includes(binding.email) && (binding.pinned || isStickyValid(binding, cfg, now))) {
    const bStatus = statusOf(binding.email);
    if (bStatus.usable) return { email: binding.email, reason: 'sticky', usable: true };
    if (strictSticky) return { email: binding.email, reason: 'sticky-locked', usable: false };
  }
  // 2) 对话级（ACP sessionId）会话粘性：跨进程重启 / 新建客户端 session/load 续聊时自动回到原账号，保留提示词缓存
  const stickyRec = sessionId ? state.sessionSticky?.[sessionId] : null;
  if (stickyRec && byEmail.has(stickyRec.email) && !exclude.includes(stickyRec.email) && isStickyValid(stickyRec, cfg, now)) {
    const sStatus = statusOf(stickyRec.email);
    if (sStatus.usable) return { email: stickyRec.email, reason: 'session-sticky', usable: true };
    if (strictSticky) return { email: stickyRec.email, reason: 'session-sticky-locked', usable: false };
  }
  const usable = rankCandidates({ accounts: poolScope, state, cfg, now, exclude });
  if (!usable.length) {
    if (cfg.modelPoolModel) return { email: null, reason: 'none-usable', usable: false };
    // 负载均衡白名单全部不可用时的兜底：仍在白名单内（或全池）选一个未停用/未封禁/未失效的账号让 agy 能启动
    const fallbackPool = poolScope.length ? poolScope : accounts;
    const fallback = [binding?.email, state.active, ...fallbackPool.map(a => a.email), ...accounts.map(a => a.email)]
      .find(e => e && byEmail.has(e) && !byEmail.get(e).disabled && !state.meta?.[e]?.invalid && !state.meta?.[e]?.suspended);
    return { email: fallback || null, reason: 'none-usable', usable: false };
  }

  const inUse = usable.filter(c => (liveCounts[c.email] || 0) > 0);
  let pool = inUse.length >= cfg.spreadMaxAccounts ? inUse : usable;
  // 软并发上限（账号 maxSessions / 新号爬坡 rampMaxSessions）：有未达上限的候选时优先从中选，全部满载时自动放开
  const underCap = pool.filter(c => {
    const cap = effectiveMaxSessions(byEmail.get(c.email), cfg, now);
    return !cap || (liveCounts[c.email] || 0) < cap;
  });
  if (underCap.length) pool = underCap;

  const mainGroup = cfg.groups?.[0] || 'gemini';
  const loadOf = c => {
    const acc = byEmail.get(c.email);
    const weight = Number(acc?.weight) > 0 ? Number(acc.weight) : 1;
    const gq = state.quota?.[c.email]?.groups?.[mainGroup];
    const brake = fiveHourBrakeFactor(gq, cfg.fiveHourThreshold ?? cfg.threshold, now);
    const headroom = weeklyHeadroomFactor(gq, cfg.weeklyThreshold ?? cfg.threshold);
    const effWeight = Math.max(0.05, weight * brake * headroom);
    const sessions = liveCounts[c.email] || 0;
    // 主排序：单位权重会话负载越低越优先；同为 0 会话时，剩余额度更高的优先（新号未知额度 score=null → 0.5 中性）
    const remTie = 1 - (c.status.score ?? 0.5);
    return sessions / effWeight + remTie * 0.05;
  };

  let best = pool[0];
  let bestScore = loadOf(best);
  for (let i = 1; i < pool.length; i += 1) {
    const s = loadOf(pool[i]);
    if (s < bestScore) {
      best = pool[i];
      bestScore = s;
    }
  }
  return { email: best.email, reason: 'spread', usable: true };
}

// 自动继续的护栏：返回 null 表示可以继续，否则返回原因
export function resumeBlocked(binding, cfg, now = Date.now()) {
  if (!cfg.autoResume) return '自动继续已关闭';
  const resumes = (binding?.resumes || []).map(t => Date.parse(t)).filter(t => now - t < 86400_000);
  const last = Math.max(0, ...resumes);
  if (last && now - last < cfg.resumeMinGapSec * 1000) return `距上次自动继续不足 ${cfg.resumeMinGapSec}s`;
  if (resumes.length >= cfg.maxResumesPerDay) return `24 小时内自动继续已达上限 ${cfg.maxResumesPerDay} 次`;
  return null;
}

// ------------------------------------------------------------------ 凭证文件变化分类

// agy 运行中的老进程每小时刷新 token 并写回凭证文件，会把切换「冲掉」；新登录则会带来新的 refresh_token。
//   new-account：池里没有的邮箱 → 收进池子并设为当前（用户刚用 agy 登录了新号）
//   relogin：池里有、但 refresh_token 变了 → 用户重新登录了这个号，更新并设为当前
//   sync：就是当前账号 → 只同步最新 access_token
//   writeback：池里其他账号、refresh_token 没变 → 老进程写回，保存它的 token 后恢复当前账号
export function classifyTokenFile({ fileEmail, fileRefresh, vaultRefresh, active }) {
  if (!fileEmail) return 'unknown';
  if (vaultRefresh === undefined) return 'new-account';
  if (fileRefresh && vaultRefresh && fileRefresh !== vaultRefresh) return 'relogin';
  if (!active || fileEmail === active) return 'sync';
  return 'writeback';
}

// ------------------------------------------------------------------ 展示

export function fmtPct(value) {
  return value === null || value === undefined ? '—' : `${(value * 100).toFixed(value < 0.1 && value > 0 ? 1 : 0)}%`;
}

export function fmtDuration(ms) {
  if (!Number.isFinite(ms)) return '—';
  const sign = ms < 0 ? '-' : '';
  let s = Math.round(Math.abs(ms) / 1000);
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  if (d) return `${sign}${d}d${h}h`;
  if (h) return `${sign}${h}h${m}m`;
  if (m) return `${sign}${m}m`;
  return `${sign}${s}s`;
}

export const REASON_LABELS = {
  ok: '可用',
  stale: '可用(待复查)',
  unknown: '未查询',
  exhausted: '额度用尽',
  cooling: '冷却中',
  disabled: '已停用',
  invalid: '凭证失效',
  verify: '需要验证',
  suspended: 'ToS 已封禁',
  model: '套餐无此模型',
  starter: 'Starter 不调度',
  'model-pool': '不在当前模型池',
};

// ------------------------------------------------------------------ 额度重置自动预热（启动窗口计时）

const WARMUP_WINDOW_MS = { fiveHour: 5 * 3600_000, weekly: 7 * 86400_000 };
const WARMUP_FLOATING_TOL_MS = 15 * 60_000;
const WARMUP_MIN_COOLDOWN_MS = 90 * 60_000;
const WARMUP_ERR_BACKOFF_MS = 30 * 60_000;
// Google 实测：真正未用过时返回精确 1；哪怕只消耗 51 token 也会返回 0.99998856 / 0.99999714（< 1）
const WARMUP_FULL_EPS = 1 - 1e-7;

export function isWarmupEnabled(account, cfg = DEFAULT_CONFIG) {
  if (account?.autoWarmup === true) return true;
  if (account?.autoWarmup === false) return false;
  return Boolean(cfg?.autoWarmup);
}

// 为目标额度组挑选开销最低且账号目录允许的真实模型（均属于该组配额桶，避免发到独立免配额模型而无法启动窗口计时）
export function pickWarmupModel(models, group = 'gemini', cfg = DEFAULT_CONFIG) {
  const enabled = Array.isArray(models?.enabled) ? models.enabled.map(m => String(m).toLowerCase()) : [];
  const disabled = new Set(Array.isArray(models?.disabled) ? models.disabled.map(m => String(m).toLowerCase()) : []);
  const ok = id => {
    const m = String(id || '').toLowerCase();
    if (!m) return false;
    if (disabled.size && [...disabled].some(d => m === d || m.startsWith(`${d}-`))) return false;
    return !enabled.length || enabled.includes(m);
  };
  if (group === 'partner') {
    const prefs = ['claude-sonnet-5-5-low', 'claude-opus-5-5-low', 'claude-sonnet-5-5-medium', 'claude-opus-5-5-medium'];
    for (const m of prefs) if (ok(m)) return m;
    const any = enabled.find(m => m.startsWith('claude-') || m.startsWith('gpt-'));
    return any || 'claude-sonnet-5-5-low';
  }
  if (group === 'argon') {
    if (ok('gemini-pro-orchestrator-argon')) return 'gemini-pro-orchestrator-argon';
    return enabled.find(m => m.includes('argon')) || 'gemini-pro-orchestrator-argon';
  }
  const prefs = [];
  const poolModel = String(cfg?.modelPoolModel || '').trim().toLowerCase();
  if (poolModel && poolModel.startsWith('gemini')) {
    const low = poolModel.replace(/-(xhigh|high|medium)$/, '-low');
    if (low !== poolModel) prefs.push(low);
    prefs.push(poolModel);
  }
  prefs.push(
    'gemini-4-neon-low',
    'gemini-4-carbon-low',
    'gemini-4-hydrogen-low',
    'gemini-4-neon-medium',
    'gemini-4-carbon-medium',
    'gemini-4-hydrogen-medium',
    'gemini-4-neon-high',
    'gemini-4-carbon-high',
    'gemini-4-hydrogen-high',
  );
  for (const m of prefs) if (ok(m)) return m;
  const anyG4 = enabled.find(m => m.startsWith('gemini-4-') && !m.includes('image'));
  if (anyG4) return anyG4;
  const anyGemini = enabled.find(m => m.startsWith('gemini-') && !m.includes('image'));
  return anyGemini || 'gemini-4-neon-low';
}

// 判定某个窗口是否处于「已重置且尚未开始计时」状态：
// 1) 快照中的 resetAt 已经过去（now >= resetAt）→ 窗口已重置；
// 2) remaining >= 99.99% 且无 resetAt，或 resetAt 紧贴 checkedAt + 窗口长度（±15 分钟浮动占位）→ 未开始计时。
export function isWindowUnused(winObj, winName, { checkedAtMs = 0, now = Date.now() } = {}) {
  if (!winObj || winObj.remaining === null || winObj.remaining === undefined) {
    return { unused: false, passedResetAtMs: null, floating: false };
  }
  const rstMs = winObj.resetAt ? Date.parse(winObj.resetAt) : NaN;
  if (Number.isFinite(rstMs) && rstMs <= now) {
    return { unused: true, passedResetAtMs: rstMs, floating: false };
  }
  if (winObj.remaining < WARMUP_FULL_EPS) {
    return { unused: false, passedResetAtMs: null, floating: false };
  }
  if (!Number.isFinite(rstMs)) {
    return { unused: true, passedResetAtMs: null, floating: true };
  }
  const span = WARMUP_WINDOW_MS[winName] || WARMUP_WINDOW_MS.fiveHour;
  const ref = checkedAtMs > 0 ? checkedAtMs : now;
  const floating = Math.abs((rstMs - ref) - span) <= WARMUP_FLOATING_TOL_MS;
  return { unused: floating, passedResetAtMs: null, floating };
}

// 每次拉到新额度快照时更新账号的预热跟踪字段（记录真实活跃窗口的 resetAt，以及首次观察到满额未计时的时刻）
export function updateWarmupTracking({ prevMeta = {}, prevQuota = null, quota = null, now = Date.now() } = {}) {
  const prev = prevMeta?.warmup || {};
  const trackedReset = { ...(prev.trackedReset || {}) };
  const unusedSince = { ...(prev.unusedSince || {}) };
  const checkedAtMs = quota?.checkedAt ? (Date.parse(quota.checkedAt) || now) : now;
  const prevCheckedAtMs = prevQuota?.checkedAt ? (Date.parse(prevQuota.checkedAt) || 0) : 0;
  let changed = false;

  for (const [group, wins] of Object.entries(quota?.groups || {})) {
    const targetWin = wins?.fiveHour ? 'fiveHour' : (wins?.weekly ? 'weekly' : '');
    if (!targetWin) continue;
    const w = wins[targetWin];
    const st = isWindowUnused(w, targetWin, { checkedAtMs, now });
    if (!st.unused) {
      // 窗口已在真实计时：记住它的具体重置时刻，并清空闲置起点
      if (w.resetAt && trackedReset[group] !== w.resetAt) {
        trackedReset[group] = w.resetAt;
        changed = true;
      }
      if (unusedSince[group]) {
        delete unusedSince[group];
        changed = true;
      }
    } else if (!unusedSince[group]) {
      // 首次观察到该窗口满额未计时：依次优先复用先前记录的已过期重置时刻、旧快照里的已过期 resetAt 或旧快照已满额的观察时刻
      const prevResetMs = trackedReset[group] ? Date.parse(trackedReset[group]) : NaN;
      const prevQWin = prevQuota?.groups?.[group]?.[targetWin];
      const prevQSt = prevQWin ? isWindowUnused(prevQWin, targetWin, { checkedAtMs: prevCheckedAtMs, now }) : null;
      const anchor = st.passedResetAtMs
        || (Number.isFinite(prevResetMs) && prevResetMs <= now ? prevResetMs : 0)
        || prevQSt?.passedResetAtMs
        || (prevQSt?.unused && prevCheckedAtMs > 0 && prevCheckedAtMs < now ? prevCheckedAtMs : 0)
        || checkedAtMs;
      unusedSince[group] = new Date(anchor).toISOString();
      changed = true;
    }
  }
  if (!changed && !prevMeta?.warmup) return prevMeta;
  return {
    ...prevMeta,
    warmup: {
      ...prev,
      trackedReset,
      unusedSince,
    },
  };
}

// 评估单个账号此刻是否满足「重置后超过 warmupIdleMin 分钟未真正使用」的自动预热条件
export function warmupCandidate({ account, meta = {}, quota = null, cfg = DEFAULT_CONFIG, now = Date.now(), liveSessionsCount = 0 } = {}) {
  const idleMs = Math.max(5, Number(cfg?.warmupIdleMin) || DEFAULT_CONFIG.warmupIdleMin) * 60_000;
  if (!isWarmupEnabled(account, cfg)) return { due: false, reason: 'disabled-config', idleMs };
  if (!account || account.disabled) return { due: false, reason: 'disabled-account', idleMs };
  if (meta?.suspended || meta?.invalid || meta?.verification) return { due: false, reason: 'unhealthy', idleMs };
  if (isStarterTier(meta) && !cfg?.scheduleStarter) return { due: false, reason: 'starter', idleMs };
  const status = accountStatus({ account, meta, quota, cfg, now });
  if (status.reason === 'cooling' || status.reason === 'exhausted') return { due: false, reason: status.reason, idleMs };
  if (liveSessionsCount > 0 && isBusy(meta, now)) return { due: false, reason: 'busy', idleMs };

  const wm = meta?.warmup || {};
  const lastAt = wm.lastAt ? Date.parse(wm.lastAt) : 0;
  const cooldownMs = Math.max(idleMs, WARMUP_MIN_COOLDOWN_MS);
  if (lastAt && now - lastAt < cooldownMs) return { due: false, reason: 'cooldown', idleMs, nextEligibleAt: lastAt + cooldownMs };
  const lastErrAt = wm.lastErrorAt ? Date.parse(wm.lastErrorAt) : 0;
  if (lastErrAt && now - lastErrAt < WARMUP_ERR_BACKOFF_MS) return { due: false, reason: 'error-backoff', idleMs, nextEligibleAt: lastErrAt + WARMUP_ERR_BACKOFF_MS };

  const checkedAtMs = quota?.checkedAt ? (Date.parse(quota.checkedAt) || 0) : 0;
  const lastServedMs = meta?.lastServedAt ? (Date.parse(meta.lastServedAt) || 0) : 0;
  const groups = Array.isArray(cfg?.groups) && cfg.groups.length ? cfg.groups : ['gemini'];

  for (const group of groups) {
    const wins = quota?.groups?.[group];
    if (!wins) continue;
    // 优先检查 5 小时窗口（发一次请求同时激活 5h 与每周窗口）；无 5h 时检查每周窗口
    const winName = wins.fiveHour ? 'fiveHour' : (wins.weekly ? 'weekly' : '');
    if (!winName) continue;
    const st = isWindowUnused(wins[winName], winName, { checkedAtMs, now });
    if (!st.unused) continue;

    const trackedMs = wm.trackedReset?.[group] ? Date.parse(wm.trackedReset[group]) : NaN;
    const sinceMs = wm.unusedSince?.[group] ? Date.parse(wm.unusedSince[group]) : NaN;
    let anchorMs = st.passedResetAtMs
      || (Number.isFinite(trackedMs) && trackedMs <= now ? trackedMs : NaN)
      || (Number.isFinite(sinceMs) ? sinceMs : NaN)
      || (checkedAtMs || now);
    // 如果在锚点之后实际服务过请求，说明并不是重置后一直未使用
    if (lastServedMs > anchorMs) {
      if (st.floating && checkedAtMs > lastServedMs) anchorMs = checkedAtMs;
      else continue;
    }
    const elapsedMs = now - anchorMs;
    if (elapsedMs >= idleMs) {
      return {
        due: true,
        group,
        win: winName,
        anchorMs,
        elapsedMs,
        idleMs,
        needsFreshCheck: !checkedAtMs || (now - checkedAtMs) > 120_000,
        reason: st.passedResetAtMs ? 'reset-passed' : 'unused-idle',
      };
    }
    return {
      due: false,
      group,
      win: winName,
      anchorMs,
      elapsedMs,
      idleMs,
      nextEligibleAt: anchorMs + idleMs,
      reason: 'waiting-idle',
    };
  }
  return { due: false, reason: 'active-window', idleMs };
}
