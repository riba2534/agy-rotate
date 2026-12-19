import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { accountStatus, chooseAccountForAgent, DEFAULT_CONFIG, sessionConfig } from './core.js';
import { runAcp } from './acp-proxy.js';
import { setModelPool } from './model-pool.js';
import { Rotator } from './service.js';
import { Store } from './store.js';
import { fakeGoogle, tempPaths, tokenFileFor } from './testdata.js';

process.env.AGY_ROTATE_CLIENT_SECRET = 'test-secret';
const carbon = 'gemini-4-carbon-high';
const neon = 'gemini-4-neon-high';
const now = Date.now();
const future = new Date(now + 3600_000).toISOString();
const accounts = ['a@x', 'b@x', 'c@x', 'd@x', 'e@x'];
const quota = remaining => ({ checkedAt: new Date().toISOString(), groups: { gemini: { fiveHour: { remaining, resetAt: future }, weekly: { remaining: 1, resetAt: future } } } });

async function fixture({ active = 'a@x', quotas = {}, modelPoolModel = '', withAgent = false } = {}) {
  const paths = tempPaths();
  const store = new Store(paths);
  const google = fakeGoogle({ quotas });
  const rotator = new Rotator({ store, fetchImpl: google.fetchImpl });
  for (const email of accounts) store.saveAccount({ email, addedAt: new Date(now - 86400_000).toISOString(), tokenFile: tokenFileFor(email) });
  store.writeConfig({ modelPoolModel });
  const hash = store.writeTokenFile(tokenFileFor(active));
  await store.updateState(s => {
    s.active = active;
    s.tokenFileHash = hash;
    s.tokenFileMissing = false;
    if (withAgent) s.agents = { prior: { email: 'a@x', pid: 0 } };
    for (const email of accounts) {
      s.meta[email] = { project: 'fixture', assistCheckedAt: new Date().toISOString(), models: { enabled: [carbon, neon], disabled: [], checkedAt: new Date().toISOString() } };
      s.quota[email] = quota(email === 'd@x' ? 0.9 : 0.8);
    }
  });
  return { paths, store, rotator, google };
}

test('模型池只接纳明确支持模型的账号，未知或刷新失败时不入池', () => {
  const cfg = { ...DEFAULT_CONFIG, modelPoolModel: carbon };
  const account = { email: 'a@x' };
  assert.equal(accountStatus({ account, cfg, meta: { models: { enabled: [carbon], disabled: [] } }, quota: quota(1) }).usable, true);
  for (const models of [undefined, { enabled: [], disabled: [carbon] }, { enabled: [carbon], error: 'offline' }]) {
    assert.equal(accountStatus({ account, cfg, meta: { models }, quota: quota(1) }).reason, 'model-pool');
  }
  assert.equal(accountStatus({ account, cfg: DEFAULT_CONFIG, meta: {}, quota: quota(1) }).usable, true);
});

test('已有会话按自己的模型筛选，不因切换到其他模型池而判定账号不可用', () => {
  const cfg = { ...DEFAULT_CONFIG, modelPoolModel: carbon };
  assert.equal(sessionConfig(cfg, { model: 'gemini-3.8-flash-high' }).modelPoolModel, '');
  assert.equal(sessionConfig(cfg, {}).modelPoolModel, '');
  assert.equal(sessionConfig(cfg, { model: 'gemini-4-carbon-xhigh' }).modelPoolModel, carbon);
});

test('use carbon 更新模型池并选择支持的账号，不改绑既有会话；use all 解除限制', async () => {
  const { store, rotator } = await fixture({ withAgent: true });
  const readCatalog = async email => {
    if (email === 'e@x') throw new Error('offline');
    return { enabled: ['c@x', 'd@x'].includes(email) ? [carbon, neon] : ['gemini-4-hydrogen-high'], disabled: ['a@x', 'b@x'].includes(email) ? [carbon] : [] };
  };
  const result = await setModelPool('carbon', { rotator, readCatalog, delay: async () => {} });
  assert.deepEqual(result.eligible, ['c@x', 'd@x']);
  assert.deepEqual(result.unconfirmed, ['e@x']);
  assert.ok(['c@x', 'd@x'].includes(result.active));
  assert.equal(store.readConfig().modelPoolModel, carbon);
  assert.equal(store.readState().agents.prior.email, 'a@x');
  assert.equal(JSON.parse(fs.readFileSync(store.paths.tokenFile, 'utf8')).id_token_email, result.active);
  assert.equal(store.readState().meta['e@x'].models.error, 'model-pool-catalog-unavailable');
  await setModelPool('all', { rotator });
  assert.equal(store.readConfig().modelPoolModel, '');
  assert.equal(store.readState().active, result.active);
});

test('没有支持目标模型的账号时保持原有当前账号和模式', async () => {
  const { store, rotator } = await fixture();
  await assert.rejects(setModelPool('carbon', { rotator, readCatalog: async () => ({ enabled: [], disabled: [carbon] }), delay: async () => {} }), /没有确认支持/);
  assert.equal(store.readState().active, 'a@x');
  assert.equal(store.readConfig().modelPoolModel, '');
  assert.equal(JSON.parse(fs.readFileSync(store.paths.tokenFile, 'utf8')).id_token_email, 'a@x');
});

test('选择 Neon 模型池并恢复缺失的当前凭证', async () => {
  const { store, rotator } = await fixture({ active: 'c@x' });
  fs.unlinkSync(store.paths.tokenFile);
  const result = await setModelPool('neon', { rotator, readCatalog: async email => ({ enabled: email === 'c@x' ? [neon] : [], disabled: [] }), delay: async () => {} });
  assert.equal(result.active, 'c@x');
  assert.equal(store.readConfig().modelPoolModel, neon);
  assert.equal(store.readTokenFile().email, 'c@x');
});

