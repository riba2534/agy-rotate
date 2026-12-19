import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import zlib from 'node:zlib';
import { ensureLoopbackNoProxy, hasCloudCodeEndpointArg, resolveProxyUrl, rewriteProjectBody, shouldBypassProxy, startCloudCodeProxy } from './ccpa-proxy.js';
import { classifyUpstreamError, isEgressError } from './google.js';
import { makeProxyFetch } from './proxy-transport.js';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

test('NO_PROXY / resolveProxyUrl / ensureLoopbackNoProxy / hasCloudCodeEndpointArg', () => {
  assert.equal(shouldBypassProxy('127.0.0.1', { NO_PROXY: 'localhost,127.0.0.1' }), true);
  assert.equal(shouldBypassProxy('daily-cloudcode-pa.googleapis.com', { NO_PROXY: 'localhost,.example.com' }), false);
  assert.equal(shouldBypassProxy('code.example.com', { NO_PROXY: '.example.com' }), true);
  assert.equal(resolveProxyUrl(new URL('https://daily-cloudcode-pa.googleapis.com'), { HTTPS_PROXY: 'http://u:p@127.0.0.1:23457', NO_PROXY: '127.0.0.1' })?.port, '23457');
  assert.equal(resolveProxyUrl(new URL('http://127.0.0.1:18080'), { HTTP_PROXY: 'http://127.0.0.1:23457', NO_PROXY: '127.0.0.1' }), null);

  const env = ensureLoopbackNoProxy({ NO_PROXY: '.example.com' });
  assert.ok(env.NO_PROXY.startsWith('127.0.0.1,localhost,'));
  assert.ok(env.no_proxy.startsWith('127.0.0.1,localhost,'));

  assert.equal(hasCloudCodeEndpointArg(['--cloud_code_endpoint', 'http://x']), true);
  assert.equal(hasCloudCodeEndpointArg(['--cloud-code-endpoint=http://x']), true);
  assert.equal(hasCloudCodeEndpointArg(['--app-data-dir', 'foo']), false);
});

test('ccpa-proxy：主动注入最新 token，并在上游返回 401 时强制刷新并透明重放（流式 SSE 透传）', async t => {
  const seenAuth = [];
  const seenBodies = [];
  let acceptToken = 'tok-fresh-2';

  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seenAuth.push(req.headers.authorization || '');
      seenBodies.push(body);
      if (req.headers.authorization !== `Bearer ${acceptToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'expired' } }));
        return;
      }
      if (req.url?.includes('alt=sse')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('data: {"chunk":1}\n\n');
        setTimeout(() => {
          res.write('data: {"chunk":2}\n\n');
          res.end();
        }, 30);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echo: JSON.parse(body || '{}') }));
    });
  });
  const upPort = await listen(upstream);
  t.after(() => upstream.close());

  let currentToken = 'tok-stale-1';
  const calls = [];
  const proxy = await startCloudCodeProxy({
    upstream: `http://127.0.0.1:${upPort}`,
    env: { NO_PROXY: '127.0.0.1,localhost' },
    getToken: async ({ forceRefresh, rejectedToken }) => {
      calls.push({ forceRefresh, rejectedToken: rejectedToken || '' });
      if (forceRefresh) {
        currentToken = 'tok-fresh-2';
        return currentToken;
      }
      return currentToken;
    },
  });
  t.after(() => proxy.close());

  // 第一次请求：agy 带旧快照 tok-old-snapshot，代理先注入 tok-stale-1 -> 上游 401 -> 代理强制刷新为 tok-fresh-2 并透明重放成功
  const r1 = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-old-snapshot', 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'hello' }),
  });
  assert.equal(r1.status, 200);
  const sseText = await r1.text();
  assert.match(sseText, /"chunk":1/);
  assert.match(sseText, /"chunk":2/);
  assert.deepEqual(seenAuth, ['Bearer tok-stale-1', 'Bearer tok-fresh-2']);
  assert.deepEqual(seenBodies, ['{"prompt":"hello"}', '{"prompt":"hello"}']);
  assert.equal(proxy.stats.replayed401, 1);
  assert.deepEqual(calls, [
    { forceRefresh: false, rejectedToken: '' },
    { forceRefresh: true, rejectedToken: 'tok-stale-1' },
  ]);

  // 第二次请求：agy 仍带很老的快照 token，代理直接注入新 tok-fresh-2，一次即 200（0 次 401）
  const r2 = await fetch(`${proxy.url}/v1internal:loadCodeAssist`, {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-old-snapshot', 'Content-Type': 'application/json' },
    body: JSON.stringify({ a: 1 }),
  });
  assert.equal(r2.status, 200);
  assert.deepEqual(await r2.json(), { ok: true, echo: { a: 1 } });
  assert.equal(proxy.stats.replayed401, 1);
});

