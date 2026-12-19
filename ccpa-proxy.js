// 本地 Cloud Code API 认证保鲜与出网代理（仅监听 127.0.0.1）：
// 1. 每次上游请求前主动注入当前账号未临期（剩余 > 5m）的 access_token；
// 2. 若上游仍返回 401，暂存响应并强制刷新 token 后透明重放一次（零感知恢复）；
// 3. 复用 proxy-transport.js 的零依赖代理栈（http/https/socks5/socks5h/direct）与按账号隔离的连接池，
//    支持换号时动态切换到目标账号或负载均衡池配置的代理；
// 4. 实时采集 agy CLI User-Agent 与非 2xx 上游响应（403 ToS/验证、429 限流/重置时间、503/529/504 过载），
//    边透传边回调给上层做自动冷却与故障隔离，绝不缓存或阻塞 200 SSE 流。

import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { INFERENCE_HOST, isEgressError } from './google.js';
import { AgentRegistry, buildChildProxyEnv, decompressBuffer, resolveEnvProxyUrl, shouldBypassProxy } from './proxy-transport.js';

const INFERENCE_PATH_RE = /:(?:stream)?generateContent\b/i;
const EGRESS_RETRIES = 2;

export { shouldBypassProxy, resolveEnvProxyUrl as resolveProxyUrl };

const DEFAULT_MAX_BODY = 64 * 1024 * 1024;
const ERROR_CAPTURE_LIMIT = 16 * 1024;
const ERROR_CAPTURE_COMPRESSED_LIMIT = ERROR_CAPTURE_LIMIT * 4;
const OBSERVED_ERROR_STATUSES = new Set([400, 403, 429, 500, 502, 503, 504, 529]);

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export function ensureLoopbackNoProxy(env = process.env) {
  return buildChildProxyEnv(env, '', { ensureLoopback: true });
}

export function hasCloudCodeEndpointArg(args = []) {
  return args.some(a => a === '--cloud_code_endpoint' || a === '--cloud-code-endpoint' || String(a).startsWith('--cloud_code_endpoint=') || String(a).startsWith('--cloud-code-endpoint='));
}

function filterHeaders(rawHeaders, extraStrip = []) {
  const strip = new Set(HOP_BY_HOP);
  for (const h of extraStrip) strip.add(h.toLowerCase());
  const conn = rawHeaders.connection;
  if (typeof conn === 'string') {
    for (const token of conn.split(',')) {
      const k = token.trim().toLowerCase();
      if (k) strip.add(k);
    }
  }
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    if (strip.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', chunk => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        failed = true;
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks)); });
    req.on('error', err => { if (!failed) { failed = true; reject(err); } });
  });
}

function getHeaderValue(headers, name) {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '');
  }
  return '';
}

// 中途换号时同步对齐请求体里的顶层 project / cloudaicompanionProject 字段，避免用新账号 token 带着旧账号 project 触发 403。
// 仅在目标 project 非空且与原请求体里的非空值不一致时重序列化；非 JSON 或无需改动时零拷贝原样返回。
export function rewriteProjectBody(body, headers, targetProject, { maxOutputLength = DEFAULT_MAX_BODY } = {}) {
  const project = String(targetProject || '').trim();
  if (!body?.length) return { body, headers, rewritten: false, hasProject: false };
  const ct = getHeaderValue(headers, 'content-type').toLowerCase();
  if (ct && !ct.includes('json')) return { body, headers, rewritten: false, hasProject: false };
  const ce = getHeaderValue(headers, 'content-encoding').toLowerCase().trim();
  let raw = body;
  if (ce && ce !== 'identity') {
    if (!['gzip', 'x-gzip', 'deflate', 'br'].includes(ce)) return { body, headers, rewritten: false, hasProject: false };
    try {
      raw = decompressBuffer(body, ce, { maxOutputLength });
    } catch (err) {
      if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
        return {
          body,
          headers,
          rewritten: false,
          hasProject: false,
          error: Object.assign(new Error('request body too large after decompression'), { status: 413 }),
        };
      }
      return {
        body,
        headers,
        rewritten: false,
        hasProject: false,
        error: Object.assign(new Error(`invalid ${ce} request body`), { status: 400 }),
      };
    }
  }
  let parsed;
  try { parsed = JSON.parse(raw.toString('utf8')); } catch { return { body, headers, rewritten: false, hasProject: false }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { body, headers, rewritten: false, hasProject: false };
  const hasTopProject = typeof parsed.project === 'string' && Boolean(parsed.project);
  const hasCcProject = typeof parsed.cloudaicompanionProject === 'string' && Boolean(parsed.cloudaicompanionProject);
  const hasProject = hasTopProject || hasCcProject;
  if (!project || !hasProject) return { body, headers, rewritten: false, hasProject };
  let changed = false;
  if (hasTopProject && parsed.project !== project) {
    parsed.project = project;
    changed = true;
  }
  if (hasCcProject && parsed.cloudaicompanionProject !== project) {
    parsed.cloudaicompanionProject = project;
    changed = true;
  }
  if (!changed) return { body, headers, rewritten: false, hasProject };
  const nextBody = Buffer.from(JSON.stringify(parsed), 'utf8');
  const nextHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase();
    if (lower === 'content-length') continue;
    if (ce && ce !== 'identity' && lower === 'content-encoding') continue;
    nextHeaders[k] = v;
  }
  return { body: nextBody, headers: nextHeaders, rewritten: true, hasProject };
}

