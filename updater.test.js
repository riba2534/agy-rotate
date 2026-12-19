import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applyUpdate,
  checkUpdate,
  compareSemver,
  detectInstallMode,
  globalPrefixOf,
  readPackageMeta,
  registryFromResolved,
  resolveNpm,
} from './updater.js';

function tmpDir(prefix = 'agy-rotate-upd-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMinimalPkg(dir, version = '0.3.0', name = 'agy-rotate') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }, null, 2));
  fs.writeFileSync(path.join(dir, 'cli.js'), '#!/usr/bin/env node\nconsole.log("ok");\n');
  fs.writeFileSync(path.join(dir, 'server.js'), 'export const ok = true;\n');
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

test('compareSemver：主次修订号与预发布版本比较', () => {
  assert.equal(compareSemver('0.3.0', '0.3.0'), 0);
  assert.equal(compareSemver('v0.3.1', '0.3.0'), 1);
  assert.equal(compareSemver('0.2.0', '0.10.0'), -1);
  assert.equal(compareSemver('1.0.0', '0.9.9'), 1);
  assert.equal(compareSemver('0.3.0', '0.3.0-beta.1'), 1);
  assert.equal(compareSemver('0.3.0-beta.1', '0.3.0-beta.2'), -1);
  assert.equal(compareSemver('1.0.0-alpha.10', '1.0.0-alpha.2'), 1, '数字段按数值');
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1, '数字段低于字母段');
  assert.equal(compareSemver('1.0.0-alpha', '1.0.0-alpha.1'), -1, '段数少的更低');
  assert.equal(compareSemver('1.0.0-rc-1', '1.0.0-rc-2'), -1, '预发布段里的连字符');
});

test('detectInstallMode：识别 git 仓库与独立目录', () => {
  const base = tmpDir();

  const gitDir = path.join(base, 'repo');
  fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true });
  assert.deepEqual(detectInstallMode(gitDir), { mode: 'git' });

  const standaloneDir = path.join(base, 'plain-dir');
  fs.mkdirSync(standaloneDir, { recursive: true });
  assert.deepEqual(detectInstallMode(standaloneDir), { mode: 'standalone' });
});

test('standalone 模式：非 Git 目录不触发自动更新并给出提示', async () => {
  const dir = tmpDir();
  writeMinimalPkg(dir, '0.3.0');
  const info = await checkUpdate({ rootDir: dir });
  assert.equal(info.mode, 'standalone');
  assert.equal(info.updateAvailable, false);
  assert.equal(info.canAutoApply, false);
  assert.match(info.blockReason, /git clone/);
  const res = await applyUpdate({ rootDir: dir });
  assert.equal(res.action, 'up-to-date');
});

test('git 模式：干净默认分支自动 fast-forward；脏工作区、非默认分支、本地领先均安全拦截', async () => {
  const base = tmpDir();
  const bare = path.join(base, 'origin.git');
  const work = path.join(base, 'seed');
  const clone = path.join(base, 'clone');

  fs.mkdirSync(bare, { recursive: true });
  git(bare, ['init', '--bare', '-b', 'main']);

  writeMinimalPkg(work, '0.3.0');
  git(work, ['init', '-b', 'main']);
  git(work, ['add', '.']);
  git(work, ['commit', '-m', 'init v0.3.0']);
  git(work, ['remote', 'add', 'origin', bare]);
  git(work, ['push', '-u', 'origin', 'main']);

  git(base, ['clone', bare, clone]);

  // 1. 远端推进一个提交
  writeMinimalPkg(work, '0.3.1');
  git(work, ['add', '.']);
  git(work, ['commit', '-m', 'release v0.3.1']);
  git(work, ['push', 'origin', 'main']);

  // 2. 工作区脏时拦截
  fs.writeFileSync(path.join(clone, 'local-dirty.txt'), 'dirty');
  const dirtyRes = await applyUpdate({ rootDir: clone });
  assert.equal(dirtyRes.action, 'blocked');
  assert.match(dirtyRes.reason, /未提交改动/);
  fs.rmSync(path.join(clone, 'local-dirty.txt'));

  // 3. 切到非默认分支时拦截
  git(clone, ['checkout', '-b', 'feat/local']);
  const branchRes = await applyUpdate({ rootDir: clone });
  assert.equal(branchRes.action, 'blocked');
  assert.match(branchRes.reason, /仅在 main 分支自动更新/);
  git(clone, ['checkout', 'main']);

  // 4. 干净 main 分支正常 fast-forward 升级
  const ok = await applyUpdate({ rootDir: clone });
  assert.equal(ok.action, 'updated');
  assert.equal(ok.mode, 'git');
  assert.equal(ok.fromVersion, '0.3.0');
  assert.equal(ok.toVersion, '0.3.1');
  assert.equal(ok.latestSubject, 'release v0.3.1');
  assert.equal(readPackageMeta(clone).version, '0.3.1');

  // 5. 本地领先且远端也有新提交（分叉）时拦截
  writeMinimalPkg(work, '0.3.2');
  git(work, ['add', '.']);
  git(work, ['commit', '-m', 'remote v0.3.2']);
  git(work, ['push', 'origin', 'main']);

  fs.writeFileSync(path.join(clone, 'ahead.txt'), 'ahead');
  git(clone, ['add', 'ahead.txt']);
  git(clone, ['commit', '-m', 'local ahead']);
  const aheadRes = await applyUpdate({ rootDir: clone });
  assert.equal(aheadRes.action, 'blocked');
  assert.match(aheadRes.reason, /未推送提交/);
});

