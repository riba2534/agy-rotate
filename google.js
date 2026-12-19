// 与 Google 交互的最小集合：刷新 access token、loadCodeAssist（项目与套餐）、额度汇总。只读，不发推理请求。
// 协议与身份对齐参考 AsterGate 的 Antigravity 适配器（internal/adapters/provider/antigravity）：
// 1. 统一呈现 agy CLI 身份（支持从 ccpa-proxy 实测学习本机 agy 真实 UA），避免同一账号一半 Hub、一半 CLI 的身份分裂；
// 2. Cloud Code 请求不带非官方头（X-Goog-Api-Client / Client-Metadata），loadCodeAssist 优先走 daily（与 agy 实测一致）；
// 3. 完整解析 Google ToS 封禁（403）、账号验证（VALIDATION_REQUIRED）、Retry-After / RetryInfo / 文本重置时间与过载故障。

import crypto from 'node:crypto';
import fs from 'node:fs';

// agy 内置的公开桌面 OAuth client（与 Antigravity IDE 相同）；agy 登录拿到的 refresh_token 只能用它刷新。
// client secret 不写进仓库：运行时从本机 agy 二进制里找出候选，用一个无效 refresh_token 试探——
// secret 对时 Google 回 invalid_grant，错时回 invalid_client——确认后缓存（见 Rotator.clientSecret）。
export const CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';

// 流式扫描 agy 二进制里的 GOCSPX- 候选（二进制有几百 MB，不整个读进内存）
export function secretCandidates(binPath) {
  const re = /GOCSPX-[A-Za-z0-9_-]{28}/g;
  const found = new Set();
  const fd = fs.openSync(binPath, 'r');
  try {
    const chunk = Buffer.alloc(8 * 1024 * 1024);
    let tail = '';
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n <= 0) break;
      pos += n;
      const text = tail + chunk.toString('latin1', 0, n);
      for (const m of text.matchAll(re)) found.add(m[0]);
      tail = text.slice(-64);
    }
  } finally {
    fs.closeSync(fd);
  }
  return [...found];
}

export async function probeClientSecret(candidates, { fetchImpl = fetch } = {}) {
  for (const secret of candidates) {
    try {
      await request(fetchImpl, TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: '1//agy-rotate-probe', client_id: CLIENT_ID, client_secret: secret }),
      }, { retries: 1 });
    } catch (error) {
      if (error.code === 'invalid_grant') return secret;
      if (error.code !== 'invalid_client' && error.code !== 'unauthorized_client') throw error;
    }
  }
  return null;
}

export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const CONTROL_HOST = 'https://cloudcode-pa.googleapis.com';
// 额度账本与控制面均优先走 daily（与实测 agy 1.5.x 行为及 AsterGate 2026-11-17 对齐一致）
export const INFERENCE_HOST = 'https://daily-cloudcode-pa.googleapis.com';
export const CLI_VERSION = process.env.AGY_ROTATE_CLI_VERSION || '1.5.16';
export const HUB_VERSION = process.env.AGY_ROTATE_HUB_VERSION || '2.32.1';

// 官方 IDE 为该 client 登记的回调地址：登录时没有进程监听它，浏览器会打不开，把地址栏整段 URL 粘回来即可（同 AsterGate）
export const REDIRECT_URI = 'http://127.0.0.1:51121/oauth-callback';
export const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
// 与 agy 登录拿到的 token 完全相同的 scope 组合（2026-11-22 从 agy 的 token 刷新响应里读到）
export const SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/aicode',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
];

