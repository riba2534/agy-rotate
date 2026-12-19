// 零依赖代理传输层与账号级连接池隔离：
// 1. 支持 http://、https://、socks5://、socks5h:// 与 direct（显式直连）；
// 2. 代理优先级（对标 AsterGate）：账号独立 proxyUrl > 负载均衡池 spreadProxyUrl > 进程环境变量 HTTPS_PROXY；
// 3. 每个账号持有独立 HTTP/HTTPS Agent（不跨账号复用 TCP/TLS 连接池），并支持凭据脱敏展示；
// 4. 同时供 ccpa-proxy（推理代理）与 google.js（刷新 token / 查额度）复用，保证同账号所有请求走同一出口。

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';

const CONNECT_TIMEOUT_MS = 30_000;
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

export function normalizeProxyUrl(raw, { strict = false } = {}) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.toLowerCase() === 'direct') return 'direct';
  if (/[\s\r\n\0]/.test(s)) {
    if (strict) throw new Error('代理地址不能包含空白或控制字符');
    return '';
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    if (strict) throw new Error(`无效的代理地址：${s}（支持 http://、https://、socks5://、socks5h:// 或 direct）`);
    return '';
  }
  if (!ALLOWED_PROTOCOLS.has(u.protocol) || !u.hostname) {
    if (strict) throw new Error(`不支持的代理协议或缺少主机名：${s}（支持 http://、https://、socks5://、socks5h:// 或 direct）`);
    return '';
  }
  return s;
}

// 脱敏展示代理地址：保留协议、主机与端口，隐藏用户名密码（绝不把代理密钥写入状态 API / 日志 / 事件）
export function maskProxyUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.toLowerCase() === 'direct') return 'direct';
  try {
    const u = new URL(s);
    const auth = u.username || u.password ? '***@' : '';
    return `${u.protocol}//${auth}${u.host}`;
  } catch {
    return '(invalid-proxy)';
  }
}

export function shouldBypassProxy(hostname, env = process.env) {
  const raw = env.NO_PROXY || env.no_proxy || '';
  if (!raw) return false;
  const host = String(hostname || '').toLowerCase();
  for (const part of raw.split(',')) {
    const rule = part.trim().toLowerCase().replace(/:\d+$/, '');
    if (!rule) continue;
    if (rule === '*') return true;
    if (rule.startsWith('.')) {
      if (host === rule.slice(1) || host.endsWith(rule)) return true;
    } else if (host === rule || host.endsWith(`.${rule}`)) {
      return true;
    }
  }
  return false;
}

export function resolveEnvProxyUrl(upstreamUrl, env = process.env) {
  if (shouldBypassProxy(upstreamUrl.hostname, env)) return null;
  const isHttps = upstreamUrl.protocol === 'https:';
  const raw = isHttps
    ? (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '')
    : (env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '');
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    if (!ALLOWED_PROTOCOLS.has(u.protocol) || !u.hostname) return null;
    return u;
  } catch {
    return null;
  }
}

// 解析账号的最终生效代理配置：{ value: '' | 'direct' | '<url>', source: 'account' | 'pool' | 'env' }
export function resolveEffectiveProxy({ account = null, cfg = null, env = process.env } = {}) {
  const accProxy = normalizeProxyUrl(account?.proxyUrl || '');
  if (accProxy) return { value: accProxy, source: 'account' };
  const poolProxy = normalizeProxyUrl(cfg?.spreadProxyUrl || '');
  if (poolProxy) {
    const list = Array.isArray(cfg?.spreadAccounts) ? cfg.spreadAccounts : [];
    const email = String(account?.email || '').toLowerCase();
    const inPool = list.length > 0
      ? Boolean(email && list.includes(email))
      : cfg?.assignMode === 'spread';
    if (inPool) return { value: poolProxy, source: 'pool' };
  }
  const envRaw = env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || env.HTTP_PROXY || env.http_proxy || '';
  return { value: '', envDisplay: maskProxyUrl(envRaw), source: 'env' };
}

// 会劫持 agy 认证/出口的「Gemini Developer API key + 自定义 base url」变量。
// 本机场景：Paseo 全局环境或 ~/.gemini/.env 里带了 CPA 的 GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL，
// agy 一旦读到就改用 gemini_api_key 认证并把生成流量打到 CPA（实测 502 unknown provider for model），
// 使账号池的 OAuth refresh_token 形同虚设。
const GEMINI_HIJACK_VARS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_BASE_URL',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_GENAI_BASE_URL',
];

