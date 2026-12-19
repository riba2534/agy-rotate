import assert from 'node:assert/strict';
import test from 'node:test';
import { summaryDoc } from './testdata.js';
import { activeCooldownOf, applyFailureToMeta, applySuccessToMeta, accountStatus, chooseAccountForAgent, classifyTokenFile, isModelNotFoundMessage, isQuotaMessage, isTransientMessage, modelUnavailable, parseModelAvailability, quotaShape, resumeBlocked, groupStatus, normalizeConfig, parseModelsCatalog, parseQuotaSummary, projectedGroups, rankCandidates, rotationBlocked, sessionConfig, updateBurn } from './core.js';

const NOW = Date.parse('2026-11-22T08:00:00Z');
const cfg = normalizeConfig({});

test('parseQuotaSummary 按组和窗口拆分', () => {
  const groups = parseQuotaSummary(summaryDoc());
  assert.deepEqual(Object.keys(groups).sort(), ['argon', 'gemini', 'partner']);
  assert.equal(groups.gemini.fiveHour.remaining, 0.9);
  assert.equal(groups.gemini.weekly.resetAt, '2026-11-28T11:16:14.000Z');
  assert.equal(groups.partner.fiveHour.remaining, 1);
  assert.equal(groups.argon.weekly.remaining, 1);
  assert.equal(groups.argon.fiveHour, undefined);
});

test('parseModelsCatalog 取同组最紧的模型', () => {
  const groups = parseModelsCatalog({ models: {
    'gemini-4-neon-high': { quotaInfo: { remainingFraction: 0.5, resetTime: '2026-11-22T09:00:00Z' } },
    'gemini-3.8-flash-low': { quotaInfo: { remainingFraction: 0.2, resetTime: '2026-11-22T10:00:00Z' } },
    'claude-opus-5-5-high': { quotaInfo: { isExhausted: true, resetTime: '2026-11-22T11:00:00Z' } },
    'tab_flash_lite_preview': { quotaInfo: { remainingFraction: 1 } },
  } });
  assert.equal(groups.gemini.fiveHour.remaining, 0.2);
  assert.equal(groups.gemini.fiveHour.resetAt, '2026-11-22T10:00:00.000Z');
  assert.equal(groups.partner.fiveHour.remaining, 0);
});

test('groupStatus：用尽取最晚重置时间；已过重置时间的用尽快照不算', () => {
  const groups = parseQuotaSummary(summaryDoc({ gemini5h: 0, geminiWeekly: 0.01 }));
  const s = groupStatus(groups.gemini, 0.03, NOW);
  assert.equal(s.exhausted, true);
  assert.equal(s.availableAt, Date.parse('2026-11-28T11:16:14Z'));
  const stale = parseQuotaSummary(summaryDoc({ gemini5h: 0, reset5h: '2026-11-22T07:00:00Z' }));
  assert.equal(groupStatus(stale.gemini, 0.03, NOW).exhausted, false);
});

test('accountStatus：只看配置里的组', () => {
  const quota = { checkedAt: new Date(NOW).toISOString(), groups: parseQuotaSummary(summaryDoc({ gemini5h: 0.01 })) };
  const account = { email: 'a@x' };
  assert.equal(accountStatus({ account, quota, cfg, now: NOW }).reason, 'exhausted');
  assert.equal(accountStatus({ account, quota, cfg: normalizeConfig({ groups: ['partner'] }), now: NOW }).reason, 'ok');
  assert.equal(accountStatus({ account: { ...account, disabled: true }, quota, cfg, now: NOW }).reason, 'disabled');
  assert.equal(accountStatus({ account, meta: { invalid: { at: 'x' } }, quota, cfg, now: NOW }).reason, 'invalid');
  assert.equal(accountStatus({ account, cfg, now: NOW }).reason, 'unknown');
  const old = { ...quota, checkedAt: new Date(NOW - 3 * 3600_000).toISOString(), groups: parseQuotaSummary(summaryDoc()) };
  assert.equal(accountStatus({ account, quota: old, cfg, now: NOW }).reason, 'stale');
});