// npm 安装布局：<prefix>/lib/node_modules/agy-rotate + 隐藏 lockfile；fake npm 记录调用并模拟 view / root / install
function npmLayout({ version = '0.3.0', resolved = 'https://registry.example.test/agy-rotate/-/agy-rotate-0.3.0.tgz', publishRegistry = '' } = {}) {
  const prefix = tmpDir('agy-rotate-npm-');
  const nm = path.join(prefix, 'lib', 'node_modules');
  const dir = path.join(nm, 'agy-rotate');
  writeMinimalPkg(dir, version);
  if (publishRegistry) {
    const p = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...p, publishConfig: { registry: publishRegistry } }));
  }
  fs.writeFileSync(path.join(nm, '.package-lock.json'), JSON.stringify({ packages: { 'node_modules/agy-rotate': { version, resolved } } }));
  return { prefix, nm, dir };
}
// npm 调用经 npm: ['npm'] 注入，fake 按子命令应答
function fakeNpm({ dir, latest = '0.4.0' }) {
  const calls = [];
  const execImpl = async (cmd, args, opts = {}) => {
    calls.push([cmd, ...args]);
    if (cmd === 'npm') calls.at(-1).env = opts.env;
    if (cmd === 'npm' && args[0] === 'view') return { stdout: `${latest}\n` };
    if (cmd === 'npm' && args[0] === 'config') return { stdout: 'https://npm-config.example.test/\n' };
    if (cmd === 'npm' && args[0] === 'install') { writeMinimalPkg(dir, args.find(a => a.startsWith('agy-rotate@')).split('@').pop()); return { stdout: '' }; }
    if (cmd === process.execPath) return { stdout: '' };
    throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
  };
  return { calls, execImpl };
}

test('npm 模式：按安装来源的 registry 查新版本，全局安装时 npm install -g 指定版本升级', async () => {
  const { nm, dir } = npmLayout();
  assert.deepEqual(detectInstallMode(dir), { mode: 'npm', nodeModulesDir: nm });
  assert.equal(registryFromResolved('https://r.example/@s/agy-rotate/-/agy-rotate-1.0.0.tgz', '@s/agy-rotate'), 'https://r.example');
  const { calls, execImpl } = fakeNpm({ nm, dir });
  const info = await checkUpdate({ rootDir: dir, execImpl, env: {}, npm: ['npm'] });
  assert.equal(info.mode, 'npm');
  assert.equal(info.registry, 'https://registry.example.test');
  assert.equal(info.registrySource, 'install');
  assert.equal(info.latestVersion, '0.4.0');
  assert.equal(info.updateAvailable, true);
  assert.equal(info.canAutoApply, true);
  const res = await applyUpdate({ rootDir: dir, execImpl, env: {}, npm: ['npm'] });
  assert.equal(res.action, 'updated');
  assert.equal(res.toVersion, '0.4.0');
  const install = calls.find(c => c[1] === 'install');
  assert.deepEqual([...install], ['npm', 'install', '-g', '--prefix', path.dirname(path.dirname(nm)), 'agy-rotate@0.4.0', '--registry', 'https://registry.example.test', '--no-fund', '--no-audit'], '显式 --prefix 原地升级');
  assert.equal(install.env.PATH.split(path.delimiter)[0], path.dirname(process.execPath), 'npm 里起的 node 与守护进程同一个');
});