// 仅从非 2xx 错误响应中顺路采集前 16KB 解压后文本用于故障分类，不影响原字节流透传
function attachErrorObserver(upRes, onDone) {
  const enc = String(upRes.headers?.['content-encoding'] || '').toLowerCase().trim();
  const decoder = (enc === 'gzip' || enc === 'x-gzip') ? zlib.createGunzip({ chunkSize: 4096 })
    : enc === 'deflate' ? zlib.createInflate({ chunkSize: 4096 })
    : enc === 'br' ? zlib.createBrotliDecompress({ chunkSize: 4096 })
    : null;
  const rawChunks = [];
  let rawLen = 0;
  let done = false;
  const emit = text => {
    if (done) return;
    done = true;
    try { onDone(text); } catch { /* 忽略观测回调异常 */ }
  };
  if (!decoder) {
    upRes.on('data', chunk => {
      if (rawLen >= ERROR_CAPTURE_LIMIT) return;
      const slice = chunk.length + rawLen > ERROR_CAPTURE_LIMIT ? chunk.subarray(0, ERROR_CAPTURE_LIMIT - rawLen) : chunk;
      rawChunks.push(slice);
      rawLen += slice.length;
    });
    upRes.once('end', () => emit(Buffer.concat(rawChunks).toString('utf8')));
    return;
  }
  const decChunks = [];
  let decLen = 0;
  let rawFed = 0;
  let decoderClosed = false;
  let decoderEnded = false;
  let decoderErrored = false;
  let decoderInputEnded = false;
  let upResEnded = false;
  const finishDecoded = ({ fallbackRaw = false } = {}) => {
    const buf = decLen > 0
      ? Buffer.concat(decChunks)
      : (fallbackRaw ? Buffer.concat(rawChunks) : Buffer.alloc(0));
    emit(buf.toString('utf8'));
  };
  const destroyDecoder = () => {
    if (decoderClosed) return;
    decoderClosed = true;
    decoderInputEnded = true;
    decoder.destroy();
  };
  const endDecoderInput = () => {
    if (decoderClosed || decoderInputEnded) return;
    decoderInputEnded = true;
    decoder.end();
  };
  decoder.on('data', chunk => {
    if (decoderClosed) return;
    if (decLen >= ERROR_CAPTURE_LIMIT) {
      destroyDecoder();
      finishDecoded({ fallbackRaw: false });
      return;
    }
    const slice = chunk.length + decLen > ERROR_CAPTURE_LIMIT ? chunk.subarray(0, ERROR_CAPTURE_LIMIT - decLen) : chunk;
    decChunks.push(slice);
    decLen += slice.length;
    if (decLen >= ERROR_CAPTURE_LIMIT) {
      destroyDecoder();
      finishDecoded({ fallbackRaw: false });
    }
  });
  decoder.once('end', () => {
    if (decoderClosed) return;
    decoderEnded = true;
    // 可读侧结束后主动 destroy，避免 deflate/br 存在尾随字节时可写侧未关闭而拖延释放原生 zlib 句柄
    destroyDecoder();
    finishDecoded({ fallbackRaw: false });
  });
  decoder.on('error', () => {
    if (decoderClosed) return;
    decoderErrored = true;
    destroyDecoder();
    // 解压失败且尚未产出任何明文（如代理误标 Content-Encoding）时，等响应收完再用原始明文兜底
    if (decLen > 0 || upResEnded) finishDecoded({ fallbackRaw: decLen === 0 });
  });
  upRes.on('data', chunk => {
    if (rawLen < ERROR_CAPTURE_LIMIT) {
      const slice = chunk.length + rawLen > ERROR_CAPTURE_LIMIT ? chunk.subarray(0, ERROR_CAPTURE_LIMIT - rawLen) : chunk;
      rawChunks.push(slice);
      rawLen += slice.length;
    }
    if (!decoderClosed && !decoderInputEnded && rawFed < ERROR_CAPTURE_COMPRESSED_LIMIT) {
      const take = chunk.length + rawFed > ERROR_CAPTURE_COMPRESSED_LIMIT
        ? chunk.subarray(0, ERROR_CAPTURE_COMPRESSED_LIMIT - rawFed)
        : chunk;
      rawFed += take.length;
      decoder.write(take);
      if (rawFed >= ERROR_CAPTURE_COMPRESSED_LIMIT) endDecoderInput();
    }
  });
  upRes.once('end', () => {
    upResEnded = true;
    if (!decoderClosed && !decoderInputEnded) {
      endDecoderInput();
    } else if (decoderEnded) {
      finishDecoded({ fallbackRaw: false });
    } else if (decoderErrored) {
      finishDecoded({ fallbackRaw: decLen === 0 });
    }
  });
  upRes.once('error', () => destroyDecoder());
  upRes.once('close', () => {
    if (!upRes.complete) destroyDecoder();
  });
}