// 默认把这些变量置为空串而不是 delete：变量仍「存在」，agy 内的 dotenv（默认不覆盖已存在变量）
// 就不会再用 ~/.gemini/.env 里的真值回填；空 key/空 base url 会让 agy 回退到 OAuth + 官方端点。
// 确需保留外部 Gemini 环境时，给启动器/守护进程设 AGY_ROTATE_KEEP_GEMINI_ENV=1。
export function neutralizeGeminiEnv(next) {
  if (next.AGY_ROTATE_KEEP_GEMINI_ENV === '1') return next;
  for (const k of GEMINI_HIJACK_VARS) next[k] = '';
  return next;
}

// 为 agy 子进程生成带账号代理的环境变量（同时保证回环地址不走代理，以便连接本地 ccpa-proxy）
export function buildChildProxyEnv(baseEnv = process.env, effectiveProxy = '', { ensureLoopback = true } = {}) {
  const next = { ...baseEnv };
  neutralizeGeminiEnv(next);
  const normalized = normalizeProxyUrl(effectiveProxy);
  if (normalized === 'direct') {
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete next[k];
  } else if (normalized) {
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) next[k] = normalized;
  }
  if (ensureLoopback) {
    const add = raw => {
      const items = String(raw || '').split(',').map(s => s.trim()).filter(Boolean);
      const lower = new Set(items.map(s => s.toLowerCase()));
      const prefix = [];
      if (!lower.has('127.0.0.1')) prefix.push('127.0.0.1');
      if (!lower.has('localhost')) prefix.push('localhost');
      return [...prefix, ...items].join(',');
    };
    next.NO_PROXY = add(next.NO_PROXY || next.no_proxy);
    next.no_proxy = add(next.no_proxy || next.NO_PROXY);
  }
  return next;
}

// ------------------------------------------------------------------ HTTP CONNECT 隧道

// 连上目标之前（到本地代理的 TCP、CONNECT 应答、SOCKS 握手）出的错都属于出网链路：打上标记和固定前缀，
// 上层（ccpa 重试、账号失败归因）据此识别，不靠逐条匹配 ECONNREFUSED / ECONNRESET 之类的文案
export function markEgress(err) {
  if (!err || err.egress) return err;
  err.egress = true;
  if (!/^egress connect/i.test(err.message || '')) err.message = `egress connect: ${err.message || err.code || 'error'}`;
  return err;
}

export class ConnectHttpsAgent extends https.Agent {
  constructor(proxyUrl, opts = {}) {
    super({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 16, ...opts });
    this.proxyUrl = proxyUrl instanceof URL ? proxyUrl : new URL(proxyUrl);
  }

  createConnection(options, cb) {
    const proxyHost = this.proxyUrl.hostname;
    const proxyPort = Number(this.proxyUrl.port) || (this.proxyUrl.protocol === 'https:' ? 443 : 80);
    const targetHost = options.host || options.hostname;
    const targetPort = Number(options.port) || 443;
    const servername = options.servername || targetHost;

    let done = false;
    const finish = (err, sock) => {
      if (done) return;
      done = true;
      cb(err ? markEgress(err) : null, sock);
    };

    const rawSock = this.proxyUrl.protocol === 'https:'
      ? tls.connect({ host: proxyHost, port: proxyPort, servername: proxyHost })
      : net.connect({ host: proxyHost, port: proxyPort });

    rawSock.setTimeout(CONNECT_TIMEOUT_MS, () => {
      rawSock.destroy(new Error(`proxy CONNECT timeout (${CONNECT_TIMEOUT_MS}ms)`));
    });

    const onEarlyError = err => {
      rawSock.destroy();
      finish(err);
    };
    const onEarlyClose = () => finish(new Error('proxy closed connection during CONNECT'));
    rawSock.once('error', onEarlyError);
    rawSock.once('close', onEarlyClose);

    const onConnected = () => {
      const lines = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        'Proxy-Connection: Keep-Alive',
      ];
      if (this.proxyUrl.username || this.proxyUrl.password) {
        const creds = `${decodeURIComponent(this.proxyUrl.username)}:${decodeURIComponent(this.proxyUrl.password)}`;
        lines.push(`Proxy-Authorization: Basic ${Buffer.from(creds).toString('base64')}`);
      }
      rawSock.write(`${lines.join('\r\n')}\r\n\r\n`);
    };

    if (this.proxyUrl.protocol === 'https:') rawSock.once('secureConnect', onConnected);
    else rawSock.once('connect', onConnected);