const CLIENT_METADATA = { ideType: 'ANTIGRAVITY' };
const TIMEOUT_MS = 20_000;
const CLI_UA_RE = /^antigravity\/cli\/[0-9]{1,4}(?:\.[0-9]{1,6}){1,3}\s+\(aidev_client;[\x20-\x7e]{1,200}\)$/;
// 2026-11-26 影子封：额度接口仍显示 Pro、满额、37 个模型可用，只有真实生成请求报 403 TOS_VIOLATION（ErrorInfo reason）
// 裸词 TOS_VIOLATION 要和 403 / PERMISSION_DENIED 同时出现才算：工具输出、提示词里提到这个词不能把账号停掉
const TOS_TEXT_RE = /violation of Terms of Service/i;
const TOS_TOKEN_RE = /\bTOS_VIOLATION\b/;
const PERMISSION_DENIED_RE = /PERMISSION_DENIED|PermissionDenied|\b403\b/i;
const tosText = text => TOS_TEXT_RE.test(text) || (TOS_TOKEN_RE.test(text) && PERMISSION_DENIED_RE.test(text));
// agy 自己日志里的 ToS 封禁行（E/W 级别）：守护进程扫到就直接上报，覆盖认不出 ToS 的旧版中间层
export const isTosLogLine = line => /^[EW]\d{4}/.test(line) && tosText(line);
const QUOTA_RESET_AFTER_RE = /\bquota will reset after\s+((?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?)/i;
const GO_DURATION_PART_RE = /(\d+(?:\.\d+)?)(h|m|s)/gi;

export const MAX_HINTED_COOLDOWN_MS = 24 * 3600_000;

export function isValidCliUserAgent(ua) {
  return CLI_UA_RE.test(String(ua || '').trim());
}

export class GoogleError extends Error {
  constructor(message, { status = 0, code = '', retryable = false, headers = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.headers = headers;
  }
}

export function userAgent(learned = '') {
  if (process.env.AGY_ROTATE_USER_AGENT) return process.env.AGY_ROTATE_USER_AGENT;
  if (isValidCliUserAgent(learned)) return learned.trim();
  const os = { linux: 'linux', darwin: 'darwin', win32: 'windows' }[process.platform] || process.platform;
  const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch] || process.arch;
  return `antigravity/cli/${CLI_VERSION} (aidev_client; os_type=${os}; arch=${arch}; auth_method=consumer; host_path=unknown/unknown)`;
}

const TRANSIENT_HTTP = new Set([502, 503, 504]);

async function requestOnce(fetchImpl, url, init) {
  let res;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new GoogleError(`网络错误：${error.cause?.code || error.message}`, { retryable: true });
  }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  if (!res.ok) {
    const code = body?.error?.status || body?.error || '';
    const detail = body?.error?.message || body?.error_description || text.slice(0, 200);
    const error = new GoogleError(`HTTP ${res.status} ${typeof code === 'string' ? code : ''} ${detail}`.trim(), {
      status: res.status,
      code: typeof code === 'string' ? code : '',
      retryable: TRANSIENT_HTTP.has(res.status),
      headers: res.headers || null,
    });
    error.body = body;
    error.rawBody = text;
    throw error;
  }
  return body;
}

// 只对网络异常（ECONNRESET / 超时）和 502/503/504 做短退避重试；4xx（含 401/403/429/invalid_grant）绝不重试
async function request(fetchImpl, url, init, { retries = 2, retryDelayMs } = {}) {
  const baseDelay = retryDelayMs ?? (fetchImpl === fetch ? 800 : 5);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await requestOnce(fetchImpl, url, init);
    } catch (error) {
      if (!error.retryable || attempt >= retries) throw error;
      const delay = Math.round(baseDelay * (attempt + 1) * (0.85 + Math.random() * 0.3));
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export async function refreshAccessToken(refreshToken, { fetchImpl = fetch, now = Date.now(), clientSecret } = {}) {
  if (!refreshToken) throw new GoogleError('没有 refresh_token', { code: 'invalid_grant' });
  const body = await request(fetchImpl, TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT_ID, client_secret: clientSecret }),
  });
  if (!body?.access_token) throw new GoogleError('刷新响应缺少 access_token');
  const expiresIn = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3599;
  return {
    accessToken: body.access_token,
    expiresAt: new Date(now + expiresIn * 1000).toISOString(),
    expiresIn,
    // Google 一般不轮换 refresh_token；万一轮换了要存下来
    refreshToken: body.refresh_token || null,
  };
}

// 与官方 agy CLI 抓包对齐：只发 Authorization / Content-Type / User-Agent，不附加 X-Goog-Api-Client / Client-Metadata
function cloudHeaders(accessToken, learnedUa = '') {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': userAgent(learnedUa),
  };
}

