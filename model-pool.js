// 本机模型池：进入模式时刷新账号模型目录，后续调度使用明确支持该模型的账号。
import { Rotator } from './service.js';
import { accountStatus, parseModelAvailability, rankCandidates } from './core.js';
import * as google from './google.js';

export const MODEL_POOLS = {
  carbon: 'gemini-4-carbon-high',
  neon: 'gemini-4-neon-high',
};

async function fetchCatalog(email, rotator) {
  const state = rotator.store.readState();
  const meta = state.meta[email] || {};
  const options = { fetchImpl: rotator.fetchForAccount(email), userAgent: state.cliUserAgent || '' };
  let token = await rotator.accessToken(email);
  const call = async fn => {
    try { return await fn(token); }
    catch (error) {
      if (error.status !== 401) throw error;
      const rejectedToken = token;
      token = await rotator.accessToken(email, { forceRefresh: true, rejectedToken });
      return fn(token);
    }
  };
  const project = meta.project || (await call(t => google.loadCodeAssist(t, options))).project;
  if (!project) throw new Error('缺少账号项目');
  return parseModelAvailability(await call(t => google.availableModels(t, project, options)));
}

function withCatalogs(state, results) {
  const meta = { ...state.meta };
  for (const result of results) {
    const prior = meta[result.email] || {};
    meta[result.email] = {
      ...prior,
      models: result.ok
        ? { ...result.models, checkedAt: result.checkedAt }
        : { ...(prior.models || {}), error: 'model-pool-catalog-unavailable' },
    };
  }
  return { ...state, meta };
}

/** 选择模型池；失败时不修改现有池配置，且不改绑运行中的 ACP 会话。 */
export async function setModelPool(mode, {
  rotator = new Rotator(),
  readCatalog = fetchCatalog,
  delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) {
  const selected = String(mode || '').toLowerCase();
  const store = rotator.store;
  if (selected === 'all' || selected === 'auto') {
    await store.withLock(() => store.writeConfig({ modelPoolModel: '' }));
    return { mode: 'all', model: '', active: store.readState().active || null, eligible: [] };
  }
  const model = MODEL_POOLS[selected];
  if (!model) throw new Error('模型池仅支持 carbon、neon 或 all');
  const start = store.readState();
  const originalPool = store.readConfig().modelPoolModel;
  const original = start.active || null;
  const accounts = store.listAccounts().filter(a => !a.disabled && !start.meta[a.email]?.invalid && !start.meta[a.email]?.suspended);
  if (!accounts.length) throw new Error('没有可查询的启用账号');
  const results = [];
  for (let i = 0; i < accounts.length; i += 1) {
    const account = accounts[i];
    try {
      const models = await readCatalog(account.email, rotator);
      if (!Array.isArray(models?.enabled) || !Array.isArray(models?.disabled)) throw new Error('模型目录格式无效');
      results.push({ email: account.email, ok: true, models, checkedAt: new Date(now()).toISOString() });
    } catch {
      results.push({ email: account.email, ok: false });
    }
    // 与批量刷新一致：串行查询并抖动，避免大账号池集中打上游。
    if (i + 1 < accounts.length) await delay(1000 + Math.random() * 2000);
  }
  if (!results.some(r => r.ok && r.models.enabled.includes(model))) {
    throw new Error(`没有确认支持 ${selected} 的账号；当前模型池未更改`);
  }
  const cfg = { ...store.readConfig(), modelPoolModel: model };
  const tried = new Set();
  let target = null;
  for (;;) {
    const current = store.readState();
    if ((current.active || null) !== original) throw new Error('查询期间当前账号发生变化，请重试');
    const ranked = rankCandidates({ accounts, state: withCatalogs(current, results), cfg, now: now(), exclude: [...tried] });
    if (!ranked.length) break;
    const candidate = ranked.find(c => c.email === original) || ranked[0];
    if (candidate.status.fresh) { target = candidate.email; break; }
    tried.add(candidate.email);
    try {
      await rotator.checkAccount(candidate.email, { reason: 'model-pool-select' });
      const refreshed = store.readState();
      const match = rankCandidates({ accounts, state: withCatalogs(refreshed, results), cfg, now: now() }).find(c => c.email === candidate.email);
      if (match?.status.fresh) { target = candidate.email; break; }
    } catch { /* 下一个候选 */ }
  }
  if (!target) throw new Error(`支持 ${selected} 的账号暂无可用额度或无法确认额度；当前模型池未更改`);
  const beforeActivate = store.readState();
  if ((beforeActivate.active || null) !== original) throw new Error('选择期间当前账号发生变化，请重试');
  if (store.readConfig().modelPoolModel !== originalPool) throw new Error('选择期间模型池发生变化，请重试');
  const currentFile = store.readTokenFile();
  const needsActivation = target !== original || !currentFile.exists || currentFile.email !== target;
  let activated = false;
  try {
    if (needsActivation) {
      await rotator.activate(target, { reason: `选择 ${selected} 模型池`, rebindAgents: false });
      activated = true;
    }
    await store.withLock(() => {
      const current = store.readState();
      if (current.active !== target) throw new Error('设置期间当前账号发生变化，请重试');
      const currentConfig = store.readConfig();
      if (currentConfig.modelPoolModel !== originalPool) throw new Error('设置期间模型池发生变化，请重试');
      const updated = withCatalogs(current, results);
      const targetAccount = store.getAccount(target);
      const targetStatus = targetAccount && accountStatus({ account: targetAccount, meta: updated.meta[target], quota: updated.quota[target], cfg: { ...currentConfig, modelPoolModel: model }, now: now() });
      const tokenFile = store.readTokenFile();
      if (!targetStatus?.usable || !targetStatus.fresh || !tokenFile.exists || tokenFile.email !== target) {
        throw new Error('设置期间候选账号或凭证发生变化，请重试');
      }
      store.writeState(updated);
      store.writeConfig({ modelPoolModel: model });
      try { store.event('model-pool', `已选择 ${selected} 模型池`, { model, email: target }); } catch { /* 不影响设置 */ }
    });
  } catch (error) {
    if (activated && original && target !== original && store.readState().active === target && store.readConfig().modelPoolModel === originalPool) {
      try { await rotator.activate(original, { reason: '模型池设置失败回滚', rebindAgents: false }); } catch { /* 向调用者报告失败 */ }
    }
    throw error;
  }
  return {
    mode: selected,
    model,
    active: target,
    eligible: results.filter(r => r.ok && r.models.enabled.includes(model)).map(r => r.email),
    unconfirmed: results.filter(r => !r.ok).map(r => r.email),
  };
}