test('npm 模式：registry 优先级（环境变量 > publishConfig > 安装来源 > npm 配置）；非全局安装只提示手动命令', async () => {
  const opts = { env: {}, npm: ['npm'] };
  const a = npmLayout({ publishRegistry: 'https://publish.example.test/' });
  assert.equal((await checkUpdate({ rootDir: a.dir, execImpl: fakeNpm(a).execImpl, ...opts })).registry, 'https://publish.example.test');
  assert.equal((await checkUpdate({ rootDir: a.dir, execImpl: fakeNpm(a).execImpl, ...opts, env: { AGY_ROTATE_UPDATE_REGISTRY: 'https://env.example.test' } })).registry, 'https://env.example.test');
  const b = npmLayout({ resolved: 'file:../agy-rotate-0.3.0.tgz' });
  assert.equal((await checkUpdate({ rootDir: b.dir, execImpl: fakeNpm(b).execImpl, ...opts })).registrySource, 'npm-config');
  // 项目里的本地安装：<project>/node_modules/agy-rotate，不是 <prefix>/lib/node_modules
  const proj = tmpDir('agy-rotate-proj-');
  const localDir = path.join(proj, 'node_modules', 'agy-rotate');
  writeMinimalPkg(localDir, '0.3.0');
  fs.writeFileSync(path.join(proj, 'node_modules', '.package-lock.json'), JSON.stringify({ packages: { 'node_modules/agy-rotate': { resolved: 'https://registry.example.test/agy-rotate/-/agy-rotate-0.3.0.tgz' } } }));
  const nc = fakeNpm({ dir: localDir });
  const info = await checkUpdate({ rootDir: localDir, execImpl: nc.execImpl, ...opts });
  assert.equal(info.global, false);
  assert.equal(info.canAutoApply, false);
  assert.match(info.blockReason, /npm install agy-rotate@0\.4\.0 --registry https:\/\/registry\.example\.test/);
  assert.equal((await applyUpdate({ rootDir: localDir, execImpl: nc.execImpl, ...opts })).action, 'blocked');
  const missing = async (cmd, args) => { if (args[0] === 'view') throw Object.assign(new Error('Command failed: npm view'), { stderr: 'npm error code E404' }); return nc.execImpl(cmd, args); };
  const nf = await checkUpdate({ rootDir: localDir, execImpl: missing, ...opts });
  assert.equal(nf.updateAvailable, false);
  assert.match(nf.blockReason, /找不到 agy-rotate/);
  // npm view 输出里混了告警 / 没有版本号：不能拿非版本行去比较
  const noisy = fakeNpm({ dir: localDir, latest: '0.4.0\nnpm warn config something' });
  assert.equal((await checkUpdate({ rootDir: localDir, execImpl: noisy.execImpl, ...opts })).latestVersion, '0.4.0');
  const junk = fakeNpm({ dir: localDir, latest: 'npm warn registry unreachable' });
  await assert.rejects(checkUpdate({ rootDir: localDir, execImpl: junk.execImpl, ...opts }), /没有返回版本号/);
  const same = fakeNpm({ dir: localDir, latest: '0.3.0' });
  assert.equal((await checkUpdate({ rootDir: localDir, execImpl: same.execImpl, ...opts })).updateAvailable, false);
});

test('resolveNpm：用守护进程自己的 node 跑 npm-cli.js（systemd 的 PATH 里可能没有或是另一个 node）', () => {
  const base = tmpDir('agy-rotate-node-');
  const nodeBin = path.join(base, 'node', 'bin', 'node');
  const cli = path.join(base, 'node', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  fs.mkdirSync(path.dirname(nodeBin), { recursive: true });
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(nodeBin, '');
  fs.writeFileSync(cli, '');
  assert.deepEqual(resolveNpm({ PATH: '/nonexistent' }, nodeBin), [nodeBin, fs.realpathSync(cli)]);
  // node 旁边没有 npm：从 PATH 里的 npm 链接找到 npm-cli.js
  const other = path.join(base, 'other-bin');
  fs.mkdirSync(other);
  fs.symlinkSync(cli, path.join(other, 'npm'));
  assert.deepEqual(resolveNpm({ PATH: other }, path.join(base, 'lonely', 'node')), [path.join(base, 'lonely', 'node'), fs.realpathSync(cli)]);
  assert.equal(globalPrefixOf('/opt/x/lib/node_modules'), '/opt/x');
  assert.equal(globalPrefixOf('/home/u/proj/node_modules'), '');
});