test('ccpa-proxy：refresh_token 真失效（forceRefresh 抛 invalid_grant）时原样透传 401 给 agy 触发换号', async t => {
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'revoked' } }));
  });
  const upPort = await listen(upstream);
  t.after(() => upstream.close());

  const proxy = await startCloudCodeProxy({
    upstream: `http://127.0.0.1:${upPort}`,
    env: { NO_PROXY: '127.0.0.1,localhost' },
    getToken: async ({ forceRefresh }) => {
      if (forceRefresh) throw Object.assign(new Error('invalid_grant'), { code: 'invalid_grant' });
      return 'tok-bad';
    },
  });
  t.after(() => proxy.close());

  const res = await fetch(`${proxy.url}/v1internal:streamGenerateContent`, {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-old', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error.message, 'revoked');
  assert.equal(proxy.stats.replayed401, 0);
});

test('ccpa-proxy：HTTP 代理带 Basic 鉴权时正确转发请求头并注入刷新后的 token', async t => {
  let proxySeenAuth = '';
  let proxySeenTarget = '';
  const fakeProxy = http.createServer((req, res) => {
    proxySeenAuth = req.headers['proxy-authorization'] || '';
    proxySeenTarget = req.url || '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ auth: req.headers.authorization }));
  });
  const proxyPort = await listen(fakeProxy);
  t.after(() => fakeProxy.close());

  const ccpa = await startCloudCodeProxy({
    upstream: 'http://daily-cloudcode.example.test',
    env: { HTTP_PROXY: `http://antigravity:secret123@127.0.0.1:${proxyPort}` },
    getToken: async () => 'tok-via-proxy',
  });
  t.after(() => ccpa.close());

  const res = await fetch(`${ccpa.url}/v1internal:loadCodeAssist`, {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-stale', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.auth, 'Bearer tok-via-proxy');
  assert.equal(proxySeenTarget, 'http://daily-cloudcode.example.test/v1internal:loadCodeAssist');
  assert.equal(proxySeenAuth, `Basic ${Buffer.from('antigravity:secret123').toString('base64')}`);
  // 确认 CONNECT parser 不会因为无用的 net import 出问题
  assert.equal(typeof net.connect, 'function');
});

test('ccpa-proxy：出网代理建连失败（CONNECT 502）时换新连接重试 2 次，上报标 egress，不计入账号故障', async t => {
  let connects = 0;
  const fakeProxy = http.createServer();
  fakeProxy.on('connect', (req, sock) => {
    connects += 1;
    sock.end('HTTP/1.1 502 Bad Gateway\r\nX-Agy-Egress-Error: egress connect failed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  const proxyPort = await listen(fakeProxy);
  t.after(() => fakeProxy.close());
  const outcomes = [];
  const ccpa = await startCloudCodeProxy({
    upstream: 'https://daily-cloudcode.example.test',
    getProxyUrl: () => `http://127.0.0.1:${proxyPort}`,
    getToken: async () => 'tok',
    onUpstreamOutcome: o => outcomes.push(o),
    env: {},
  });
  t.after(() => ccpa.close());
  const res = await fetch(`${ccpa.url}/v1internal:streamGenerateContent?alt=sse`, { method: 'POST', headers: { Authorization: 'Bearer x' }, body: '{}' });
  assert.equal(res.status, 502);
  await res.text();
  assert.equal(connects, 3, '首次 + 重试 2 次');
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].egress, true);
});

test('proxy-transport：连不上本地代理（HTTP / SOCKS5）时错误带出网标记，不依赖具体文案', async () => {
  // 先占一个端口再关掉，拿到一个确定没人监听的端口
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise(r => probe.close(r));
  for (const proxy of [`http://127.0.0.1:${port}`, `socks5h://127.0.0.1:${port}`]) {
    const proxyFetch = makeProxyFetch({ explicitProxy: proxy, env: {} });
    const err = await proxyFetch('https://example.invalid/x').then(() => null, e => e);
    assert.ok(err, proxy);
    assert.equal(err.egress, true, proxy);
    assert.ok(isEgressError(err.message), `${proxy}：${err.message}`);
    assert.match(err.message, /ECONNREFUSED/, '保留原始原因');
  }
});

test('ccpa-proxy：推理请求发出前先调 beforeInference，之后按新账号取 token；非推理请求不调', async t => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push([req.url, req.headers.authorization]);
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
  });
  const upPort = await listen(upstream);
  t.after(() => upstream.close());
  let account = 'a';
  let hooks = 0;
  const proxy = await startCloudCodeProxy({
    upstream: `http://127.0.0.1:${upPort}`,
    env: { NO_PROXY: '127.0.0.1,localhost' },
    getToken: async () => `tok-${account}`,
    beforeInference: async () => { hooks += 1; account = 'b'; },
  });
  t.after(() => proxy.close());
  const post = p => fetch(`${proxy.url}${p}`, { method: 'POST', headers: { Authorization: 'Bearer x', 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.text());
  await post('/v1internal:loadCodeAssist');
  assert.equal(hooks, 0);
  await post('/v1internal:streamGenerateContent?alt=sse');
  assert.equal(hooks, 1);
  assert.deepEqual(seen.map(s => s[1]), ['Bearer tok-a', 'Bearer tok-b'], '钩子里换的号当场生效');
});

test('ccpa-proxy：推理请求被 429 时交给 onQuotaReject 换号并用新账号透明重发，agy 收不到报错；没换成就原样返回 429', async t => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.resume();
    req.on('end', () => {
      if (req.headers.authorization === 'Bearer tok-a') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Individual quota reached. Resets in 40m.' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  const upPort = await listen(upstream);
  t.after(() => upstream.close());
  let account = 'a';
  let allowSwitch = true;
  const rejects = [];
  const proxy = await startCloudCodeProxy({
    upstream: `http://127.0.0.1:${upPort}`,
    env: { NO_PROXY: '127.0.0.1,localhost' },
    getToken: async () => `tok-${account}`,
    getAccountKey: () => account,
    onQuotaReject: async o => { rejects.push([o.accountKey, /Individual quota/.test(o.rawText)]); if (!allowSwitch) return false; account = 'b'; return true; },
  });
  t.after(() => proxy.close());
  const post = () => fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, { method: 'POST', headers: { Authorization: 'Bearer x', 'Content-Type': 'application/json' }, body: '{}' });
  const r1 = await post();
  assert.equal(r1.status, 200);
  assert.equal(await r1.text(), '{"ok":true}');
  assert.deepEqual(seen, ['Bearer tok-a', 'Bearer tok-b']);
  assert.deepEqual(rejects, [['a', true]], '回调拿到被拒账号和报错正文');
  account = 'a';
  allowSwitch = false;
  const r2 = await post();
  assert.equal(r2.status, 429);
  assert.match(await r2.text(), /Individual quota reached/);
});

test('ccpa-proxy：非 2xx 压缩错误响应（gzip / deflate / br / 超大 gzip / >64KB 压缩流 / 空 gzip / 尾随字节 / 伪 gzip / 提前断连）正确观测与释放资源', async t => {
  const tosPayload = JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Your account is suspended for violation of Terms of Service.' } });
  const regionPayload = JSON.stringify({ error: { code: 400, status: 'FAILED_PRECONDITION', message: 'User location is not supported for the API use.' } });
  const verifyPayload = JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Please verify your account to continue.' } });
  const hugePayload = JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: `overloaded ${'x'.repeat(80_000)}` } });
  const bigCompressedPlain = Buffer.concat([
    Buffer.from('{"error":{"code":503,"status":"UNAVAILABLE","message":"overloaded-prefix-'),
    Buffer.from(crypto.randomBytes(80_000).toString('base64')),
    Buffer.from('"}}'),
  ]);
  const bigCompressedGz = zlib.gzipSync(bigCompressedPlain, { level: 1 });
  assert.ok(bigCompressedGz.length > 64 * 1024, '确保压缩输入本身超过 64KB 上限');
  const emptyGz = zlib.gzipSync(Buffer.alloc(0));
  const trailingDeflate = Buffer.concat([zlib.deflateSync(Buffer.from(tosPayload)), Buffer.from('TRAILING_JUNK_BYTES')]);
  const trailingBr = Buffer.concat([zlib.brotliCompressSync(Buffer.from(verifyPayload)), Buffer.from('TRAILING_BR_JUNK')]);
  const fakeGzipPlain = JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'plain overloaded despite gzip header' } });

  const upstreamPorts = [];
  const upstream = http.createServer((req, res) => {
    upstreamPorts.push(`${req.url}:${req.socket.remotePort}`);
    req.resume();
    req.on('end', () => {
      if (req.url === '/tos') {
        res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Encoding': 'x-gzip' });
        res.end(zlib.gzipSync(Buffer.from(tosPayload)));
      } else if (req.url === '/region') {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.end(zlib.gzipSync(Buffer.from(regionPayload)));
      } else if (req.url === '/region-check') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      } else if (req.url === '/verify') {
        res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Encoding': 'br' });
        res.end(zlib.brotliCompressSync(Buffer.from(verifyPayload)));
      } else if (req.url === '/huge') {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.end(zlib.gzipSync(Buffer.from(hugePayload)));
      } else if (req.url === '/big-compressed') {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.end(bigCompressedGz);
      } else if (req.url === '/empty-gz') {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.end(emptyGz);
      } else if (req.url === '/trailing-deflate') {
        res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Encoding': 'deflate' });
        res.write(trailingDeflate.subarray(0, trailingDeflate.length - 8));
        setTimeout(() => res.end(trailingDeflate.subarray(trailingDeflate.length - 8)), 25);
      } else if (req.url === '/trailing-br') {
        res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Encoding': 'br' });
        res.write(trailingBr.subarray(0, trailingBr.length - 8));
        setTimeout(() => res.end(trailingBr.subarray(trailingBr.length - 8)), 25);
      } else if (req.url === '/fake-gzip') {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.write(fakeGzipPlain.slice(0, 20));
        setTimeout(() => res.end(fakeGzipPlain.slice(20)), 15);
      } else if (req.url === '/abort-mid') {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.write(zlib.gzipSync(Buffer.from(tosPayload)).subarray(0, 10));
        setTimeout(() => res.destroy(), 10);
      } else {
        res.writeHead(200);
        res.end('{}');
      }
    });
  });
  const upPort = await listen(upstream);
  t.after(() => upstream.close());

  const outcomes = [];
  const waitOutcomes = n => new Promise((resolve, reject) => {
    const deadline = Date.now() + 3000;
    const poll = () => {
      if (outcomes.length >= n) return resolve();
      if (Date.now() > deadline) return reject(new Error(`timeout waiting ${n} outcomes, got ${outcomes.length}`));
      setTimeout(poll, 10);
    };
    poll();
  });

  const proxy = await startCloudCodeProxy({
    upstream: `http://127.0.0.1:${upPort}`,
    env: { NO_PROXY: '127.0.0.1,localhost' },
    getToken: async () => 'tok-a',
    getAccountKey: () => 'a@x',
    onUpstreamOutcome: o => outcomes.push(o),
  });
  t.after(() => proxy.close());

  const rawRequest = urlPath => new Promise((resolve, reject) => {
    const req = http.request(`${proxy.url}${urlPath}`, { method: 'POST', headers: { Authorization: 'Bearer x' } }, res => {
      const c = [];
      res.on('data', d => c.push(d));
      res.on('end', () => resolve({ status: res.statusCode, buf: Buffer.concat(c) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end('{}');
  });

  // 1. x-gzip 403 ToS 封禁
  const r1 = await fetch(`${proxy.url}/tos`, { method: 'POST', headers: { Authorization: 'Bearer x' }, body: '{}' });
  assert.equal(r1.status, 403);
  assert.equal(await r1.text(), tosPayload, '客户端收到完整原始响应');
  await waitOutcomes(1);
  assert.equal(outcomes[0].rawText, tosPayload);
  assert.equal(classifyUpstreamError(outcomes[0])?.kind, 'tos_suspended');

  // 2. gzip 400 地区限制：解压后识别地区限制并退休该账号连接池（下一次请求必须重建新 TCP 连接）
  const r2 = await fetch(`${proxy.url}/region`, { method: 'POST', headers: { Authorization: 'Bearer x' }, body: '{}' });
  assert.equal(r2.status, 400);
  assert.equal(await r2.text(), regionPayload);
  await waitOutcomes(2);
  assert.equal(outcomes[1].rawText, regionPayload);
  assert.equal(classifyUpstreamError(outcomes[1])?.kind, 'region');
  const r2Next = await fetch(`${proxy.url}/region-check`, { method: 'POST', headers: { Authorization: 'Bearer x' }, body: '{}' });
  assert.equal(r2Next.status, 200);
  const regionPort = upstreamPorts.find(x => x.startsWith('/region:')).split(':')[1];
  const afterRegionPort = upstreamPorts.find(x => x.startsWith('/region-check:')).split(':')[1];
  assert.notEqual(afterRegionPort, regionPort, '地区限制 400 解压命中后应退休连接池重拨新连接');

  // 3. brotli 403 验证挑战
  const r3 = await fetch(`${proxy.url}/verify`, { method: 'POST', headers: { Authorization: 'Bearer x' }, body: '{}' });
  assert.equal(r3.status, 403);
  assert.equal(await r3.text(), verifyPayload);
  await waitOutcomes(3);
  assert.equal(outcomes[2].rawText, verifyPayload);
  assert.equal(classifyUpstreamError(outcomes[2])?.kind, 'verification_required');

  // 4. 超大 gzip（80KB 明文）：解压观测截断在 16KB 以内且前缀完整可分类
  const r4 = await fetch(`${proxy.url}/huge`, { method: 'POST', headers: { Authorization: 'Bearer x' }, body: '{}' });
  assert.equal(r4.status, 503);
  assert.equal((await r4.text()).length, hugePayload.length, '透传流不被观测上限截断');
  await waitOutcomes(4);
  assert.equal(Buffer.byteLength(outcomes[3].rawText, 'utf8'), 16 * 1024);
  assert.equal(classifyUpstreamError(outcomes[3])?.kind, 'overloaded');

  // 5. >64KB 压缩输入流：压缩喂入上限生效且明文前缀完整可分类，原流不受影响
  const r5 = await rawRequest('/big-compressed');
  assert.equal(r5.status, 503);
  assert.equal(r5.buf.length, bigCompressedGz.length, '原压缩字节流完整透传');
  await waitOutcomes(5);
  assert.ok(Buffer.byteLength(outcomes[4].rawText, 'utf8') <= 16 * 1024);
  assert.match(outcomes[4].rawText, /overloaded-prefix-/);

  // 6. 合法 0 字节 gzip：解压正常结束，回调收到空串而非 gzip 二进制头
  const r6 = await rawRequest('/empty-gz');
  assert.equal(r6.status, 503);
  assert.deepEqual(r6.buf, emptyGz);
  await waitOutcomes(6);
  assert.equal(outcomes[5].rawText, '', '合法空 gzip 不得回退成压缩二进制头');

  // 7. deflate / br 带尾随字节且延迟响应结束：正常解压出明文且不报错
  const r7 = await rawRequest('/trailing-deflate');
  assert.equal(r7.status, 403);
  assert.deepEqual(r7.buf, trailingDeflate);
  await waitOutcomes(7);
  assert.equal(outcomes[6].rawText, tosPayload);

  const r8 = await rawRequest('/trailing-br');
  assert.equal(r8.status, 403);
  assert.deepEqual(r8.buf, trailingBr);
  await waitOutcomes(8);
  assert.equal(outcomes[7].rawText, verifyPayload);

  // 8. 伪 gzip（多 chunk 明文错误响应）：解压失败后平滑回退到完整明文
  const r9 = await rawRequest('/fake-gzip');
  assert.equal(r9.status, 503);
  assert.equal(r9.buf.toString('utf8'), fakeGzipPlain);
  await waitOutcomes(9);
  assert.equal(outcomes[8].rawText, fakeGzipPlain);
  assert.equal(classifyUpstreamError(outcomes[8])?.kind, 'overloaded');

  // 9. 上游中途断连：不崩溃，不误报半截错误响应
  await assert.rejects(() => rawRequest('/abort-mid'));
  await new Promise(r => setTimeout(r, 40));
  assert.equal(outcomes.length, 9, '提前断连的压缩响应不应触发 onUpstreamOutcome');
});

test('rewriteProjectBody：对齐顶层 project / cloudaicompanionProject，清理 Content-Length 并拦截超大/损坏压缩体', () => {
  const orig = Buffer.from(JSON.stringify({ project: 'proj-a', model: 'gemini-x', request: { contents: [] } }));
  const same = rewriteProjectBody(orig, { 'content-type': 'application/json', 'Content-Length': String(orig.length) }, 'proj-a');
  assert.equal(same.rewritten, false);
  assert.equal(same.hasProject, true);
  assert.equal(same.body, orig, '相同时零拷贝返回');

  const changed = rewriteProjectBody(orig, { 'content-type': 'application/json', 'Content-Length': '999' }, 'proj-b');
  assert.equal(changed.rewritten, true);
  assert.equal(changed.hasProject, true);
  assert.equal(changed.headers['Content-Length'], undefined, '重写后应清理旧 Content-Length');
  assert.deepEqual(JSON.parse(changed.body.toString('utf8')), { project: 'proj-b', model: 'gemini-x', request: { contents: [] } });

  // 目标 project 为空时仍能识别原请求含非空 project（供跨号失败保护判定）
  const missingTarget = rewriteProjectBody(orig, { 'content-type': 'application/json' }, '');
  assert.equal(missingTarget.rewritten, false);
  assert.equal(missingTarget.hasProject, true);

  const loadBody = Buffer.from(JSON.stringify({ cloudaicompanionProject: 'proj-a', metadata: { ideType: 'ANTIGRAVITY' } }));
  const loadChanged = rewriteProjectBody(loadBody, { 'content-type': 'application/json' }, 'proj-b');
  assert.equal(loadChanged.rewritten, true);
  assert.equal(loadChanged.hasProject, true);
  assert.equal(JSON.parse(loadChanged.body.toString('utf8')).cloudaicompanionProject, 'proj-b');

  // 空 project 或不含 project 的请求体不强行补字段
  const noProj = Buffer.from(JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }));
  const noProjRes = rewriteProjectBody(noProj, { 'content-type': 'application/json' }, 'proj-b');
  assert.equal(noProjRes.rewritten, false);
  assert.equal(noProjRes.hasProject, false);
  const emptyProj = Buffer.from(JSON.stringify({ project: '' }));
  assert.equal(rewriteProjectBody(emptyProj, { 'content-type': 'application/json' }, 'proj-b').hasProject, false);

  // 非 JSON 或压缩 JSON 请求体安全处理
  assert.equal(rewriteProjectBody(orig, { 'content-type': 'text/plain' }, 'proj-b').rewritten, false);
  const gzOrig = zlib.gzipSync(orig);
  const gzChanged = rewriteProjectBody(gzOrig, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': String(gzOrig.length) }, 'proj-b');
  assert.equal(gzChanged.rewritten, true);
  assert.equal(gzChanged.headers['content-encoding'], undefined);
  assert.equal(gzChanged.headers['content-length'], undefined);
  assert.equal(JSON.parse(gzChanged.body.toString('utf8')).project, 'proj-b');

  // 解压膨胀超过 maxOutputLength 返回 413 受控错误；损坏 gzip 返回 400
  const bombPlain = Buffer.from(JSON.stringify({ project: 'proj-a', pad: 'z'.repeat(16_384) }));
  const bombGz = zlib.gzipSync(bombPlain);
  const bombRes = rewriteProjectBody(bombGz, { 'content-type': 'application/json', 'content-encoding': 'gzip' }, 'proj-b', { maxOutputLength: 1024 });
  assert.equal(bombRes.rewritten, false);
  assert.equal(bombRes.error?.status, 413);

  const corruptRes = rewriteProjectBody(Buffer.from('not-a-gzip-payload'), { 'content-type': 'application/json', 'content-encoding': 'gzip' }, 'proj-b');
  assert.equal(corruptRes.rewritten, false);
  assert.equal(corruptRes.error?.status, 400);
});

test('ccpa-proxy：中途换号（beforeInference / 429 透明重发含 project 查号刷新 token / 401 重放）与跨号故障快速失败', async t => {
  const seen = [];
  let reject401Once = true;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      seen.push({ url: req.url, auth: req.headers.authorization, project: body.project, ccProject: body.cloudaicompanionProject });
      if (req.url === '/v1internal:streamGenerateContent?case=429' && req.headers.authorization === 'Bearer tok-a') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Individual quota reached.' } }));
        return;
      }
      if (req.url === '/v1internal:streamGenerateContent?case=401' && reject401Once) {
        reject401Once = false;
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'expired' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, project: body.project || body.cloudaicompanionProject || '' }));
    });
  });
  const upPort = await listen(upstream);
  t.after(() => upstream.close());

  const runningAccount = 'a@x';
  let account = 'a@x';
  let hopBeforeNext = false;
  let failToken = false;
  let failProject = false;
  let emptyProject = false;
  const tokens = { 'a@x': 'tok-a', 'b@x': 'tok-b-stale', 'c@x': 'tok-c' };
  const projects = { 'a@x': 'proj-a', 'b@x': 'proj-b', 'c@x': 'proj-c' };
  const proxyLookups = [];
  const outcomes = [];

  const proxy = await startCloudCodeProxy({
    upstream: `http://127.0.0.1:${upPort}`,
    env: { NO_PROXY: '127.0.0.1,localhost' },
    maxBodyBytes: 2048,
    getAccountKey: () => account,
    isHopped: email => Boolean(email && email !== runningAccount),
    getProxyUrl: email => { proxyLookups.push(email); return ''; },
    beforeInference: async () => {
      if (hopBeforeNext) {
        hopBeforeNext = false;
        account = 'c@x';
      }
    },
    getToken: async ({ forceRefresh, accountKey }) => {
      if (failToken) throw new Error('refresh down');
      const e = accountKey || account;
      if (forceRefresh) tokens[e] = `tok-${e[0]}-fresh`;
      return tokens[e];
    },
    getProject: async email => {
      if (failProject) throw new Error('loadCodeAssist 503');
      if (emptyProject) return '';
      // 模拟 b@x 首次查 project 时内部遇到 401 刷新了 token（T -> T2）：随后 getToken 必须读到 T2
      if (email === 'b@x' && tokens['b@x'] === 'tok-b-stale') {
        tokens['b@x'] = 'tok-b-from-assist';
      }
      return projects[email] || '';
    },
    onQuotaReject: async () => { account = 'b@x'; return true; },
    onUpstreamOutcome: o => outcomes.push(o),
  });
  t.after(() => proxy.close());

  // 1. 429 透明重发切到 b@x，且 getProject 内部刷新了 b@x token：实际重发必须带新 token + proj-b
  const r1 = await fetch(`${proxy.url}/v1internal:streamGenerateContent?case=429`, {
    method: 'POST',
    headers: { Authorization: 'Bearer orig-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'proj-a', model: 'gemini-x' }),
  });
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { ok: true, project: 'proj-b' });
  assert.deepEqual(seen.slice(0, 2), [
    { url: '/v1internal:streamGenerateContent?case=429', auth: 'Bearer tok-a', project: 'proj-a', ccProject: undefined },
    { url: '/v1internal:streamGenerateContent?case=429', auth: 'Bearer tok-b-from-assist', project: 'proj-b', ccProject: undefined },
  ]);

  // 2. 已换号到 b@x 后遇到 401：强刷 b@x token 并重放，两次都带 proj-b
  const r2 = await fetch(`${proxy.url}/v1internal:streamGenerateContent?case=401`, {
    method: 'POST',
    headers: { Authorization: 'Bearer orig-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'proj-a', model: 'gemini-x' }),
  });
  assert.equal(r2.status, 200);
  assert.deepEqual(seen.slice(2, 4), [
    { url: '/v1internal:streamGenerateContent?case=401', auth: 'Bearer tok-b-from-assist', project: 'proj-b', ccProject: undefined },
    { url: '/v1internal:streamGenerateContent?case=401', auth: 'Bearer tok-b-fresh', project: 'proj-b', ccProject: undefined },
  ]);

  // 3. beforeInference 触发换号到 c@x：本次推理即用 tok-c + proj-c
  hopBeforeNext = true;
  const r3 = await fetch(`${proxy.url}/v1internal:streamGenerateContent?case=before`, {
    method: 'POST',
    headers: { Authorization: 'Bearer orig-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'proj-a', model: 'gemini-x' }),
  });
  assert.equal(r3.status, 200);
  assert.deepEqual(seen[4], { url: '/v1internal:streamGenerateContent?case=before', auth: 'Bearer tok-c', project: 'proj-c', ccProject: undefined });

  // 4. 已换号期间的非推理请求（loadCodeAssist）同步对齐 cloudaicompanionProject
  const r4 = await fetch(`${proxy.url}/v1internal:loadCodeAssist`, {
    method: 'POST',
    headers: { Authorization: 'Bearer orig-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ cloudaicompanionProject: 'proj-a', metadata: { ideType: 'ANTIGRAVITY' } }),
  });
  assert.equal(r4.status, 200);
  assert.equal(seen[5].auth, 'Bearer tok-c');
  assert.equal(seen[5].ccProject, 'proj-c');

  // 5. 跨号场景下 getToken 失败：直接返回 502，绝不把 orig-a 挂到 c@x 的代理/归因下发出
  const seenBeforeFail = seen.length;
  const proxyLookupsBefore = proxyLookups.length;
  const outcomesBefore = outcomes.length;
  failToken = true;
  const r5 = await fetch(`${proxy.url}/v1internal:fetchAvailableModels`, {
    method: 'POST',
    headers: { Authorization: 'Bearer orig-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'proj-a' }),
  });
  assert.equal(r5.status, 502);
  assert.match(await r5.text(), /hopped account token unavailable/);
  assert.equal(seen.length, seenBeforeFail, '跨号取 token 失败不得发出上游请求');
  assert.equal(proxyLookups.length, proxyLookupsBefore, '不得触发目标账号代理出网');
  assert.equal(outcomes.length, outcomesBefore, '不得把失败归因到目标账号');
  failToken = false;

  // 6. 跨号场景下 getProject 抛错或返回空且请求体带旧 project：直接返回 502，避免“新 token + 旧 project”
  failProject = true;
  const r6 = await fetch(`${proxy.url}/v1internal:streamGenerateContent?case=proj-fail`, {
    method: 'POST',
    headers: { Authorization: 'Bearer orig-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'proj-a' }),
  });
  assert.equal(r6.status, 502);
  assert.match(await r6.text(), /hopped account project unavailable/);
  assert.equal(seen.length, seenBeforeFail);
  failProject = false;

  emptyProject = true;
  const r7 = await fetch(`${proxy.url}/v1internal:streamGenerateContent?case=proj-empty`, {
    method: 'POST',
    headers: { Authorization: 'Bearer orig-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'proj-a' }),
  });
  assert.equal(r7.status, 502);
  assert.equal(seen.length, seenBeforeFail);

  // 7. 跨号但请求体不含 project 字段时，即使 targetProject 为空也允许正常发送
  const r8 = await fetch(`${proxy.url}/v1internal:writeTrajectoryAcls`, {
    method: 'POST',
    headers: { Authorization: 'Bearer orig-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
  });
  assert.equal(r8.status, 200);
  assert.equal(seen[seenBeforeFail].auth, 'Bearer tok-c');
  emptyProject = false;

  // 8. 跨号且压缩请求体展开超过 maxBodyBytes：返回 413 受控错误，不发送未重写旧 project
  const bigJson = Buffer.from(JSON.stringify({ project: 'proj-a', pad: 'z'.repeat(10_000) }));
  const bombGz = zlib.gzipSync(bigJson);
  assert.ok(bombGz.length < 2048, '压缩后小于 maxBodyBytes，解压后超出');
  const r9 = await fetch(`${proxy.url}/v1internal:streamGenerateContent?case=bomb`, {
    method: 'POST',
    headers: { Authorization: 'Bearer orig-a', 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    body: bombGz,
  });
  assert.equal(r9.status, 413);
  assert.equal(seen.length, seenBeforeFail + 1);

  // 9. 未换号（a@x）时 getToken 失败，安全回退透传 agy 自己的原凭证与原 project
  account = 'a@x';
  failToken = true;
  const r10 = await fetch(`${proxy.url}/v1internal:fetchAvailableModels`, {
    method: 'POST',
    headers: { Authorization: 'Bearer orig-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'proj-a' }),
  });
  assert.equal(r10.status, 200);
  assert.equal(seen[seen.length - 1].auth, 'Bearer orig-a');
  assert.equal(seen[seen.length - 1].project, 'proj-a');
});

test('ccpa-proxy：并发请求期间发生换号时，单次尝试快照目标账号，token / project / accountKey 不串号', async t => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      seen.push({ tag: req.url, auth: req.headers.authorization, project: body.project });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  const upPort = await listen(upstream);
  t.after(() => upstream.close());

  let account = 'a@x';
  let releaseSlowToken;
  const slowTokenStarted = new Promise(resolve => { releaseSlowToken = resolve; });
  let finishSlowToken;
  const slowTokenGate = new Promise(resolve => { finishSlowToken = resolve; });
  const outcomes = [];

  const proxy = await startCloudCodeProxy({
    upstream: `http://127.0.0.1:${upPort}`,
    env: { NO_PROXY: '127.0.0.1,localhost' },
    getAccountKey: () => account,
    getToken: async ({ accountKey }) => {
      if (accountKey === 'a@x') {
        releaseSlowToken();
        await slowTokenGate;
        return 'tok-a';
      }
      return 'tok-b';
    },
    getProject: async email => (email === 'b@x' ? 'proj-b' : ''),
    onUpstreamOutcome: o => outcomes.push(o),
  });
  t.after(() => proxy.close());

  // 请求 1 启动时目标是 a@x，停在慢速取 token 阶段
  const p1 = fetch(`${proxy.url}/v1internal:streamGenerateContent?req=1`, {
    method: 'POST',
    headers: { Authorization: 'Bearer orig-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'proj-a' }),
  });
  await slowTokenStarted;

  // 并发切换当前目标到 b@x 并发出请求 2
  account = 'b@x';
  const p2 = fetch(`${proxy.url}/v1internal:streamGenerateContent?req=2`, {
    method: 'POST',
    headers: { Authorization: 'Bearer orig-a', 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'proj-a' }),
  });
  assert.equal((await p2).status, 200);

  // 放行请求 1：应仍用 a@x 的 token、proj-a，并归因到 a@x
  finishSlowToken();
  assert.equal((await p1).status, 200);

  const byTag = Object.fromEntries(seen.map(x => [x.tag, x]));
  assert.deepEqual(byTag['/v1internal:streamGenerateContent?req=1'], { tag: '/v1internal:streamGenerateContent?req=1', auth: 'Bearer tok-a', project: 'proj-a' });
  assert.deepEqual(byTag['/v1internal:streamGenerateContent?req=2'], { tag: '/v1internal:streamGenerateContent?req=2', auth: 'Bearer tok-b', project: 'proj-b' });
  assert.deepEqual(outcomes.map(o => [o.path, o.accountKey]).sort(), [
    ['/v1internal:streamGenerateContent?req=1', 'a@x'],
    ['/v1internal:streamGenerateContent?req=2', 'b@x'],
  ]);
});