export async function loadCodeAssist(accessToken, { fetchImpl = fetch, userAgent: learnedUa = '' } = {}) {
  let body;
  try {
    body = await request(fetchImpl, `${INFERENCE_HOST}/v1internal:loadCodeAssist`, {
      method: 'POST',
      headers: cloudHeaders(accessToken, learnedUa),
      body: JSON.stringify({ metadata: CLIENT_METADATA }),
    });
  } catch (error) {
    // 仅当 daily 明确未实现该路由时才回退 prod；401/403/429/网络错误直接抛出
    if (error.status !== 404 && error.status !== 501) throw error;
    body = await request(fetchImpl, `${CONTROL_HOST}/v1internal:loadCodeAssist`, {
      method: 'POST',
      headers: cloudHeaders(accessToken, learnedUa),
      body: JSON.stringify({ metadata: CLIENT_METADATA }),
    });
  }
  let project = body?.cloudaicompanionProject;
  if (project && typeof project === 'object') project = project.id || project.projectId || '';
  return {
    project: project || '',
    tierId: body?.currentTier?.id || '',
    tierName: body?.currentTier?.name || '',
    paidTier: body?.paidTier?.name || body?.paidTier?.id || '',
    // 需要账号验证时 ineligibleTiers 里带验证链接（reasonCode VALIDATION_REQUIRED）
    validationUrl: (body?.ineligibleTiers || []).find(t => t.reasonCode === 'VALIDATION_REQUIRED' && t.validationUrl)?.validationUrl || '',
  };
}

// ------------------------------------------------------------------ 故障识别与重置时间解析（对标 AsterGate）

// 本机出网链路（本地 HTTP / SOCKS 代理、SSH 隧道）故障：请求还没到 Google，与账号无关，不该计入账号的网络失败
// （2026-11-26：远端偶发建连超时，代理直接断开，agy-rotate 记成账号网络故障，24 小时冷却了 128 次健康账号）
export const EGRESS_ERROR_RE = /X-Agy-Egress-Error|egress connect|proxy CONNECT (?:failed|timeout)|proxy closed connection during CONNECT|SOCKS5 (?:proxy closed connection|CONNECT failed|handshake)|connect ECONNREFUSED 127\.0\.0\.1/i;
export const isEgressError = text => EGRESS_ERROR_RE.test(String(text || ''));

export function parseGoDurationMs(text) {
  const s = String(text || '').trim();
  if (!s) return 0;
  let total = 0;
  let matched = false;
  for (const m of s.matchAll(GO_DURATION_PART_RE)) {
    matched = true;
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (!Number.isFinite(n) || n < 0) continue;
    if (unit === 'h') total += n * 3600_000;
    else if (unit === 'm') total += n * 60_000;
    else if (unit === 's') total += n * 1000;
  }
  return matched && total > 0 ? Math.round(total) : 0;
}

function headerGet(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return Array.isArray(v) ? String(v[0] || '') : String(v || '');
  }
  return '';
}

export function parseRetryHintMs({ headers = null, body = null, rawText = '', now = Date.now(), maxMs = MAX_HINTED_COOLDOWN_MS } = {}) {
  let best = 0;
  const take = ms => {
    if (Number.isFinite(ms) && ms > 0) best = Math.max(best, Math.min(Math.round(ms), maxMs));
  };
  // 1. Retry-After 头（秒数或 HTTP 日期）
  const ra = headerGet(headers, 'retry-after').trim();
  if (ra) {
    if (/^\d+$/.test(ra)) {
      take(Number(ra) * 1000);
    } else {
      const t = Date.parse(ra);
      if (Number.isFinite(t) && t > now) take(t - now);
    }
  }
  // 2. Google RPC RetryInfo.retryDelay（如 "120s" / "1h20m30s"）
  const details = body?.error?.details;
  if (Array.isArray(details)) {
    for (const d of details) {
      if (String(d?.['@type'] || '').endsWith('google.rpc.RetryInfo') && d.retryDelay) {
        take(parseGoDurationMs(d.retryDelay));
      }
      if (d?.metadata?.quotaResetDelay) take(parseGoDurationMs(d.metadata.quotaResetDelay));
      if (d?.metadata?.quotaResetTimeStamp) {
        const t = Date.parse(d.metadata.quotaResetTimeStamp);
        if (Number.isFinite(t) && t > now) take(t - now);
      }
    }
  }
  // 3. 文本中的 "quota will reset after 3h19m30s"（AsterGate writtenQuotaReset）
  const text = `${body?.error?.message || ''} ${rawText || ''}`;
  const m = QUOTA_RESET_AFTER_RE.exec(text);
  if (m?.[1]) take(parseGoDurationMs(m[1]));
  // 4. agy 的「⚠ Individual quota reached. … Resets in 3h33m45s.」（2026-11-22 起实测文案）
  const r = /\bResets in\s+((?:\d+(?:\.\d+)?[hms])+)/i.exec(text);
  if (r?.[1]) take(parseGoDurationMs(r[1]));
  return best;
}

