import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { paseoInvocation, providerSlot } from './paseo.js';

const launcher = '/h/.local/bin/agy-rotate-acp';
const isAgy = v => v.endsWith('/agy');

test('providerSlot：直接起 agy 的提供方换 command[0]', () => {
  const p = { command: ['/opt/agy', 'acp'], env: {} };
  const slot = providerSlot(p, { launcher, isAgy });
  assert.equal(slot.kind, 'command');
  slot.set(launcher);
  assert.equal(p.command[0], launcher);
  assert.equal(providerSlot(p, { launcher, isAgy }).kind, 'command', '接入后仍认得出');
});

test('providerSlot：包装脚本经环境变量找 agy 时换该变量（任意变量名），接入后按启动器路径认出', () => {
  const p = { command: ['/usr/local/bin/my-wrapper', 'acp'], env: { FOO: 'bar', MY_AGY: '/h/.local/bin/agy', AGY_ROTATE_NODE: '/usr/bin/node' } };
  const slot = providerSlot(p, { launcher, isAgy });
  assert.deepEqual([slot.kind, slot.name], ['env', 'MY_AGY']);
  slot.set(launcher);
  const again = providerSlot(p, { launcher, isAgy });
  assert.deepEqual([again.kind, again.name, again.get()], ['env', 'MY_AGY', launcher]);
  assert.equal(p.command[0], '/usr/local/bin/my-wrapper', '包装脚本保留');
});

test('providerSlot：--bin-env 指定的变量优先；没有 command 也没有 agy 变量时返回 null', () => {
  const p = { command: ['/w', 'acp'], env: { X: '/somewhere/else' } };
  assert.equal(providerSlot(p, { binEnv: 'X', launcher, isAgy }).name, 'X');
  assert.equal(providerSlot({ env: { X: 'y' } }, { launcher, isAgy }), null);
});

test('paseoInvocation：/bin/sh 与 bash 包装器直接执行，JS shebang 与读不到的文件交给 node', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-inv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mk = (name, firstLine) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, `${firstLine}\necho hi\n`);
    return f;
  };
  const sh = mk('paseo-sh', '#!/bin/sh');
  const bash = mk('paseo-bash', '#!/usr/bin/env bash');
  const js = mk('paseo-js', '#!/usr/bin/env node');

  const shInv = paseoInvocation(sh, ['daemon', 'reload']);
  assert.equal(shInv.cmd, sh, '/bin/sh 包装器必须直接执行，不能拿 node 跑');
  assert.deepEqual(shInv.cmdArgs, ['daemon', 'reload']);

  const bashInv = paseoInvocation(bash, ['--version']);
  assert.equal(bashInv.cmd, bash, 'env bash 包装器也直接执行');
  assert.deepEqual(bashInv.cmdArgs, ['--version']);

  const jsInv = paseoInvocation(js, ['daemon', 'reload']);
  assert.equal(jsInv.cmd, process.execPath, 'node shebang 的 JS 仍由当前 node 显式执行');
  assert.deepEqual(jsInv.cmdArgs, [js, 'daemon', 'reload']);

  const missing = path.join(dir, 'does-not-exist');
  const missInv = paseoInvocation(missing, ['x']);
  assert.equal(missInv.cmd, process.execPath, '读不到 shebang 时保持旧行为（node 执行）');
  assert.deepEqual(missInv.cmdArgs, [missing, 'x']);
});