test('rankCandidates：新鲜可用优先、剩余多优先、排除用尽', () => {
  const fresh = new Date(NOW).toISOString();
  const state = {
    quota: {
      'a@x': { checkedAt: fresh, groups: parseQuotaSummary(summaryDoc({ gemini5h: 0.3, geminiWeekly: 0.3 })) },
      'b@x': { checkedAt: fresh, groups: parseQuotaSummary(summaryDoc({ gemini5h: 0.9, geminiWeekly: 0.9 })) },
      'c@x': { checkedAt: fresh, groups: parseQuotaSummary(summaryDoc({ gemini5h: 0 })) },
    },
    meta: {},
  };
  const accounts = ['a@x', 'b@x', 'c@x', 'd@x'].map(email => ({ email }));
  const ranked = rankCandidates({ accounts, state, cfg, now: NOW }).map(c => c.email);
  assert.deepEqual(ranked, ['b@x', 'a@x', 'd@x']);
});

test('rotationBlocked：开关、login、间隔、每日上限', () => {
  const at = m => new Date(NOW - m * 60_000).toISOString();
  assert.equal(rotationBlocked({ switches: [] }, cfg, NOW), null);
  assert.match(rotationBlocked({ switches: [] }, normalizeConfig({ autoRotate: false }), NOW), /关闭/);
  assert.match(rotationBlocked({ switches: [], login: { since: at(1) } }, cfg, NOW), /login/);
  assert.equal(rotationBlocked({ switches: [], login: { since: at(60) } }, cfg, NOW), null);
  assert.match(rotationBlocked({ switches: [{ at: at(1), auto: true }] }, cfg, NOW), /不足/);
  assert.equal(rotationBlocked({ switches: [{ at: at(1), auto: false }] }, cfg, NOW), null);
  const many = Array.from({ length: 8 }, (_, i) => ({ at: at(30 + i * 10), auto: true }));
  assert.match(rotationBlocked({ switches: many }, cfg, NOW), /上限/);
});

test('classifyTokenFile', () => {
  assert.equal(classifyTokenFile({ fileEmail: 'n@x', fileRefresh: 'r', vaultRefresh: undefined, active: 'a@x' }), 'new-account');
  assert.equal(classifyTokenFile({ fileEmail: 'a@x', fileRefresh: 'r2', vaultRefresh: 'r1', active: 'a@x' }), 'relogin');
  assert.equal(classifyTokenFile({ fileEmail: 'a@x', fileRefresh: 'r1', vaultRefresh: 'r1', active: 'a@x' }), 'sync');
  assert.equal(classifyTokenFile({ fileEmail: 'b@x', fileRefresh: 'r1', vaultRefresh: 'r1', active: 'a@x' }), 'writeback');
  assert.equal(classifyTokenFile({ fileEmail: 'b@x', fileRefresh: 'r1', vaultRefresh: 'r1', active: null }), 'sync');
});