// Cloud Code 403 PERMISSION_DENIED「Google ToS 封禁」：对标 AsterGate googleToS / accountsuspension
export function isTosSuspended(errorOrStatus, bodyOrText = '') {
  const status = typeof errorOrStatus === 'object' ? Number(errorOrStatus?.status || 0) : Number(errorOrStatus || 0);
  if (status && status !== 403) return null;
  const body = typeof errorOrStatus === 'object' ? (errorOrStatus?.body || null) : (typeof bodyOrText === 'object' ? bodyOrText : null);
  const raw = typeof errorOrStatus === 'object'
    ? `${errorOrStatus?.body?.error?.message || ''} ${errorOrStatus?.rawBody || ''} ${errorOrStatus?.message || ''}`
    : (typeof bodyOrText === 'string' ? bodyOrText : `${body?.error?.message || ''}`);
  const reasonHit = Array.isArray(body?.error?.details)
    && body.error.details.some(d => String(d?.reason || '').toUpperCase() === 'TOS_VIOLATION');
  // 已知是 403 时裸词即可；状态未知（中间层纯文本上报）时要求文案自带 403 / PERMISSION_DENIED
  if (!reasonHit && !(status === 403 ? TOS_TEXT_RE.test(raw) || TOS_TOKEN_RE.test(raw) : tosText(raw))) return null;
  const msg = body?.error?.message || raw.trim().slice(0, 260);
  return { message: reasonHit && !/TOS_VIOLATION/i.test(msg) ? `TOS_VIOLATION: ${msg}` : msg };
}

// Cloud Code 403 PERMISSION_DENIED「需要账号主人验证」：验证前所有模型都会被拒。
// 判定同 AsterGate（resourceerror.IsAccountVerificationRequired）：ErrorInfo reason VALIDATION_REQUIRED
// 或带 validation_url 即成立，其他 reason 排除；没有 reason 时看主消息里的 "verify your account to continue"
export function verificationRequired(error) {
  if (error?.status !== 403) return null;
  const e = error.body?.error || {};
  let evidence = false;
  let url = '';
  for (const d of e.details || []) {
    if (!String(d['@type'] || '').endsWith('google.rpc.ErrorInfo')) continue;
    const reason = String(d.reason || '').toLowerCase().replace(/[^a-z]/g, '');
    url = url || d.metadata?.validation_url || d.metadata?.validationUrl || '';
    if (reason === 'validationrequired') evidence = true;
    else if (reason) return null;
    else if (url) evidence = true;
  }
  const message = String(e.message || error.message || '').toLowerCase().replace(/\s+/g, ' ');
  return evidence || message.includes('verify your account to continue') ? { url, message: e.message || error.message } : null;
}

