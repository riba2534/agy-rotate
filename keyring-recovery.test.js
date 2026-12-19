import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { findKeyringRefresh, restoreAfterKeyringRefresh } from './keyring-recovery.js';
import { createDaemon } from './server.js';
import { Rotator } from './service.js';
import { Store } from './store.js';
import { fakeGoogle, tempPaths, tokenFileFor } from './testdata.js';

process.env.AGY_ROTATE_CLIENT_SECRET = 'test-secret';

function glog(at, text) {
  const d = new Date(at), n = v => String(v).padStart(2, '0');
  return `I${n(d.getMonth() + 1)}${n(d.getDate())} ${n(d.getHours())}:${n(d.getMinutes())}:${n(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}000 1 ${text}\n`;
}

async function fixture(t) {
  const paths = tempPaths();
  t.after(() => fs.rmSync(paths.root, { recursive: true, force: true }));
  const store = new Store(paths), google = fakeGoogle(), rotator = new Rotator({ store, fetchImpl: google.fetchImpl });
  store.writeTokenFile(tokenFileFor('a@x'));
  await rotator.syncTokenFile();
  store.writeConfig({ keyringRefreshRecovery: true });
  const file = store.readTokenFile(), state = store.readState();
  return { paths, store, google, observed: { active: state.active, hash: file.hash, at: Date.now() - 500 } };
}

test('仅接受文件观察之后、来自未强制文件存储进程的近期刷新信号', async t => {
  const { paths, observed } = await fixture(t), now = Date.now();
  const log = path.join(paths.agyLogDir, 'cli-test.log');
  const find = verifyProcess => findKeyringRefresh({ logDir: paths.agyLogDir, historyFile: path.join(paths.agyDir, 'history.jsonl'), observedAt: observed.at, now, platform: 'darwin', verifyProcess });
  fs.writeFileSync(log, glog(now - 200, 'browser.go:265] token refreshed, new expiry=fixture'));
  assert.ok(find(() => true)?.id);
  assert.equal(find(() => false), null);
  assert.equal(findKeyringRefresh({ logDir: paths.agyLogDir, observedAt: now - 20_000, now, platform: 'darwin', verifyProcess: () => true }), null);
  fs.writeFileSync(log, glog(now - 400, 'composite_token_storage.go:207] Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set') + glog(now - 200, 'browser.go:265] token refreshed, new expiry=fixture'));
  assert.equal(find(() => true), null);
});

test('近期登出记录阻止自动恢复，即使也有刷新信号', async t => {
  const { paths, observed } = await fixture(t), now = Date.now();
  fs.writeFileSync(path.join(paths.agyLogDir, 'cli-test.log'), glog(now - 200, 'browser.go:265] token refreshed, new expiry=fixture'));
  fs.writeFileSync(path.join(paths.agyDir, 'history.jsonl'), JSON.stringify({ display: '/logout', timestamp: now - 100 }) + '\n');
  assert.equal(findKeyringRefresh({ logDir: paths.agyLogDir, historyFile: path.join(paths.agyDir, 'history.jsonl'), observedAt: observed.at, now, platform: 'darwin', verifyProcess: () => true }), null);
});

test('有刷新证据时恢复原账号，记录一次信号；同一证据不能重复使用', async t => {
  const { store, paths, observed } = await fixture(t), signal = { id: 'fixture-signal', at: Date.now() };
  fs.unlinkSync(paths.tokenFile);
  assert.equal((await restoreAfterKeyringRefresh({ store, observed, signal })).restored, true);
  assert.equal(store.readTokenFile().email, 'a@x');
  assert.equal(store.readState().tokenFileMissing, false);
  fs.unlinkSync(paths.tokenFile);
  assert.equal((await restoreAfterKeyringRefresh({ store, observed, signal })).restored, false);
  assert.equal(store.readTokenFile().exists, false);
});

test('选项关闭、登录中、账号变化或凭证失效时不恢复', async t => {
  const { store, paths, observed } = await fixture(t), signal = { id: 'fixture-signal', at: Date.now() };
  fs.unlinkSync(paths.tokenFile);
  store.writeConfig({ keyringRefreshRecovery: false });
  assert.equal((await restoreAfterKeyringRefresh({ store, observed, signal })).restored, false);
  store.writeConfig({ keyringRefreshRecovery: true });
  await store.updateState(s => { s.login = { since: new Date().toISOString() }; });
  assert.equal((await restoreAfterKeyringRefresh({ store, observed, signal })).restored, false);
  await store.updateState(s => { s.login = null; s.meta['a@x'].invalid = { reason: 'test' }; });
  assert.equal((await restoreAfterKeyringRefresh({ store, observed, signal })).restored, false);
  await store.updateState(s => { delete s.meta['a@x'].invalid; s.active = 'b@x'; });
  assert.equal((await restoreAfterKeyringRefresh({ store, observed, signal })).restored, false);
  assert.equal(store.readTokenFile().exists, false);
});

test('守护进程只恢复有证据的单次消失；再次无证据删除仍暂停', async t => {
  const { store, paths, google } = await fixture(t);
  const daemon = createDaemon({ paths, fetchImpl: google.fetchImpl, port: 0, keyringRefreshDetector: () => ({ id: 'once', at: Date.now() }) });
  await daemon.pollTokenFile();
  fs.unlinkSync(paths.tokenFile);
  await daemon.pollTokenFile();
  assert.equal(store.readTokenFile().email, 'a@x');
  assert.equal(store.readState().tokenFileMissing, false);
  fs.unlinkSync(paths.tokenFile);
  await daemon.pollTokenFile();
  assert.equal(store.readTokenFile().exists, false);
  assert.equal(store.readState().tokenFileMissing, true);
});
