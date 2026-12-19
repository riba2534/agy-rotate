// 调 Paseo CLI：查 agent 状态、重启 agent 的底层进程（agy acp 重新分配账号）、发「继续」。
// 守护进程跑在 systemd 里，PATH 里不一定有 paseo / node，用 install 时记下的脚本路径 + 当前 node 执行。

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function resolvePaseoBin(env = process.env) {
  if (env.AGY_ROTATE_PASEO_BIN) return env.AGY_ROTATE_PASEO_BIN;
  for (const dir of String(env.PATH || '').split(':')) {
    const candidate = path.join(dir, 'paseo');
    try { return fs.realpathSync(candidate); } catch { /* 下一个 */ }
  }
  return null;
}

// 判断 paseo CLI 入口是不是「应由 node 执行的 JS」。
// Linux 上通常是带 node shebang 的 JS 文件（守护进程 PATH 不全，用当前 node 显式执行最稳）；
// macOS 桌面版是 /bin/sh 包装脚本（经 Electron Helper 进 CLI），必须直接执行，拿 node 跑会语法报错。
export function paseoInvocation(bin, args) {
  let shebang = '';
  try {
    const fd = fs.openSync(bin, 'r');
    const buf = Buffer.alloc(256);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    shebang = buf.subarray(0, n).toString('utf8').split('\n')[0] || '';
  } catch { /* 读不到时保持旧行为：交给 node 执行 */ }
  // 兼容 #!/bin/sh、#!/bin/bash 与 #!/usr/bin/env bash 等写法：sh/bash 作为独立解释器 token，
  // 前导为行首、斜杠或空白；不会误匹配 fish/zsh（sh 前是单词字符，无词边界）或 shutdown。
  if (/^#!/.test(shebang) && /(?:^|[/\s])(?:ba)?sh(?:\s|$)/.test(shebang)) return { cmd: bin, cmdArgs: args };
  return { cmd: process.execPath, cmdArgs: [bin, ...args] };
}

export function makePaseo({ bin = resolvePaseoBin(), env = process.env } = {}) {
  function run(args, timeout = 60_000) {
    return new Promise((resolve, reject) => {
      if (!bin) return reject(new Error('找不到 paseo CLI（设置 AGY_ROTATE_PASEO_BIN）'));
      const { cmd, cmdArgs } = paseoInvocation(bin, args);
      execFile(cmd, cmdArgs, { env, timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) return reject(new Error(`paseo ${args.slice(0, 2).join(' ')} 失败：${(stderr || stdout || error.message).trim().slice(0, 300)}`));
        resolve(stdout);
      });
    });
  }
  const json = async (args, timeout) => {
    const out = await run([...args, '--json'], timeout);
    try { return JSON.parse(out); } catch { return { raw: out }; }
  };
  return {
    available: Boolean(bin),
    inspect: id => json(['inspect', id]),
    ls: () => json(['ls', '-g']),
    reload: id => json(['agent', 'reload', id], 120_000),
    send: (id, prompt) => json(['send', id, '--no-wait', '--prompt', prompt]),
  };
}

// Paseo 提供方里「启动 agy 的位置」，按顺序：
//   1. 指定了 --bin-env → 该环境变量（包装脚本用它找 agy）；
//   2. 已接入过 → 值为启动器的 command[0] 或环境变量；
//   3. 包装脚本经环境变量指定 agy（值是 agy 二进制）→ 该变量；
//   4. command[0]（提供方直接起 agy）。
export function providerSlot(provider, { binEnv = '', launcher = '', isAgy = () => false } = {}) {
  const envSlot = name => ({ kind: 'env', name, get: () => provider.env?.[name], set: v => { provider.env ??= {}; provider.env[name] = v; } });
  if (binEnv) return envSlot(binEnv);
  const env = provider.env || {};
  const cmd = Array.isArray(provider.command) && provider.command.length
    ? { kind: 'command', name: 'command[0]', get: () => provider.command[0], set: v => { provider.command[0] = v; } }
    : null;
  if (cmd && launcher && cmd.get() === launcher) return cmd;
  const installed = launcher && Object.keys(env).find(k => env[k] === launcher);
  if (installed) return envSlot(installed);
  const agyVar = Object.keys(env).find(k => !k.startsWith('AGY_ROTATE_') && typeof env[k] === 'string' && isAgy(env[k]));
  if (agyVar) return envSlot(agyVar);
  return cmd;
}