    let buf = Buffer.alloc(0);
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) {
        if (buf.length > 32 * 1024) {
          rawSock.removeListener('data', onData);
          rawSock.destroy(new Error('proxy CONNECT header too large'));
        }
        return;
      }
      rawSock.removeListener('data', onData);
      rawSock.removeListener('error', onEarlyError);
      rawSock.removeListener('close', onEarlyClose);
      rawSock.setTimeout(0);

      const head = buf.subarray(0, idx).toString('latin1');
      const statusLine = head.split('\r\n')[0] || '';
      const m = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      if (!m || m[1] !== '200') {
        rawSock.destroy();
        finish(new Error(`proxy CONNECT failed: ${statusLine.trim() || 'invalid response'}`));
        return;
      }
      const rest = buf.subarray(idx + 4);
      if (rest.length) rawSock.unshift(rest);

      const tlsSock = tls.connect({ socket: rawSock, servername });
      tlsSock.setTimeout(0);
      finish(null, tlsSock);
    };
    rawSock.on('data', onData);
  }
}

// ------------------------------------------------------------------ SOCKS5 / SOCKS5H 隧道（RFC 1928 + RFC 1929）

function dialSocks5(proxyUrl, targetHost, targetPort, cb) {
  const proxyHost = proxyUrl.hostname;
  const proxyPort = Number(proxyUrl.port) || 1080;
  const user = proxyUrl.username ? Buffer.from(decodeURIComponent(proxyUrl.username), 'utf8') : null;
  const pass = proxyUrl.password ? Buffer.from(decodeURIComponent(proxyUrl.password), 'utf8') : null;
  const hasAuth = Boolean(user || pass);

  let done = false;
  const sock = net.connect({ host: proxyHost, port: proxyPort });
  let buf = Buffer.alloc(0);
  let phase = 'greeting'; // greeting | auth | reply

  const finish = (err, readySock) => {
    if (done) return;
    done = true;
    sock.removeListener('data', onData);
    sock.removeListener('error', onError);
    sock.removeListener('close', onClose);
    sock.setTimeout(0);
    if (err) {
      sock.destroy();
      cb(markEgress(err));
      return;
    }
    if (buf.length) readySock.unshift(buf);
    cb(null, readySock);
  };

  const onError = err => finish(err);
  const onClose = () => finish(new Error('SOCKS5 proxy closed connection during handshake'));
  sock.once('error', onError);
  sock.once('close', onClose);
  sock.setTimeout(CONNECT_TIMEOUT_MS, () => finish(new Error(`SOCKS5 handshake timeout (${CONNECT_TIMEOUT_MS}ms)`)));

  const sendConnect = () => {
    phase = 'reply';
    const hostBuf = Buffer.from(String(targetHost), 'utf8');
    if (hostBuf.length > 255) { finish(new Error('SOCKS5 target hostname too long')); return; }
    const req = Buffer.alloc(4 + 1 + hostBuf.length + 2);
    req[0] = 0x05;
    req[1] = 0x01; // CONNECT
    req[2] = 0x00;
    req[3] = 0x03; // DOMAINNAME（远程解析 DNS，等价 socks5h）
    req[4] = hostBuf.length;
    hostBuf.copy(req, 5);
    req.writeUInt16BE(targetPort, 5 + hostBuf.length);
    sock.write(req);
  };

  sock.once('connect', () => {
    const methods = hasAuth ? [0x00, 0x02] : [0x00];
    sock.write(Buffer.from([0x05, methods.length, ...methods]));
  });

  const onData = chunk => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (phase === 'greeting') {
        if (buf.length < 2) return;
        const ver = buf[0];
        const method = buf[1];
        buf = buf.subarray(2);
        if (ver !== 0x05) { finish(new Error(`SOCKS5 invalid version: ${ver}`)); return; }
        if (method === 0x00) {
          sendConnect();
          continue;
        }
        if (method === 0x02 && hasAuth) {
          phase = 'auth';
          const u = user || Buffer.alloc(0);
          const p = pass || Buffer.alloc(0);
          if (u.length > 255 || p.length > 255) { finish(new Error('SOCKS5 credentials too long')); return; }
          sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
          continue;
        }
        finish(new Error(`SOCKS5 auth method rejected (0x${method.toString(16)})`));
        return;
      }
      if (phase === 'auth') {
        if (buf.length < 2) return;
        const status = buf[1];
        buf = buf.subarray(2);
        if (status !== 0x00) { finish(new Error(`SOCKS5 authentication failed (status ${status})`)); return; }
        sendConnect();
        continue;
      }
      if (phase === 'reply') {
        if (buf.length < 4) return;
        const ver = buf[0];
        const rep = buf[1];
        const atyp = buf[3];
        if (ver !== 0x05) { finish(new Error(`SOCKS5 invalid reply version: ${ver}`)); return; }
        let need = 4;
        if (atyp === 0x01) need += 4 + 2;
        else if (atyp === 0x04) need += 16 + 2;
        else if (atyp === 0x03) {
          if (buf.length < 5) return;
          need += 1 + buf[4] + 2;
        } else {
          finish(new Error(`SOCKS5 unknown address type: ${atyp}`));
          return;
        }
        if (buf.length < need) return;
        buf = buf.subarray(need);
        if (rep !== 0x00) { finish(new Error(`SOCKS5 CONNECT failed (reply 0x${rep.toString(16)})`)); return; }
        finish(null, sock);
        return;
      }
    }
  };
  sock.on('data', onData);
}