test('查询期间模型池被其他命令修改时不覆盖新设置或切换账号', async () => {
  const { store, rotator } = await fixture();
  let changed = false;
  const readCatalog = async email => {
    if (!changed) { store.writeConfig({ modelPoolModel: neon }); changed = true; }
    return { enabled: email === 'c@x' ? [carbon] : [], disabled: [] };
  };
  await assert.rejects(setModelPool('carbon', { rotator, readCatalog, delay: async () => {} }), /模型池发生变化/);
  assert.equal(store.readConfig().modelPoolModel, neon);
  assert.equal(store.readState().active, 'a@x');
  assert.equal(store.readTokenFile().email, 'a@x');
});

test('支持模型的 Starter 账号仍遵守上游 Starter 调度开关', async () => {
  const { store, rotator } = await fixture();
  await store.updateState(s => { s.meta['c@x'].paidTier = 'Antigravity Starter Quota'; });
  const readCatalog = async email => ({ enabled: email === 'c@x' ? [carbon] : [], disabled: [] });
  await assert.rejects(setModelPool('carbon', { rotator, readCatalog, delay: async () => {} }), /暂无可用额度/);
  assert.equal(store.readConfig().modelPoolModel, '');
  assert.equal(store.readState().active, 'a@x');
});

test('自动轮换排除不支持或未确认模型的账号，只选模型池内的可用账号', async () => {
  const { store, rotator } = await fixture({ active: 'c@x', modelPoolModel: carbon, quotas: { 'c@x': { gemini5h: 0 } } });
  await store.updateState(s => {
    s.meta['a@x'].models = { enabled: [], disabled: [carbon] };
    s.meta['b@x'].models = { enabled: [], disabled: [carbon] };
    delete s.meta['e@x'].models;
    s.quota['a@x'] = quota(1);
    s.quota['b@x'] = quota(1);
    s.quota['d@x'] = quota(0.8);
    s.quota['e@x'] = quota(1);
  });
  const result = await rotator.tick();
  assert.equal(result.action, 'switch');
  assert.equal(result.to, 'd@x');
  assert.equal(JSON.parse(fs.readFileSync(store.paths.tokenFile, 'utf8')).id_token_email, 'd@x');
});

test('模型池无可用账号时不回退到不支持模型的账号', async () => {
  const { store, rotator } = await fixture({ active: 'c@x', modelPoolModel: carbon, quotas: { 'c@x': { gemini5h: 0 } } });
  await store.updateState(s => {
    s.meta['a@x'].models = { enabled: [], disabled: [carbon] };
    s.meta['b@x'].models = { enabled: [], disabled: [carbon] };
    delete s.meta['e@x'].models;
    s.quota['a@x'] = quota(1);
    s.quota['b@x'] = quota(1);
    s.quota['d@x'] = quota(0);
  });
  assert.equal((await rotator.tick()).action, 'none-available');
  const cfg = store.readConfig();
  const choice = chooseAccountForAgent({ accounts: store.listAccounts(), state: store.readState(), cfg, agentId: 'new' });
  assert.equal(choice.email, null);
  const blocked = await runAcp([], { rotator: { store, assignAgent: async () => { throw new Error('none'); } }, agyBin: '/not-used' });
  assert.equal(blocked, 1);
});

test('严格粘性模式不向新 ACP 进程分配模型池外的账号', async () => {
  const { store, rotator } = await fixture({ modelPoolModel: carbon, withAgent: true });
  store.writeConfig({ assignMode: 'spread', stickyFailover: false });
  await store.updateState(s => { s.meta['a@x'].models = { enabled: [], disabled: [carbon] }; });
  await assert.rejects(rotator.assignAgent({ agentId: 'prior', pid: 0 }), /当前模型池没有可分配的账号/);
  assert.equal(store.readState().agents.prior.email, 'a@x');
});

test('模型池自动轮换不会批量改绑已有会话', async () => {
  const { store, rotator } = await fixture({ active: 'c@x', modelPoolModel: carbon, withAgent: true, quotas: { 'c@x': { gemini5h: 0 } } });
  await store.updateState(s => { s.meta['a@x'].models = { enabled: ['gemini-3.8-flash-high'], disabled: [carbon] }; });
  const result = await rotator.tick();
  assert.equal(result.action, 'switch');
  assert.equal(store.readState().agents.prior.email, 'a@x');
});

test('终端启动默认注入模型池模型，显式模型和 models 命令保持原样', async () => {
  const { paths } = await fixture({ modelPoolModel: carbon });
  const stub = path.join(paths.root, 'fake-agy');
  fs.writeFileSync(stub, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const env = { ...process.env, AGY_ROTATE_CONFIG_DIR: paths.configDir, AGY_ROTATE_STATE_DIR: paths.stateDir, AGY_ROTATE_AGY_DIR: paths.agyDir, AGY_ROTATE_AGY_BIN: stub };
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), 'cli.js');
  const run = args => spawnSync(process.execPath, [cli, 'exec', '--', ...args], { env, encoding: 'utf8', timeout: 10000 });
  const implicit = run(['-p', 'hello']);
  assert.equal(implicit.status, 0);
  assert.deepEqual(implicit.stdout.trim().split('\n'), ['--model', carbon, '-p', 'hello']);
  const explicit = run(['--model', 'gemini-3.8-flash-high', '-p', 'hello']);
  assert.equal(explicit.status, 0);
  assert.deepEqual(explicit.stdout.trim().split('\n'), ['--model', 'gemini-3.8-flash-high', '-p', 'hello']);
  const list = run(['models']);
  assert.equal(list.status, 0);
  assert.equal(list.stdout.trim(), 'models');
});