// 统一分类上游响应/错误（供 ccpa-proxy、acp-proxy 与 google.js 巡检共用），返回 null 表示不影响账号健康
export function classifyUpstreamError({ status: httpStatus = 0, headers = null, body = null, rawText = '', message = '', now = Date.now() } = {}) {
  let parsed = body;
  if (!parsed && typeof rawText === 'string' && rawText.trim().startsWith('{')) {
    try { parsed = JSON.parse(rawText); } catch { /* 非 JSON */ }
  }
  const detail = String(parsed?.error?.message || message || rawText || '').replace(/\s+/g, ' ').trim().slice(0, 260);
  const fullText = `${detail} ${rawText || ''}`;
  // 中间层纯文本上报没有 HTTP 状态码，但 agy 的文案里带着（「⚠ PERMISSION_DENIED (code 403): …」）：
  // 按它分类，否则认不出的 403 会落到末尾被当成网络错误
  const status = Number(httpStatus) || Number(fullText.match(/\(code (\d{3})\)/)?.[1] || 0);

  // L1：Google ToS 封禁（403，或 acp-proxy 纯文本上报且未带 HTTP 状态码）
  const tos = isTosSuspended(status || (parsed?.error?.code === 403 || parsed?.error?.status === 'PERMISSION_DENIED' ? 403 : 0), parsed || fullText);
  if ((!status || status === 403) && tos) {
    return { kind: 'tos_suspended', scope: 'account', status: 403, retryHintMs: 0, detail: tos.message };
  }
  // L2：凭证吊销 / invalid_grant
  if (/invalid_grant|Authentication expired/i.test(fullText)) {
    return { kind: 'invalid_grant', scope: 'account', status: status || 400, retryHintMs: 0, detail };
  }
  // L3：账号验证挑战（403 VALIDATION_REQUIRED）
  const ver = verificationRequired({ status: status || (/\bverify your account/i.test(fullText) ? 403 : 0), body: parsed, message: detail });
  if (ver) {
    return { kind: 'verification_required', scope: 'account', status: 403, retryHintMs: 0, url: ver.url || '', detail: ver.message };
  }
  // L4：429 / 额度用尽 / 限流
  if (status === 429 || /RESOURCE_EXHAUSTED|Individual quota reached|quota (?:has been )?(?:reached|exceeded|exhausted)|exceeded your (?:current )?quota/i.test(fullText)) {
    const retryHintMs = parseRetryHintMs({ headers, body: parsed, rawText: fullText, now });
    const isQuotaExhausted = Array.isArray(parsed?.error?.details)
      && parsed.error.details.some(d => String(d?.reason || '').toUpperCase() === 'QUOTA_EXHAUSTED')
      || /Individual quota reached|quota will reset after|weekly|daily/i.test(fullText);
    return {
      kind: isQuotaExhausted ? 'quota_exhausted' : 'rate_limited',
      scope: 'group',
      status: 429,
      retryHintMs,
      detail: detail || 'HTTP 429 RESOURCE_EXHAUSTED',
    };
  }
  // L5a：地区限制（400 User location is not supported）
  if (status === 400 && /location is not supported/i.test(fullText)) {
    const retryHintMs = parseRetryHintMs({ headers, body: parsed, rawText: fullText, now });
    return { kind: 'region', scope: 'group', status: 400, retryHintMs, detail: detail || 'User location is not supported' };
  }
  // L5b：服务端过载 / 503 / 529 / 504
  if (status === 529 || status === 503 || (status >= 500 && /overloaded|UNAVAILABLE/i.test(fullText))) {
    const retryHintMs = parseRetryHintMs({ headers, body: parsed, rawText: fullText, now, maxMs: 60_000 });
    return { kind: 'overloaded', scope: 'group', status: status || 503, retryHintMs, detail: detail || `HTTP ${status || 503} overloaded` };
  }
  if (status === 504 || /DEADLINE_EXCEEDED|stream idle timeout|timed out/i.test(fullText)) {
    return { kind: 'timeout', scope: 'group', status: status || 504, retryHintMs: 0, detail: detail || 'upstream timeout' };
  }
  // L5c：网络/代理连接故障（无有效 HTTP 响应或 502）
  if (status === 0 || status === 502 || /network issue|Bad Gateway|ECONN|ETIMEDOUT|EPIPE|socket hang up|TLS handshake|proxy CONNECT|SOCKS5/i.test(fullText)) {
    if (!detail && status === 0) return null;
    return { kind: 'network', scope: 'account', status, retryHintMs: 0, detail: detail || 'network error' };
  }
  return null;
}

export async function quotaSummary(accessToken, project, { fetchImpl = fetch, userAgent: learnedUa = '' } = {}) {
  return request(fetchImpl, `${INFERENCE_HOST}/v1internal:retrieveUserQuotaSummary`, {
    method: 'POST',
    headers: cloudHeaders(accessToken, learnedUa),
    body: JSON.stringify({ project }),
  });
}

export async function availableModels(accessToken, project, { fetchImpl = fetch, userAgent: learnedUa = '' } = {}) {
  return request(fetchImpl, `${INFERENCE_HOST}/v1internal:fetchAvailableModels`, {
    method: 'POST',
    headers: cloudHeaders(accessToken, learnedUa),
    body: JSON.stringify({ project }),
  });
}