test('chooseAccountForAgent：粘性、fill、spread、无可用', () => {
  const fresh = new Date(NOW).toISOString();
  const q = (g5, gw = 0.9) => ({ checkedAt: fresh, groups: parseQuotaSummary(summaryDoc({ gemini5h: g5, geminiWeekly: gw })) });
  const accounts = ['a@x', 'b@x', 'c@x'].map(email => ({ email }));
  const base = { active: 'a@x', meta: {}, quota: { 'a@x': q(0.5), 'b@x': q(0.9), 'c@x': q(0.7) }, agents: {} };
  // fill：新会话用当前账号
  assert.equal(chooseAccountForAgent({ accounts, state: base, cfg, now: NOW, agentId: 'n1' }).email, 'a@x');
  // fill：已有旧绑定但全局当前账号已切到可用新号 → 自动跟进当前账号；手动 pinned 或 spread 模式保留粘性
  const oldBound = { ...base, agents: { s1: { email: 'c@x' } } };
  assert.deepEqual(chooseAccountForAgent({ accounts, state: oldBound, cfg, now: NOW, agentId: 's1' }), { email: 'a@x', reason: 'fill-active', usable: true });
  const pinnedBound = { ...base, agents: { s1: { email: 'c@x', pinned: true } } };
  assert.deepEqual(chooseAccountForAgent({ accounts, state: pinnedBound, cfg, now: NOW, agentId: 's1' }), { email: 'c@x', reason: 'sticky', usable: true });
  const spreadCfg = normalizeConfig({ assignMode: 'spread', spreadMaxAccounts: 2 });
  assert.deepEqual(chooseAccountForAgent({ accounts, state: oldBound, cfg: spreadCfg, now: NOW, agentId: 's1' }), { email: 'c@x', reason: 'sticky', usable: true });
  // 当前账号用尽 → fill 选剩余最多的
  const aOut = { ...base, quota: { ...base.quota, 'a@x': q(0) } };
  assert.equal(chooseAccountForAgent({ accounts, state: aOut, cfg, now: NOW, agentId: 'n2' }).email, 'b@x');
  // 绑定的账号用尽 → 换
  assert.equal(chooseAccountForAgent({ accounts, state: { ...aOut, agents: { s2: { email: 'a@x' } } }, cfg, now: NOW, agentId: 's2' }).reason, 'fill-next');
  // spread：分给在用会话少的，最多同时 2 个账号
  const spread = normalizeConfig({ assignMode: 'spread', spreadMaxAccounts: 2 });
  assert.equal(chooseAccountForAgent({ accounts, state: base, cfg: spread, now: NOW, agentId: 'n3', liveCounts: { 'a@x': 2, 'b@x': 1 } }).email, 'b@x');
  assert.equal(chooseAccountForAgent({ accounts, state: base, cfg: spread, now: NOW, agentId: 'n4', liveCounts: { 'a@x': 1 } }).email, 'b@x', '没到上限时可以启用新账号');
  assert.equal(chooseAccountForAgent({ accounts, state: base, cfg: normalizeConfig({ assignMode: 'spread', spreadMaxAccounts: 1 }), now: NOW, agentId: 'n5', liveCounts: { 'a@x': 3 } }).email, 'a@x', '到上限只在在用账号里分');
  // 全部用尽：仍给一个账号让 agy 能起来，但标记不可用
  const allOut = { ...base, quota: { 'a@x': q(0), 'b@x': q(0), 'c@x': q(0) } };
  assert.deepEqual(chooseAccountForAgent({ accounts, state: allOut, cfg, now: NOW, agentId: 'n6' }), { email: 'a@x', reason: 'none-usable', usable: false });
});

test('resumeBlocked：间隔与每日上限', () => {
  const at = m => new Date(NOW - m * 60_000).toISOString();
  assert.equal(resumeBlocked({ resumes: [] }, cfg, NOW), null);
  assert.match(resumeBlocked({ resumes: [at(1)] }, cfg, NOW), /不足/);
  assert.match(resumeBlocked({ resumes: Array.from({ length: 6 }, (_, i) => at(10 + i * 30)) }, cfg, NOW), /上限/);
  assert.match(resumeBlocked({}, normalizeConfig({ autoResume: false }), NOW), /关闭/);
});

test('sessionConfig：只看会话模型所属的额度组；agy 报过额度错误时阈值放宽到 10%', async () => {
  const { sessionConfig, modelGroup, accountStatus, normalizeConfig } = await import('./core.js');
  assert.equal(modelGroup('gemini-4-neon-low'), 'gemini');
  assert.equal(modelGroup('claude-sonnet-5-5'), 'partner');
  assert.equal(modelGroup('gpt-oss-120b'), 'partner');
  assert.equal(modelGroup('gemini-argon-x'), 'argon');
  assert.equal(modelGroup(''), '');
  const cfg = normalizeConfig({ groups: ['gemini'] });
  const later = new Date(Date.now() + 3600_000).toISOString();
  const quota = { checkedAt: new Date().toISOString(), groups: { gemini: { fiveHour: { remaining: 0.06, resetAt: later } }, partner: { fiveHour: { remaining: 0, resetAt: later } } } };
  const status = c => accountStatus({ account: { email: 'a@x' }, quota, cfg: c, now: Date.now() }).reason;
  assert.equal(status(sessionConfig(cfg, {})), 'ok', '设置里只判 Gemini，6% 还可用');
  assert.equal(status(sessionConfig(cfg, { model: 'claude-sonnet-5-5' })), 'exhausted', 'Claude 会话看 partner 组');
  assert.equal(status(sessionConfig(cfg, { model: 'gemini-4-neon-low', quotaHint: true })), 'exhausted', 'agy 已报额度错误：6% ≤ 10% 视为用尽');
  assert.equal(sessionConfig(cfg, { model: 'unknown-model' }).groups.join(), 'gemini', '认不出的模型沿用设置');
});