export async function startCloudCodeProxy({
  getToken,
  getAccountKey = null,
  // 可选：判断当前发送的目标账号是否属于“中途跨号”（与 agy 启动时的原账号不同）；跨号时严禁回退原账号凭证或漏改 project
  isHopped = null,
  getProxyUrl = null,
  // 可选（可异步）：返回当前目标账号的 Cloud Code project；跨号时对齐请求体里的 project / cloudaicompanionProject 字段
  getProject = null,
  onUserAgent = null,
  onUpstreamOutcome = null,
  // 每个推理请求发出前调用（可异步）：中间层借此在一轮进行中换号，之后的 getToken / getAccountKey / getProject 按新账号走
  beforeInference = null,
  // 推理请求被 429 拒绝时调用（可异步），参数同 onUpstreamOutcome 的失败结果：由调用方上报并换号，返回 true 表示已换到
  // 别的账号，代理用新账号的 token 透明重发同一个请求，agy 收不到这次报错（参考 AsterGate：超额由上游 429 + 故障转移吸收）
  onQuotaReject = null,
  upstream = INFERENCE_HOST,
  env = process.env,
  log = () => {},
  maxBodyBytes = DEFAULT_MAX_BODY,
} = {}) {
  const upstreamUrl = new URL(upstream);
  const registry = new AgentRegistry({ maxPools: 32 });
  const stats = { requests: 0, injected: 0, replayed401: 0, rewroteProject: 0, errors: 0 };

  function upstreamRequestOptions(reqPath, method, headers, bodyLen, accountKey) {
    const explicitProxy = typeof getProxyUrl === 'function' ? String(getProxyUrl(accountKey) || '') : '';
    const resolved = registry.resolve(upstreamUrl, { accountKey, explicitProxy, env });
    const outHeaders = { ...headers, host: upstreamUrl.host };
    if (bodyLen !== null) outHeaders['content-length'] = String(bodyLen);
    if (resolved.useHttpProxyForward && resolved.proxyUrl) {
      const fullUrl = new URL(reqPath, upstreamUrl).toString();
      if (resolved.proxyUrl.username || resolved.proxyUrl.password) {
        const creds = `${decodeURIComponent(resolved.proxyUrl.username)}:${decodeURIComponent(resolved.proxyUrl.password)}`;
        outHeaders['proxy-authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
      }
      return {
        accountKey,
        transport: resolved.proxyUrl.protocol === 'https:' ? https : http,
        opts: {
          hostname: resolved.proxyUrl.hostname,
          port: Number(resolved.proxyUrl.port) || (resolved.proxyUrl.protocol === 'https:' ? 443 : 80),
          path: fullUrl,
          method,
          headers: outHeaders,
          agent: resolved.agent,
          timeout: 0,
        },
      };
    }
    return {
      accountKey,
      transport: resolved.isHttps ? https : http,
      opts: {
        hostname: upstreamUrl.hostname,
        port: Number(upstreamUrl.port) || (resolved.isHttps ? 443 : 80),
        path: reqPath,
        method,
        headers: outHeaders,
        agent: resolved.agent,
        timeout: 0,
      },
    };
  }

  function sendJsonError(res, status, statusText, message) {
    if (res.headersSent || res.writableEnded) return;
    const payload = JSON.stringify({ error: { code: status, status: statusText, message } });
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) });
    res.end(payload);
  }

  const server = http.createServer(async (req, res) => {
    stats.requests += 1;
    if (typeof req.headers['user-agent'] === 'string' && typeof onUserAgent === 'function') {
      try { onUserAgent(req.headers['user-agent']); } catch { /* 忽略 */ }
    }
    let body;
    try {
      body = await readBody(req, maxBodyBytes);
    } catch (err) {
      stats.errors += 1;
      sendJsonError(res, err.status || 400, 'INVALID_ARGUMENT', err.message);
      return;
    }

    const basePath = upstreamUrl.pathname === '/' ? '' : upstreamUrl.pathname.replace(/\/$/, '');
    const reqPath = `${basePath}${req.url || '/'}`;
    const origAuth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const hasBearer = /^Bearer\s+/i.test(origAuth);
    const baseHeaders = filterHeaders(req.headers, ['host', 'content-length']);

    let activeUpReq = null;
    let clientGone = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientGone = true;
        activeUpReq?.destroy();
      }
    });

    const forward = async ({ attempt = 0, retriedSocket = false, tokenOverride = '', accountKeyOverride = '', egressRetries = 0 } = {}) => {
      if (clientGone || res.writableEnded) return;
      if (attempt === 0 && !tokenOverride && !retriedSocket && !egressRetries && typeof beforeInference === 'function' && INFERENCE_PATH_RE.test(reqPath)) {
        try { await beforeInference(); } catch (err) { log('ccpa-proxy beforeInference 失败', err.message); }
        if (clientGone || res.writableEnded) return;
      }
      // 每次发送尝试开始时快照目标账号与跨号状态，确保并发换号时 token、project、代理/连接池与结果归因保持同账号一致
      const accountKey = accountKeyOverride || (typeof getAccountKey === 'function' ? String(getAccountKey() || 'default') : 'default');
      const hopped = typeof isHopped === 'function' ? Boolean(isHopped(accountKey)) : false;
      let headers = { ...baseHeaders };
      let reqBody = body;

      // 跨号或显式启用 getProject 时先解析目标账号 project：
      // 1) 若 accountProject 内部遇 401 刷新了 token，紧随其后的 getToken 会直接读到新 token，避免继续发已失效旧 token；
      // 2) 若跨号场景下请求体携带旧账号 project 但目标 project 不可用，直接返回受控错误，避免发出“新 token + 旧 project”。
      const shouldResolveProject = hasBearer && body.length > 0 && typeof getProject === 'function' && (typeof isHopped !== 'function' || hopped);
      let targetProject = '';
      let projectErr = null;
      if (shouldResolveProject) {
        try {
          targetProject = String(await getProject(accountKey) || '').trim();
        } catch (err) {
          projectErr = err;
          log('ccpa-proxy 获取目标账号 project 失败', err.message);
        }
        if (clientGone || res.writableEnded) return;
      }

      let usedToken = '';
      if (hasBearer && typeof getToken === 'function') {
        if (tokenOverride) {
          usedToken = tokenOverride;
          headers.authorization = `Bearer ${tokenOverride}`;
        } else {
          try {
            const fresh = await getToken({ forceRefresh: false, accountKey });
            if (fresh) {
              usedToken = fresh;
              headers.authorization = `Bearer ${fresh}`;
              stats.injected += 1;
            }
          } catch (err) {
            log(hopped ? 'ccpa-proxy 获取跨号目标 token 失败' : 'ccpa-proxy 获取新 token 失败，回退透传原凭证', err.message);
          }
        }
      }
      if (clientGone || res.writableEnded) return;

      // 跨号场景下拿不到目标账号 token 时，绝不回退透传原账号 Authorization（否则会把原账号请求挂到新账号的代理/归因下）
      if (hasBearer && hopped && typeof getToken === 'function' && !usedToken) {
        stats.errors += 1;
        sendJsonError(res, 502, 'UNAVAILABLE', 'ccpa-proxy: hopped account token unavailable');
        return;
      }

      if (shouldResolveProject && usedToken) {
        const rw = rewriteProjectBody(body, headers, targetProject, { maxOutputLength: maxBodyBytes });
        if (rw.error) {
          stats.errors += 1;
          sendJsonError(res, rw.error.status || 400, 'INVALID_ARGUMENT', rw.error.message);
          return;
        }
        if (hopped && rw.hasProject && !targetProject) {
          stats.errors += 1;
          const detail = projectErr ? `: ${projectErr.message}` : '';
          sendJsonError(res, 502, 'UNAVAILABLE', `ccpa-proxy: hopped account project unavailable${detail}`);
          return;
        }
        if (rw.rewritten) {
          reqBody = rw.body;
          headers = rw.headers;
          stats.rewroteProject += 1;
        }
      }

      const { transport, opts } = upstreamRequestOptions(reqPath, req.method, headers, reqBody.length, accountKey);
      const upReq = transport.request(opts, async upRes => {
        if (clientGone || res.writableEnded) {
          upRes.resume();
          return;
        }
        const status = upRes.statusCode || 502;
        // 上游返回 401：先暂停响应，强制刷新 OAuth access_token 并透明重放一次
        if (status === 401 && hasBearer && typeof getToken === 'function' && attempt === 0) {
          upRes.pause();
          let forced = '';
          try {
            forced = await getToken({ forceRefresh: true, rejectedToken: usedToken, accountKey });
          } catch (err) {
            log('ccpa-proxy 401 强制刷新 token 失败，透传原始 401', err.message);
          }
          if (clientGone || res.writableEnded) {
            upRes.resume();
            return;
          }
          if (forced) {
            upRes.resume();
            stats.replayed401 += 1;
            log(`ccpa-proxy 拦截上游 401（${reqPath}），已刷新 token 并透明重放`);
            forward({ attempt: 1, retriedSocket: false, tokenOverride: forced, accountKeyOverride: accountKey }).catch(err => {
              stats.errors += 1;
              sendJsonError(res, 502, 'UNAVAILABLE', `ccpa-proxy replay failed: ${err.message}`);
            });
            return;
          }
          // 刷新失败（例如 refresh_token 真被吊销）：把原始 401 原样还给 agy 触发换号
          res.writeHead(status, filterHeaders(upRes.headers));
          res.flushHeaders?.();
          upRes.pipe(res);
          upRes.resume();
          return;
        }

        if (status === 429 && hasBearer && attempt === 0 && typeof onQuotaReject === 'function' && INFERENCE_PATH_RE.test(reqPath)) {
          const chunks = [];
          upRes.on('data', c => chunks.push(c));
          upRes.once('end', async () => {
            const raw = Buffer.concat(chunks);
            let rawText = '';
            try { rawText = decompressBuffer(raw, upRes.headers['content-encoding'], { maxOutputLength: maxBodyBytes }).toString('utf8'); } catch { rawText = raw.toString('utf8'); }
            let switched = false;
            try {
              switched = await onQuotaReject({ ok: false, status, headers: upRes.headers, rawText, path: reqPath, accountKey });
            } catch (err) {
              log('ccpa-proxy 额度拒绝换号失败', err.message);
            }
            if (clientGone || res.writableEnded) return;
            if (switched) {
              stats.replayed429 = (stats.replayed429 || 0) + 1;
              log(`ccpa-proxy 上游 429（${accountKey}），已换号并透明重发`);
              forward({ attempt: 1, retriedSocket: false }).catch(err => {
                stats.errors += 1;
                sendJsonError(res, 502, 'UNAVAILABLE', `ccpa-proxy replay failed: ${err.message}`);
              });
              return;
            }
            res.writeHead(status, filterHeaders(upRes.headers));
            res.end(raw);
          });
          return;
        }

        if (typeof onUpstreamOutcome === 'function') {
          // 只有推理请求成功才算账号恢复：agy 定时发的 fetchAvailableModels / loadCodeAssist 心跳在额度硬限流期间也返回 200
          if (status >= 200 && status < 300) {
            if (INFERENCE_PATH_RE.test(reqPath)) {
              try { onUpstreamOutcome({ ok: true, inference: true, status, path: reqPath, accountKey }); } catch { /* 忽略 */ }
            }
          } else if (OBSERVED_ERROR_STATUSES.has(status)) {
            attachErrorObserver(upRes, rawText => {
              if (status === 400 && /location is not supported/i.test(rawText)) {
                // Google 边缘节点按连接判定地区限制（AsterGate cloudcodetransport）：退休该账号连接池以便下次重拨新边缘
                registry.retireAccount(accountKey);
              }
              onUpstreamOutcome({ ok: false, status, headers: upRes.headers, rawText, path: reqPath, accountKey });
            });
          }
        }

        res.writeHead(status, filterHeaders(upRes.headers));
        res.flushHeaders?.();
        upRes.once('error', () => {
          if (!res.writableEnded) res.destroy();
        });
        upRes.once('close', () => {
          if (!upRes.complete && !res.writableEnded) res.destroy();
        });
        upRes.pipe(res);
      });

      activeUpReq = upReq;
      upReq.setTimeout(0);
      upReq.on('error', err => {
        if (clientGone || res.writableEnded) return;
        // 复用的 keep-alive 连接被远端提前关闭：用新连接无感重试一次
        if (!res.headersSent && upReq.reusedSocket && !retriedSocket) {
          forward({ attempt, retriedSocket: true, tokenOverride, accountKeyOverride: accountKey }).catch(e => {
            stats.errors += 1;
            sendJsonError(res, 502, 'UNAVAILABLE', `ccpa-proxy retry failed: ${e.message}`);
          });
          return;
        }
        // 出网链路建连失败（本地代理回 502 / 断开、SOCKS 握手失败）：请求还没发到 Google，换新连接安全重试，最多 2 次
        const egress = Boolean(err.egress) || isEgressError(err.message);
        if (egress && !res.headersSent && egressRetries < EGRESS_RETRIES) {
          registry.retireAccount(accountKey);
          const wait = 500 * (egressRetries + 1);
          log(`ccpa-proxy 出网链路建连失败（${err.message}），${wait}ms 后重试第 ${egressRetries + 1} 次`);
          setTimeout(() => {
            forward({ attempt, retriedSocket, tokenOverride, accountKeyOverride: accountKey, egressRetries: egressRetries + 1 }).catch(e => {
              stats.errors += 1;
              sendJsonError(res, 502, 'UNAVAILABLE', `ccpa-proxy retry failed: ${e.message}`);
            });
          }, wait).unref?.();
          return;
        }
        stats.errors += 1;
        registry.retireAccount(accountKey);
        if (typeof onUpstreamOutcome === 'function') {
          try { onUpstreamOutcome({ ok: false, status: 0, error: err.message, egress, path: reqPath, accountKey }); } catch { /* 忽略 */ }
        }
        log('ccpa-proxy 上游请求出错', reqPath, err.message);
        if (!res.headersSent) sendJsonError(res, 502, 'UNAVAILABLE', `ccpa-proxy upstream error: ${err.message}`);
        else res.destroy(err);
      });

      if (reqBody.length) upReq.end(reqBody);
      else upReq.end();
    };

    try {
      await forward();
    } catch (err) {
      stats.errors += 1;
      sendJsonError(res, 502, 'UNAVAILABLE', `ccpa-proxy error: ${err.message}`);
    }
  });

  // 禁止本地服务端超时砍断长思考 SSE 连接
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.keepAliveTimeout = 120_000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    port,
    stats,
    close() {
      try { registry.destroy(); } catch { /* 忽略 */ }
      try { server.close(); } catch { /* 忽略 */ }
    },
  };
}