// 极轻预热推理请求：用于账号额度重置后长时间未使用时主动触发 5h/每周窗口开始计时。
// 协议与真实 agy CLI 对齐（POST daily/v1internal:streamGenerateContent?alt=sse，最小输入 + maxOutputTokens=16）。
export async function warmupGenerate(accessToken, project, model, { fetchImpl = fetch, userAgent: learnedUa = '', timeoutMs = 30_000 } = {}) {
  const sessionId = String(-Math.floor(Math.random() * 1e15) - 1);
  const payload = {
    project,
    requestId: `agent-${crypto.randomUUID()}`,
    request: {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { maxOutputTokens: 16 },
      sessionId,
    },
    model,
    userAgent: 'antigravity',
    requestType: 'agent',
  };
  let res;
  try {
    res = await fetchImpl(`${INFERENCE_HOST}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: cloudHeaders(accessToken, learnedUa),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new GoogleError(`网络错误：${error.cause?.code || error.message}`, { retryable: true });
  }
  const raw = await res.text();
  if (!res.ok) {
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { /* 非 JSON */ }
    const code = body?.error?.status || body?.error || '';
    const detail = body?.error?.message || body?.error_description || raw.slice(0, 200);
    const error = new GoogleError(`HTTP ${res.status} ${typeof code === 'string' ? code : ''} ${detail}`.trim(), {
      status: res.status,
      code: typeof code === 'string' ? code : '',
      retryable: TRANSIENT_HTTP.has(res.status),
      headers: res.headers || null,
    });
    error.body = body;
    error.rawBody = raw;
    throw error;
  }
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let modelVersion = '';
  let text = '';
  const frames = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try { frames.push(JSON.parse(data)); } catch { /* 忽略非 JSON 心跳行 */ }
  }
  if (!frames.length && raw.trim().startsWith('{')) {
    try { frames.push(JSON.parse(raw.trim())); } catch { /* ignore */ }
  }
  for (const frame of frames) {
    if (frame?.error) {
      const st = Number(frame.error.code) || 500;
      const err = new GoogleError(`HTTP ${st} ${frame.error.status || ''} ${frame.error.message || ''}`.trim(), {
        status: st,
        code: String(frame.error.status || ''),
        retryable: TRANSIENT_HTTP.has(st),
      });
      err.body = frame;
      err.rawBody = JSON.stringify(frame);
      throw err;
    }
    const r = frame?.response || frame;
    if (r?.modelVersion) modelVersion = r.modelVersion;
    const u = r?.usageMetadata;
    if (u) {
      inputTokens = Math.max(inputTokens, Number(u.promptTokenCount) || 0);
      outputTokens = Math.max(outputTokens, Number(u.candidatesTokenCount) || 0);
      totalTokens = Math.max(totalTokens, Number(u.totalTokenCount) || (inputTokens + outputTokens));
    }
    for (const c of r?.candidates || []) {
      for (const p of c?.content?.parts || []) {
        if (typeof p?.text === 'string' && !p.thought) text += p.text;
      }
    }
  }
  return {
    model,
    modelVersion: modelVersion || model,
    inputTokens,
    outputTokens,
    totalTokens,
    text: text.trim().slice(0, 80),
  };
}

// ------------------------------------------------------------------ OAuth 登录（PKCE + 粘贴回调地址）

export function buildAuthorizationUrl({ state, codeChallenge, redirectUri = REDIRECT_URI, loginHint = '' }) {
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES.join(' '),
    ...(loginHint ? { login_hint: loginHint } : {}),
  }).toString();
  return url.toString();
}

export async function exchangeCode({ code, codeVerifier, redirectUri = REDIRECT_URI }, { fetchImpl = fetch, now = Date.now(), clientSecret } = {}) {
  const body = await request(fetchImpl, TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri, client_id: CLIENT_ID, client_secret: clientSecret }),
  });
  if (!body?.access_token) throw new GoogleError('授权码换取响应缺少 access_token');
  if (!body.refresh_token) throw new GoogleError('Google 没有返回 refresh_token（需要 prompt=consent 重新授权）');
  const expiresIn = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3599;
  return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresIn, expiresAt: new Date(now + expiresIn * 1000).toISOString(), idToken: body.id_token || '' };
}

// id_token 直接来自 Google 的 TLS 响应，只取邮箱，不做签名校验
export function emailFromIdToken(idToken) {
  try {
    const payload = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
    return payload.email ? String(payload.email).toLowerCase() : '';
  } catch {
    return '';
  }
}

export async function userInfoEmail(accessToken, { fetchImpl = fetch } = {}) {
  const body = await request(fetchImpl, 'https://www.googleapis.com/oauth2/v1/userinfo?alt=json', { headers: { Authorization: `Bearer ${accessToken}` } });
  return body?.email ? String(body.email).toLowerCase() : '';
}