export class Socks5HttpsAgent extends https.Agent {
  constructor(proxyUrl, opts = {}) {
    super({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 16, ...opts });
    this.proxyUrl = proxyUrl instanceof URL ? proxyUrl : new URL(proxyUrl);
  }

  createConnection(options, cb) {
    const targetHost = options.host || options.hostname;
    const targetPort = Number(options.port) || 443;
    const servername = options.servername || targetHost;
    dialSocks5(this.proxyUrl, targetHost, targetPort, (err, rawSock) => {
      if (err) { cb(err); return; }
      const tlsSock = tls.connect({ socket: rawSock, servername });
      tlsSock.setTimeout(0);
      cb(null, tlsSock);
    });
  }
}

export class Socks5HttpAgent extends http.Agent {
  constructor(proxyUrl, opts = {}) {
    super({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 16, ...opts });
    this.proxyUrl = proxyUrl instanceof URL ? proxyUrl : new URL(proxyUrl);
  }

  createConnection(options, cb) {
    const targetHost = options.host || options.hostname;
    const targetPort = Number(options.port) || 80;
    dialSocks5(this.proxyUrl, targetHost, targetPort, cb);
  }
}

// ------------------------------------------------------------------ 账号隔离连接池注册表

export class AgentRegistry {
  constructor({ maxPools = 64 } = {}) {
    this.maxPools = maxPools;
    this.pools = new Map(); // cacheKey -> { agent, proxyUrl, lastUsed }
  }

  resolve(upstreamUrl, { accountKey = 'default', explicitProxy = '', env = process.env } = {}) {
    const u = upstreamUrl instanceof URL ? upstreamUrl : new URL(upstreamUrl);
    const isHttps = u.protocol === 'https:';
    const norm = normalizeProxyUrl(explicitProxy);
    let proxyUrl = null;
    if (norm === 'direct') {
      proxyUrl = null;
    } else if (norm) {
      proxyUrl = new URL(norm);
    } else {
      proxyUrl = resolveEnvProxyUrl(u, env);
    }
    const isSocks = Boolean(proxyUrl && (proxyUrl.protocol === 'socks5:' || proxyUrl.protocol === 'socks5h:'));
    const useHttpProxyForward = Boolean(!isHttps && proxyUrl && !isSocks);
    const cacheKey = `${accountKey}|${u.protocol}|${proxyUrl ? proxyUrl.href : 'direct'}`;
    let entry = this.pools.get(cacheKey);
    if (!entry) {
      let agent;
      if (isHttps) {
        if (!proxyUrl) agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 16 });
        else if (isSocks) agent = new Socks5HttpsAgent(proxyUrl);
        else agent = new ConnectHttpsAgent(proxyUrl);
      } else {
        if (isSocks) agent = new Socks5HttpAgent(proxyUrl);
        else agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 16 });
      }
      entry = { agent, proxyUrl, useHttpProxyForward, isHttps, lastUsed: Date.now() };
      this.pools.set(cacheKey, entry);
      if (this.pools.size > this.maxPools) {
        const oldestKey = [...this.pools.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0]?.[0];
        if (oldestKey && oldestKey !== cacheKey) {
          try { this.pools.get(oldestKey)?.agent?.destroy(); } catch { /* 忽略 */ }
          this.pools.delete(oldestKey);
        }
      }
    } else {
      entry.lastUsed = Date.now();
    }
    return entry;
  }

  retireAccount(accountKey) {
    const prefix = `${accountKey}|`;
    for (const [k, entry] of [...this.pools]) {
      if (!k.startsWith(prefix)) continue;
      try { entry.agent.destroy(); } catch { /* 忽略 */ }
      this.pools.delete(k);
    }
  }

  destroy() {
    for (const entry of this.pools.values()) {
      try { entry.agent.destroy(); } catch { /* 忽略 */ }
    }
    this.pools.clear();
  }
}