test('isTransientMessage 与 isQuotaMessage：覆盖网络/5xx/401，不误伤额度或 4xx 永久错误', () => {
  for (const s of [
    '⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.',
    '⚠ There was a network issue connecting to the server, please try again.',
    '⚠ INTERNAL (code 500): Internal error encountered.',
    '⚠ (code 502): Bad Gateway',
    '⚠ UNAVAILABLE (code 503): The service is currently unavailable.',
    '⚠ DEADLINE_EXCEEDED (code 504): Deadline exceeded.',
    '⚠ The model is overloaded. Please try again later.',
    '⚠ read tcp: connection reset by peer',
    '⚠ request timed out (ETIMEDOUT)',
    '⚠ agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": Bad Gateway',
    '⚠ request failed: stream idle timeout (10m0s): context deadline exceeded',
    '⚠ Post "https://daily-cloudcode-pa.googleapis.com": unexpected EOF',
    '⚠ Post "https://daily-cloudcode-pa.googleapis.com": EOF',
    '⚠ net/http: TLS handshake timeout',
    '⚠ dial tcp: lookup daily-cloudcode-pa.googleapis.com: no such host',
    '⚠ read udp 198.51.100.14:16001: i/o timeout',
    '⚠ write tcp: broken pipe',
  ]) {
    assert.equal(isTransientMessage(s), true, `应判为临时错误：${s}`);
  }
  for (const s of [
    '⚠ RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model.',
    '⚠ Individual quota reached. Please upgrade your subscription to increase your limits.',
    '⚠ FAILED_PRECONDITION (code 400): User location is not supported.',
    '⚠ INVALID_ARGUMENT (code 400): bad request',
    '⚠ PERMISSION_DENIED (code 403): forbidden',
    '正常回复内容',
    '讨论了一下 EOF 字符的处理方式',
  ]) {
    assert.equal(isTransientMessage(s), false, `不应判为临时错误：${s}`);
  }
  assert.equal(isQuotaMessage('⚠ Individual quota reached. Resets in 1h.'), true);
  assert.equal(isQuotaMessage('⚠ RESOURCE_EXHAUSTED (code 429)'), true);
});

test('summarizeError 与 isRegionMessage：提炼 Go HTTP 报错真实原因，识别地区限制', async () => {
  const { summarizeError, isRegionMessage } = await import('./core.js');
  const bg = '⚠ agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": Bad Gateway';
  assert.equal(summarizeError(bg, 90), 'Bad Gateway (daily-cloudcode-pa.googleapis.com)');
  const eof = '⚠ agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": unexpected EOF';
  assert.equal(summarizeError(eof, 90), 'unexpected EOF (daily-cloudcode-pa.googleapis.com)');
  assert.equal(summarizeError('⚠ There was a network issue connecting to the server.', 30).length <= 30, true);
  assert.equal(isRegionMessage('⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.'), true);
  assert.equal(isRegionMessage('⚠ Bad Gateway'), false);
});

