import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import { buildChildProxyEnv, decompressBuffer, neutralizeGeminiEnv } from './proxy-transport.js';

const HIJACK = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_BASE_URL',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_GENAI_BASE_URL',
];

test('neutralizeGeminiEnv：把所有 Gemini/CPA 劫持变量置空但保留键，且不动其他变量', () => {
  const next = {
    GEMINI_API_KEY: 'test-gemini-api-key',
    GOOGLE_GEMINI_BASE_URL: 'http://example.invalid:8318',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HOME: '/Users/tester',
  };
  neutralizeGeminiEnv(next);
  for (const k of HIJACK) {
    assert.equal(k in next, true, `${k} 应保留为键（阻止 dotenv 回填）`);
    assert.equal(next[k], '', `${k} 应被置空`);
  }
  assert.equal(next.HTTP_PROXY, 'http://127.0.0.1:7890', '代理变量不能被误删');
  assert.equal(next.HOME, '/Users/tester');
});

test('neutralizeGeminiEnv：AGY_ROTATE_KEEP_GEMINI_ENV=1 时完全不处理', () => {
  const next = { AGY_ROTATE_KEEP_GEMINI_ENV: '1', GEMINI_API_KEY: 'keep-me' };
  neutralizeGeminiEnv(next);
  assert.equal(next.GEMINI_API_KEY, 'keep-me');
});

test('buildChildProxyEnv：默认就净化 Gemini 劫持变量（账号 OAuth 不被 CPA key 顶替）', () => {
  const env = { GEMINI_API_KEY: 'cpa-key', PATH: '/usr/bin' };
  const child = buildChildProxyEnv(env, '', { ensureLoopback: false });
  assert.equal(child.GEMINI_API_KEY, '');
  assert.equal(env.GEMINI_API_KEY, 'cpa-key', '不能改调用方的原始 env 对象');
});

test('buildChildProxyEnv：显式 AGY_ROTATE_KEEP_GEMINI_ENV=1 时保留', () => {
  const env = { AGY_ROTATE_KEEP_GEMINI_ENV: '1', GEMINI_API_KEY: 'manual-key' };
  const child = buildChildProxyEnv(env, '', { ensureLoopback: false });
  assert.equal(child.GEMINI_API_KEY, 'manual-key');
});

test('decompressBuffer：支持 gzip / x-gzip / deflate / br 并在设置 maxOutputLength 时拦截解压膨胀', () => {
  const plain = Buffer.from('A'.repeat(4096), 'utf8');
  const gz = zlib.gzipSync(plain);
  const def = zlib.deflateSync(plain);
  const br = zlib.brotliCompressSync(plain);

  assert.deepEqual(decompressBuffer(gz, 'gzip'), plain);
  assert.deepEqual(decompressBuffer(gz, 'x-gzip'), plain);
  assert.deepEqual(decompressBuffer(def, 'deflate'), plain);
  assert.deepEqual(decompressBuffer(br, 'br'), plain);
  assert.deepEqual(decompressBuffer(plain, 'identity'), plain);

  assert.throws(() => decompressBuffer(gz, 'gzip', { maxOutputLength: 512 }), { code: 'ERR_BUFFER_TOO_LARGE' });
  assert.throws(() => decompressBuffer(def, 'deflate', { maxOutputLength: 512 }), { code: 'ERR_BUFFER_TOO_LARGE' });
  assert.throws(() => decompressBuffer(br, 'br', { maxOutputLength: 512 }), { code: 'ERR_BUFFER_TOO_LARGE' });
});
