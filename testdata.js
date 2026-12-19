import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 测试共用的额度响应样例

// 2026-11-22 实测 retrieveUserQuotaSummary 返回的结构（数值改过）
// drop5h：2026-11-26 实测套餐降级（Ultra → Starter Quota）后 gemini 组只剩每周窗口
export function summaryDoc({ gemini5h = 0.9, geminiWeekly = 0.8, reset5h = '2026-11-22T10:00:00Z', resetWeekly = '2026-11-28T11:16:14Z', drop5h = false } = {}) {
  return {
    groups: [
      { displayName: 'Gemini Models', buckets: [
        { bucketId: 'gemini-weekly', window: 'weekly', resetTime: resetWeekly, remainingFraction: geminiWeekly },
        ...(drop5h ? [] : [{ bucketId: 'gemini-5h', window: '5h', resetTime: reset5h, remainingFraction: gemini5h }]),
      ] },
      { displayName: 'Claude and GPT models', buckets: [
        { bucketId: '3p-weekly', window: 'weekly', resetTime: '2026-11-27T09:19:20Z', remainingFraction: 0.9999976 },
        { bucketId: '3p-5h', window: '5h', resetTime: '2026-11-22T12:42:33Z', remainingFraction: 1 },
      ] },
      { displayName: 'Gemini 4 Argon', buckets: [
        { bucketId: 'gemini-argon-wtu-weekly', window: 'weekly', resetTime: '2026-11-29T07:42:33Z', remainingFraction: 1 },
      ] },
    ],
  };
}


export function tempPaths() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rotate-test-'));
  const agyDir = path.join(root, 'agy');
  fs.mkdirSync(path.join(agyDir, 'log'), { recursive: true });
  return {
    root,
    agyDir,
    geminiDir: root,
    shadowRoot: path.join(root, 'agy-rotate'),
    paseoLog: path.join(root, 'paseo-daemon.log'),
    tokenFile: path.join(agyDir, 'antigravity-oauth-token'),
    agyLogDir: path.join(agyDir, 'log'),
    configDir: path.join(root, 'config'),
    configFile: path.join(root, 'config', 'config.json'),
    accountsDir: path.join(root, 'config', 'accounts'),
    stateDir: path.join(root, 'state'),
    stateFile: path.join(root, 'state', 'state.json'),
    eventsFile: path.join(root, 'state', 'events.jsonl'),
    requestsFile: path.join(root, 'state', 'requests.jsonl'),
    lockDir: path.join(root, 'state', 'lock'),
    controlTokenFile: path.join(root, 'state', 'control.token'),
    backupDir: path.join(root, 'state', 'backups'),
  };
}

export function tokenFileFor(email, refresh = `rt-${email}`, access = `old-${email}`) {
  return { token: { access_token: access, token_type: 'Bearer', refresh_token: refresh, expiry: '2020-01-01T00:00:00.000000000+08:00', expires_in: 3599 }, auth_method: 'consumer', id_token_email: email };
}

// 假 Google：按 refresh_token 认人，额度由 quotas[email] 决定
// tiers[email]：{ paidTier, disabled: ['gemini-x'] }，套餐降级后 fetchAvailableModels 里该模型只剩一条「<id>-disabled」
export function fakeGoogle({ quotas = {}, invalid = new Set(), verify = new Set(), tiers = {} } = {}) {
  const calls = [];
  const byAccess = new Map();
  let n = 0;
  const fetchImpl = async (url, init) => {
    calls.push(url);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const params = new URLSearchParams(init.body.toString());
      if (params.get('grant_type') === 'authorization_code') {
        // 授权码形如 code-<email>；校验 PKCE 参数带上了
        if (!params.get('code_verifier') || params.get('redirect_uri') !== 'http://127.0.0.1:51121/oauth-callback') return json(400, { error: 'invalid_request' });
        const email = params.get('code').replace(/^code-/, '');
        const access = `at-${email}-${++n}`;
        byAccess.set(access, email);
        const idToken = ['x', Buffer.from(JSON.stringify({ email })).toString('base64url'), 'sig'].join('.');
        return json(200, { access_token: access, refresh_token: `rt9-${email}`, expires_in: 3599, id_token: idToken, token_type: 'Bearer' });
      }
      const email = params.get('refresh_token').replace(/^rt\d?-/, '');
      if (invalid.has(email)) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      const access = `at-${email}-${++n}`;
      byAccess.set(access, email);
      return json(200, { access_token: access, expires_in: 3599, token_type: 'Bearer' });
    }
    const email = byAccess.get(String(init.headers.Authorization).replace('Bearer ', ''));
    if (!email) return json(401, { error: { status: 'UNAUTHENTICATED', message: 'bad token' } });
    if (url.endsWith(':loadCodeAssist')) {
      const ineligibleTiers = verify.has(email) ? [{ reasonCode: 'VALIDATION_REQUIRED', tierId: 'free-tier', validationUrl: `https://accounts.google.com/verify?u=${email}` }] : [];
      return json(200, { currentTier: { id: 'standard-tier', name: 'Antigravity' }, paidTier: { name: tiers[email]?.paidTier || 'Google AI Pro' }, cloudaicompanionProject: 'aicode-consumers', ineligibleTiers });
    }
    if (url.endsWith(':fetchAvailableModels')) {
      const disabled = tiers[email]?.disabled || [];
      const models = {};
      for (const id of ['gemini-x', 'gemini-4-neon-xhigh', 'gemini-4-hydrogen-high']) {
        if (disabled.includes(id)) models[`${id}-disabled`] = { displayName: id, disabled: true };
        else models[id] = { displayName: id };
      }
      return json(200, { models });
    }
    if (url.endsWith(':retrieveUserQuotaSummary')) {
      // 2026-11-22 实测：新加入的号返回 403 PERMISSION_DENIED「Verify your account to continue.」
      if (verify.has(email)) return json(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Verify your account to continue.' } });
      // 重置时间相对当前时刻：写死的时间一过，「用尽」快照会被当成已重置（测试会随时钟失效）
      const hour = 3600_000;
      return json(200, summaryDoc({ reset5h: new Date(Date.now() + hour).toISOString(), resetWeekly: new Date(Date.now() + 5 * 24 * hour).toISOString(), ...(quotas[email] || {}) }));
    }
    return json(404, { error: { message: 'not found' } });
  };
  return { fetchImpl, calls };
}