test('模型目录：套餐降级后被禁用的模型让账号对该会话不可用，其他模型不受影响', () => {
  // 2026-11-26 实测 Starter Quota 账号的目录（节选）
  const models = parseModelAvailability({ models: {
    'gemini-4-neon-disabled': { displayName: 'Gemini 4 Neon', disabled: true },
    'gemini-4-hydrogen-xhigh': {},
    'gemini-4-hydrogen-low': {},
  } });
  assert.deepEqual(models, { enabled: ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-xhigh'], disabled: ['gemini-4-neon'] });
  assert.equal(modelUnavailable(models, 'gemini-4-neon-xhigh'), true);
  assert.equal(modelUnavailable(models, 'Gemini-4-Neon'), true);
  assert.equal(modelUnavailable(models, 'gemini-4-hydrogen-xhigh'), false);
  assert.equal(modelUnavailable(models, 'gemini-4-neonx'), false, '只按「<base>」或「<base>-档位」匹配');
  assert.equal(modelUnavailable(undefined, 'gemini-4-neon-xhigh'), false, '目录未知当作可用');
  assert.equal(modelUnavailable({ enabled: ['gemini-4-neon-xhigh'], disabled: ['gemini-4-neon'] }, 'gemini-4-neon-xhigh'), false, '有同名可用档位就不算禁用');

  const meta = { models, paidTier: 'Antigravity Starter Quota' };
  const quota = { checkedAt: new Date(NOW).toISOString(), groups: parseQuotaSummary(summaryDoc()) };
  assert.equal(accountStatus({ account: { email: 'a@x' }, meta, quota, cfg, now: NOW }).reason, 'starter', 'Starter 套餐默认不参与调度');
  const all = normalizeConfig({ scheduleStarter: true });
  const st = accountStatus({ account: { email: 'a@x' }, meta, quota, cfg: sessionConfig(all, { model: 'gemini-4-neon-xhigh' }), now: NOW });
  assert.deepEqual([st.usable, st.reason, st.detail], [false, 'model', 'Antigravity Starter Quota']);
  assert.equal(accountStatus({ account: { email: 'a@x' }, meta, quota, cfg: sessionConfig(all, { model: 'gemini-4-hydrogen-xhigh' }), now: NOW }).usable, true);
  assert.equal(accountStatus({ account: { email: 'a@x' }, meta, quota, cfg: all, now: NOW }).usable, true, '不带模型的账号级判定不受影响');
});

test('isModelNotFoundMessage 与 quotaShape', () => {
  assert.ok(isModelNotFoundMessage('⚠ NOT_FOUND (code 404): Requested entity was not found.'));
  assert.ok(!isModelNotFoundMessage('⚠ RESOURCE_EXHAUSTED (code 429): quota'));
  assert.ok(!isTransientMessage('⚠ NOT_FOUND (code 404): Requested entity was not found.'), '404 不当作临时错误反复重试');
  assert.equal(quotaShape(parseQuotaSummary(summaryDoc())), 'argon:weekly;gemini:fiveHour,weekly;partner:fiveHour,weekly');
  assert.equal(quotaShape(parseQuotaSummary(summaryDoc({ drop5h: true }))), 'argon:weekly;gemini:weekly;partner:fiveHour,weekly');
});

test('额度硬限流（Resets in …）：心跳成功只清 groupCooldowns，quotaHolds 保留到推理成功或到期', () => {
  const failure = { kind: 'quota_exhausted', scope: 'group', status: 429, retryHintMs: 3 * 3600_000, detail: '⚠ Individual quota reached. Resets in 3h0m0s.' };
  const { meta } = applyFailureToMeta({ email: 'a@x', meta: {}, failure, group: 'gemini', cfg, now: NOW });
  assert.ok(meta.quotaHolds.gemini.until);
  // 旧版中间层收到心跳 200：只删 groupCooldowns（模拟旧代码），硬限流仍生效
  const afterHeartbeat = applySuccessToMeta({ meta, group: 'gemini', now: NOW + 60_000 }).meta;
  assert.equal(afterHeartbeat.groupCooldowns.gemini, undefined);
  assert.ok(activeCooldownOf(afterHeartbeat, ['gemini'], NOW + 60_000), '硬限流仍在');
  // 额度汇总显示接近满额也不算可用
  const quota = { checkedAt: new Date(NOW).toISOString(), groups: parseQuotaSummary(summaryDoc({ gemini5h: 0.96, geminiWeekly: 0.98 })) };
  assert.equal(accountStatus({ account: { email: 'a@x' }, meta: afterHeartbeat, quota, cfg, now: NOW + 60_000 }).reason, 'cooling');
  // 推理真的成功了才解除
  const afterInference = applySuccessToMeta({ meta: afterHeartbeat, group: 'gemini', now: NOW + 120_000, inference: true }).meta;
  assert.equal(afterInference.quotaHolds.gemini, undefined);
  assert.equal(activeCooldownOf(afterInference, ['gemini'], NOW + 120_000), null);
  // 没有恢复时间的普通 429 不记硬限流
  const plain = applyFailureToMeta({ email: 'a@x', meta: {}, failure: { ...failure, retryHintMs: 0 }, group: 'gemini', cfg, now: NOW }).meta;
  assert.equal(plain.quotaHolds, undefined);
});

test('消耗速度：用 5 分钟窗口里最早一次读数算、跨度不足 3 分钟按 3 分钟，单次跳变不会在还剩六成时判到线；窗口重置不算；正在服务的账号按速度提前判到线', () => {
  const reset = new Date(NOW + 3 * 3600_000).toISOString();
  const weeklyReset = new Date(NOW + 5 * 86400_000).toISOString();
  const q = (rem, at, extra = {}) => ({ checkedAt: new Date(at).toISOString(), source: 'summary', groups: { gemini: { fiveHour: { remaining: rem, resetAt: extra.reset || reset }, weekly: { remaining: 0.8, resetAt: weeklyReset } } }, ...(extra.burn ? { burn: extra.burn } : {}), ...(extra.samples ? { samples: extra.samples } : {}) });
  const r1 = updateBurn(q(0.30, NOW - 60_000), q(0.25, NOW), NOW);
  assert.equal(r1.burn.gemini.fiveHour.perMin, 0.016667, '1 分钟掉 5% 按 3 分钟摊');
  assert.equal(r1.burn.gemini.weekly, undefined, '没掉的窗口不记');
  const r2 = updateBurn(q(0.25, NOW, { samples: r1.samples }), q(0.20, NOW + 120_000), NOW + 120_000);
  assert.equal(r2.burn.gemini.fiveHour.perMin, 0.033333, '从窗口里最早的读数（3 分钟前 30%）算');
  const r3 = updateBurn(q(0.20, NOW + 120_000, { samples: r2.samples }), q(0.19, NOW + 7 * 60_000), NOW + 7 * 60_000);
  assert.equal(r3.burn.gemini.fiveHour.perMin, 0.002, '超过 5 分钟的读数丢掉');
  assert.deepEqual(updateBurn(q(0.25, NOW), q(1, NOW + 60_000, { reset: new Date(NOW + 5 * 3600_000).toISOString() }), NOW + 60_000).burn, {}, '窗口重置不算');
  // 2026-11-27 实测：换过去第一分钟从 100% 跳到 66%，原来按每分钟 34% 外推，在还剩 66% 时就判到线、来回换号
  const busy = { lastServedAt: new Date(NOW - 30_000).toISOString() };
  const jump = updateBurn(q(1, NOW - 60_000), q(0.66, NOW), NOW);
  assert.equal(accountStatus({ account: { email: 'a@x' }, meta: busy, quota: { ...q(0.66, NOW), burn: jump.burn }, cfg, now: NOW + 5_000 }).usable, true);

  const quota = q(0.08, NOW, { burn: { gemini: { fiveHour: { perMin: 0.05, at: new Date(NOW).toISOString() } } } });
  const st = accountStatus({ account: { email: 'a@x' }, meta: busy, quota, cfg, now: NOW + 10_000 });
  assert.deepEqual([st.usable, st.reason, st.projected], [false, 'exhausted', true], '读数 8%，但下次读数前会掉到 2% 以下');
  const idle = { lastServedAt: new Date(NOW - 10 * 60_000).toISOString() };
  assert.equal(accountStatus({ account: { email: 'a@x' }, meta: idle, quota, cfg, now: NOW + 10_000 }).usable, true, '闲置账号不外推');
  const slow = q(0.08, NOW, { burn: { gemini: { fiveHour: { perMin: 0.005, at: new Date(NOW).toISOString() } } } });
  assert.equal(accountStatus({ account: { email: 'a@x' }, meta: busy, quota: slow, cfg, now: NOW + 10_000 }).usable, true, '慢速消耗不提前停');
  // 读数很旧时最多外推 10 分钟
  const old = q(0.5, NOW - 3600_000, { burn: { gemini: { fiveHour: { perMin: 0.01, at: new Date(NOW - 3600_000).toISOString() } } } });
  assert.equal(projectedGroups(old, busy, cfg, NOW).gemini.fiveHour.remaining, 0.4);
});

test('applySuccessToMeta：推理成功记 lastServedAt（判断账号是否正在服务），额度巡检不记', () => {
  assert.equal(applySuccessToMeta({ meta: {}, now: NOW }).meta.lastServedAt, undefined);
  const r = applySuccessToMeta({ meta: {}, group: 'gemini', now: NOW, inference: true });
  assert.equal(r.meta.lastServedAt, new Date(NOW).toISOString());
  assert.equal(applySuccessToMeta({ meta: r.meta, group: 'gemini', now: NOW + 10_000, inference: true }).changed, false, '一分钟内不重复写盘');
});