// ------------------------------------------------------------------ 账号级代理 fetch（供 google.js 使用）

export function decompressBuffer(buf, encoding, { maxOutputLength } = {}) {
  const enc = String(encoding || '').toLowerCase().trim();
  if (!buf.length || !enc || enc === 'identity') return buf;
  const opts = Number.isFinite(maxOutputLength) && maxOutputLength > 0 ? { maxOutputLength } : undefined;
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf, opts);
  if (enc === 'deflate') return zlib.inflateSync(buf, opts);
  if (enc === 'br') return zlib.brotliDecompressSync(buf, opts);
  return buf;
}

export function makeProxyFetch({ accountKey = 'default', explicitProxy = '', env = process.env, registry = null } = {}) {
  const reg = registry || new AgentRegistry({ maxPools: 16 });
  const ownRegistry = !registry;

  return function proxyFetch(inputUrl, init = {}) {
    return new Promise((resolve, reject) => {
      const targetUrl = inputUrl instanceof URL ? inputUrl : new URL(String(inputUrl));
      const { agent, proxyUrl, useHttpProxyForward, isHttps } = reg.resolve(targetUrl, { accountKey, explicitProxy, env });
      const method = String(init.method || 'GET').toUpperCase();
      const headers = {};
      if (init.headers) {
        if (typeof init.headers.forEach === 'function') {
          init.headers.forEach((v, k) => { headers[k] = v; });
        } else {
          for (const [k, v] of Object.entries(init.headers)) {
            if (v !== undefined) headers[k] = v;
          }
        }
      }
      if (!Object.keys(headers).some(k => k.toLowerCase() === 'accept-encoding')) {
        headers['Accept-Encoding'] = 'gzip';
      }
      let bodyBuf = null;
      if (init.body !== undefined && init.body !== null) {
        if (Buffer.isBuffer(init.body)) bodyBuf = init.body;
        else if (init.body instanceof URLSearchParams) bodyBuf = Buffer.from(init.body.toString(), 'utf8');
        else bodyBuf = Buffer.from(String(init.body), 'utf8');
        if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
          headers['Content-Length'] = String(bodyBuf.length);
        }
      }

      let transport;
      let reqOpts;
      if (useHttpProxyForward) {
        if (proxyUrl.username || proxyUrl.password) {
          const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
          headers['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
        }
        headers.Host = targetUrl.host;
        transport = proxyUrl.protocol === 'https:' ? https : http;
        reqOpts = {
          hostname: proxyUrl.hostname,
          port: Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80),
          path: targetUrl.href,
          method,
          headers,
          agent,
        };
      } else {
        transport = isHttps ? https : http;
        reqOpts = {
          hostname: targetUrl.hostname,
          port: Number(targetUrl.port) || (isHttps ? 443 : 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method,
          headers,
          agent,
        };
      }

      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        if (init.signal && onAbort) init.signal.removeEventListener('abort', onAbort);
        if (ownRegistry) reg.destroy();
        fn(val);
      };

      const req = transport.request(reqOpts, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          let raw = Buffer.concat(chunks);
          try {
            raw = decompressBuffer(raw, res.headers['content-encoding']);
          } catch (err) {
            done(reject, err);
            return;
          }
          const textStr = raw.toString('utf8');
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) for (const item of v) resHeaders.append(k, item);
            else if (v !== undefined) resHeaders.set(k, String(v));
          }
          const status = res.statusCode || 0;
          done(resolve, {
            ok: status >= 200 && status < 300,
            status,
            headers: resHeaders,
            text: async () => textStr,
            json: async () => JSON.parse(textStr),
          });
        });
        res.on('error', err => done(reject, err));
      });

      const onAbort = () => {
        const reason = init.signal?.reason instanceof Error ? init.signal.reason : new Error('The operation was aborted');
        req.destroy(reason);
        done(reject, reason);
      };
      if (init.signal) {
        if (init.signal.aborted) { onAbort(); return; }
        init.signal.addEventListener('abort', onAbort, { once: true });
      }
      req.on('error', err => done(reject, err));
      if (bodyBuf) req.end(bodyBuf);
      else req.end();
    });
  };
}
