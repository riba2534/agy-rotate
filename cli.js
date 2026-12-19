#!/usr/bin/env -S node --use-env-proxy --disable-warning=UNDICI-EHPA
// 终端入口：管理 Antigravity CLI（agy）多账号池，额度用尽时自动换号，不用每次重新登录。

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { PROXY_VERSION } from './acp-proxy.js';
import { GROUPS, GROUP_LABELS, REASON_LABELS, WINDOWS, WINDOW_LABELS, fmtDuration, fmtPct, groupStatus, loginActive } from './core.js';
import { providerSlot, resolvePaseoBin, paseoInvocation } from './paseo.js';
import { maskProxyUrl, normalizeProxyUrl } from './proxy-transport.js';
import { Rotator, agyBinary } from './service.js';
import { Store, defaultPaths, writeFileAtomic } from './store.js';
import { applyUpdate, checkUpdate, detectInstallMode, readPackageMeta, stablePackageDir } from './updater.js';

const __filename = fileURLToPath(import.meta.url);
const PKG_DIR = stablePackageDir(path.dirname(__filename));
const CLI_ENTRY = path.join(PKG_DIR, 'cli.js');
const SERVICE_NAME = 'agy-rotate.service';
const LAUNCHD_LABEL = 'com.agy-rotate.daemon';

const HELP = `用法: agy-rotate [命令] [参数]        账号 = 邮箱 / 邮箱前缀 / status 里的序号

查看:
  status (默认)          账号一览：当前账号、各组 5h/周 剩余、可用状态（读本地缓存，不发请求）
  list --refresh         先逐个现查额度再展示（间隔 1–3s 串行查询）
  events [-n 30]         最近的切换、写回恢复、失效等事件
  web                    打印管理页面地址（带访问令牌）
  version (-v)           查看当前版本、中间层版本与安装方式

账号:
  add                    把 agy 当前登录的账号收进账号池（首次使用先执行一次）
  login [--hint 邮箱] [--keep]
                         添加新账号（同网页「添加账号」）：打开打印的链接登录，把跳转后的地址粘回来；
                         不影响 agy 当前的凭证，--keep 则添加后改用新账号。已有账号重新登录 = 修复失效凭证
  login --via-agy [-- agy 参数]
                         备用：暂时移开当前凭证，启动 agy 走它自己的登录。不要用 agy 的 /logout 换号
  use <账号>             切到该账号（之后新启动的 agy 生效；已在运行的 agy 要重启）
  use carbon|neon|all    按模型选择账号池（all 取消模型限制）
  refresh [账号] [--all]  现查额度（不带参数 = 没停用、没封禁、没异常的账号；--all 刷新全部）
  enable | disable <账号>  启用 / 停用（停用的不参与轮换）
  remove <账号>          从账号池删除
  note <账号> <备注>
  proxy <账号> <代理|direct|clear>
                         为单个账号设置独立代理（http/https/socks5/socks5h/direct；clear 清除）
  cooldown [ls|clear <账号>]
                         查看当前冷却中的账号，或手动清除指定账号冷却

轮换与负载均衡:
  check                  立刻巡检一次：当前账号额度用尽就换到下一个有额度的账号
  auto [on|off]          查看 / 开关自动轮换
  pool [ls|add|rm|set|clear|proxy] [...]
                         管理负载均衡账号白名单与池默认代理（不指定白名单时默认全部启用账号）
  config [set k=v ...]   查看 / 修改设置：groups=gemini,partner fiveHourThreshold=0.02 weeklyThreshold=0.01
                         assignMode=fill|spread spreadMaxAccounts=2 spreadAccounts=a@x,b@x spreadProxyUrl=...
                         rampHours=24 rampMaxSessions=4 stickySessions=true stickyFailover=true stickyTtlHours=168
                         cooldownEnabled=true tosAutoDisable=true autoUpdate=true|false updateCheckIntervalSec=3600
  exec [-- agy 参数]     启动前确认当前账号有额度（必要时先换号），再运行 agy

Paseo 会话（agy acp 按会话绑定账号、额度用尽自动换号并继续）:
  paseo install          让 Paseo 的 antigravity 提供方经 agy-acp 启动器起 agy（备份 ~/.paseo/config.json 并 reload）
                         --provider=<名称> 提供方不叫 antigravity 时指定；--bin-env=<变量名> 提供方经包装脚本、
                         用某个环境变量找 agy 且没被自动识别时指定
  paseo uninstall        恢复为直接启动 agy
  agents                 会话 ↔ 账号绑定、是否在运行、自动继续次数、是否在等额度
  resume <agent>         手动触发：换到有额度的账号、重启该会话并发送「继续」
  config set assignMode=fill|spread   账号使用方式：fill 集中使用（默认）/ spread 负载均衡（多个号同时用，风险更高）
  config set spreadMaxAccounts=2 autoResume=true resumePrompt=...

任意 ACP 客户端（编辑器插件、自己的脚本）:
  acp [agy acp 参数]     代替「agy acp」作为客户端的启动命令：按会话分配账号；某轮因额度失败时
                         换号、重启 agy、加载原会话并发送继续，客户端无感。会话标识：
                         AGY_ROTATE_SESSION=<名字>（重启后仍用同一账号）；不设则按进程分配

守护进程与更新（凭证写回恢复、定时巡检、日志触发、管理页面、自动更新）:
  install | uninstall | restart   安装/卸载常驻服务并链接 ~/.local/bin/agy-rotate
                                  （Linux=systemd --user 单元；macOS=launchd LaunchAgent com.agy-rotate.daemon）
  update [--check] [--no-restart] 检查或立即从 Git 仓库更新到最新版（仅重启守护进程）
  serve                  前台运行守护进程
`;

function parseArgs(argv) {
  const opts = { positional: [], passthrough: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') { opts.passthrough = argv.slice(i + 1); break; }
    if (arg === '-n') { opts.n = argv[++i]; continue; }
    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eq = body.indexOf('=');
      if (eq < 0) opts[body] = true;
      else opts[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    opts.positional.push(arg);
  }
  return opts;
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtAgo(iso, now = Date.now()) {
  return iso ? `${fmtDuration(now - Date.parse(iso))}前` : '—';
}

// 显示宽度（中文算 2）
function width(text) {
  let w = 0;
  for (const ch of String(text)) w += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
  return w;
}

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => width(r[i]))));
  return rows.map(r => r.map((cell, i) => String(cell) + ' '.repeat(widths[i] - width(cell))).join('  ').trimEnd()).join('\n');
}

function quotaCell(quota, group, cfg, now) {
  const g = quota?.groups?.[group];
  if (!g) return '—';
  const parts = WINDOWS.filter(w => g[w]).map(w => `${WINDOW_LABELS[w]}${fmtPct(g[w].remaining)}`);
  const status = groupStatus(g, cfg, now);
  if (status.exhausted && status.availableAt) parts.push(`(${fmtDuration(status.availableAt - now)}后恢复)`);
  return parts.join(' ');
}

function printStatus(snapshot, rotator) {
  const now = Date.parse(snapshot.now);
  const cfg = snapshot.config;
  if (!snapshot.accounts.length) {
    console.log('账号池为空。先执行 agy-rotate add 收入当前登录的账号，再用 agy-rotate login 添加其他账号。');
    return;
  }
  const groups = GROUPS.filter(g => cfg.groups.includes(g) || snapshot.accounts.some(a => a.quota?.groups?.[g]));
  const rows = [['', '#', '账号', '状态', ...groups.map(g => `${GROUP_LABELS[g]}${cfg.groups.includes(g) ? '*' : ''}`), '会话', '查询于', '备注']];
  for (const a of snapshot.accounts) {
    const err = a.quota?.error && Date.parse(a.quota.errorAt) > Date.parse(a.quota.checkedAt || 0) ? ' 查询失败' : '';
    const cd = a.status.reason === 'cooling' && a.status.availableAt ? `(${fmtDuration(a.status.availableAt - now)})` : '';
    const poolTag = a.inSpreadPool ? '[池] ' : '';
    rows.push([
      a.active ? '▶' : '',
      a.index,
      `${poolTag}${a.email}`,
      `${REASON_LABELS[a.status.reason] || a.status.reason}${cd}${err}`,
      ...groups.map(g => quotaCell(a.quota, g, cfg, now)),
      a.sessions || '',
      fmtAgo(a.quota?.checkedAt, now),
      a.note || (a.meta.tierName ? a.meta.tierName : ''),
    ]);
  }
  console.log(table(rows));
  const spreadHint = cfg.spreadAccounts?.length ? ` · 均衡池 ${cfg.spreadAccounts.length} 个` : '';
  const modelPoolHint = cfg.modelPoolModel ? ` · 模型池 ${cfg.modelPoolModel}` : '';
  console.log(`\n* 参与轮换判定的额度组；5h ≤ ${fmtPct(cfg.fiveHourThreshold)} / 周 ≤ ${fmtPct(cfg.weeklyThreshold)} 视为用尽。模式：${cfg.assignMode}${spreadHint}${modelPoolHint} · 自动轮换：${cfg.autoRotate ? '开' : '关'}${snapshot.blocked ? `（当前不会自动切换：${snapshot.blocked}）` : ''}`);
  if (snapshot.tokenFileMissing) console.log('⚠ agy 凭证文件不存在：执行 agy-rotate use <账号> 恢复');
  else if (snapshot.tokenFileEmail && snapshot.tokenFileEmail !== snapshot.active) console.log(`⚠ 凭证文件里是 ${snapshot.tokenFileEmail}，与当前账号 ${snapshot.active} 不一致（守护进程会在 5s 内恢复；没装守护进程请执行 agy-rotate use）`);
  const daemon = snapshot.daemon;
  const alive = daemon?.pid && (() => { try { process.kill(daemon.pid, 0); return true; } catch { return false; } })();
  console.log(alive
    ? `守护进程 pid ${daemon.pid}，${daemon.nextCheckAt ? `下次巡检 ${fmtTime(daemon.nextCheckAt)}` : '启动后首次巡检中'}；页面：agy-rotate web`
    : '守护进程未运行：不会自动换号，也不会在老 agy 进程写回 token 后恢复（agy-rotate install 安装）');
  for (const a of snapshot.accounts) {
    if (a.status.reason === 'invalid') console.log(`⚠ ${a.email} 凭证失效：${a.meta.invalid?.reason || ''}；重新登录：agy-rotate login`);
    if (a.status.reason === 'verify') console.log(`⚠ ${a.email} 需要账号验证（已暂停使用）：用该账号在浏览器打开 ${a.meta.verification?.url || 'Google 账号页'} 完成验证，再执行 agy-rotate refresh ${a.email}`);
  }
  void rotator;
}

function requireAccount(store, query) {
  if (!query) throw new Error('需要指定账号（邮箱 / 前缀 / 序号）');
  const account = store.resolveAccount(query);
  if (!account) throw new Error(`账号池里没有 "${query}"（agy-rotate status 查看）`);
  return account;
}

function agyBin() {
  if (process.env.AGY_ROTATE_AGY_BIN) return process.env.AGY_ROTATE_AGY_BIN;
  const local = path.join(os.homedir(), '.local', 'bin', 'agy');
  return fs.existsSync(local) ? local : 'agy';
}

function runAgy(args) {
  return new Promise(resolve => {
    const child = spawn(agyBin(), args, { stdio: 'inherit' });
    const forward = sig => child.kill(sig);
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);
    child.on('exit', (code, signal) => {
      process.off('SIGINT', forward);
      process.off('SIGTERM', forward);
      resolve(signal ? 128 + (os.constants.signals[signal] || 1) : code ?? 1);
    });
    child.on('error', error => {
      console.error(`启动 agy 失败：${error.message}`);
      resolve(127);
    });
  });
}

// ------------------------------------------------------------------ login

async function login(store, rotator, opts) {
  const state0 = store.readState();
  if (loginActive(state0)) throw new Error(`另一个 login 正在进行（开始于 ${fmtTime(state0.login.since)}）；确认没有在进行后 30 分钟自动失效`);
  const before = await store.updateState(state => {
    rotator.syncTokenFileLocked(state);
    const file = store.readTokenFile();
    const aside = store.backupTokenFile('login-aside');
    state.login = { since: new Date().toISOString(), previous: state.active || null, aside };
    if (file.exists) fs.rmSync(store.paths.tokenFile, { force: true });
    state.tokenFileHash = null;
    return { previous: state.active || null, refresh: file.refreshToken || '', aside };
  });
  console.log(`已暂时移开当前凭证${before.previous ? `（${before.previous}，已在账号池里）` : ''}。`);
  console.log('即将启动 agy：按提示在浏览器完成 Google 登录，看到 agy 正常进入会话后输入 /exit 或按 Ctrl+C 退出。');
  console.log('（不要在 agy 里执行 /logout；它可能吊销已登录账号的授权）\n');
  let added = null;
  try {
    await runAgy(opts.passthrough);
  } finally {
    added = await store.updateState(state => {
      const file = store.readTokenFile();
      let result = null;
      if (file.exists && file.data && file.refreshToken && file.refreshToken !== before.refresh) {
        // 仍在 login 状态下同步：只收入账号池，不改当前账号
        rotator.syncTokenFileLocked(state);
        result = file.email;
      }
      const keep = opts.keep && result;
      state.login = null;
      const restoreTo = keep ? result : before.previous;
      const account = restoreTo && store.getAccount(restoreTo);
      if (account) {
        state.tokenFileHash = store.writeTokenFile(account.tokenFile);
        state.tokenFileMissing = false;
        if (state.active !== restoreTo) {
          const at = new Date().toISOString();
          state.switches.push({ at, from: state.active || null, to: restoreTo, reason: 'login --keep', auto: false });
          state.meta[restoreTo] = { ...state.meta[restoreTo], lastActivatedAt: at };
        }
        state.active = restoreTo;
      } else if (!file.exists && before.aside) {
        // 没有可恢复的账号池条目：原样放回
        fs.copyFileSync(before.aside, store.paths.tokenFile);
        fs.chmodSync(store.paths.tokenFile, 0o600);
      }
      return result;
    });
  }
  if (added) {
    console.log(`\n已收入账号池：${added}`);
    console.log(opts.keep ? `当前账号改为 ${added}` : (before.previous ? `当前账号仍是 ${before.previous}` : ''));
    try {
      const quota = await rotator.checkAccount(added, { reason: 'login' });
      console.log(`额度：${GROUPS.filter(g => quota.groups[g]).map(g => `${GROUP_LABELS[g]} ${WINDOWS.filter(w => quota.groups[g][w]).map(w => `${WINDOW_LABELS[w]}${fmtPct(quota.groups[g][w].remaining)}`).join('/')}`).join('，')}`);
    } catch (error) {
      console.log(`查询额度失败：${error.message}`);
    }
  } else {
    console.log('\n没有检测到新登录（凭证文件未出现新的 refresh_token），已恢复原凭证。');
  }
}

// 与网页「添加账号」同一流程：打开链接登录，把跳转后的地址粘回来；不动 agy 当前的凭证文件
async function oauthLogin(rotator, opts) {
  const session = rotator.startLogin({ loginHint: typeof opts.hint === 'string' ? opts.hint : '' });
  console.log('1. 在浏览器打开下面的链接，用要添加的 Google 账号登录并同意授权：\n');
  console.log(`${session.authorizationUrl}\n`);
  console.log('2. 之后浏览器会跳到 http://127.0.0.1:51121/oauth-callback?... ，页面打不开是正常的；');
  console.log('   把地址栏里的完整地址粘贴到这里，回车（10 分钟内有效）：');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const input = await new Promise(resolve => rl.question('> ', answer => { rl.close(); resolve(answer); }));
  const result = await rotator.completeLogin(session, input, { activate: Boolean(opts.keep) });
  console.log(`\n${result.kind === 'relogin' ? '已更新凭证' : '已收入账号池'}：${result.email}${result.active === result.email ? '（当前账号）' : ''}`);
  if (result.quotaError) console.log(`查询额度失败：${result.quotaError}`);
  printStatus(rotator.snapshot(), rotator);
}

// ------------------------------------------------------------------ 安装

function serviceUnit() {
  const server = path.join(PKG_DIR, 'server.js');
  return `[Unit]
Description=agy-rotate: Antigravity CLI account pool daemon
After=network.target

[Service]
Type=simple
Environment=HOME=%h
# 出网代理与 agy 保持一致（install 时从当前 shell 抓取），查额度和 agy 走同一个出口
EnvironmentFile=-%h/.config/agy-rotate/env
ExecStart=${process.execPath} --use-env-proxy --disable-warning=UNDICI-EHPA ${server}
Restart=always
RestartSec=5
# 没有 journal 读权限的机器上也能查崩溃原因
StandardOutput=append:%h/.local/state/agy-rotate/daemon.log
StandardError=append:%h/.local/state/agy-rotate/daemon.log

[Install]
WantedBy=default.target
`;
}

// ------------------------------------------------------------ macOS launchd
function xmlEscape(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

function launchdPlistPath() {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
}

function launchdDomainTarget() {
  return `gui/${process.getuid()}`;
}

function launchdServiceTarget() {
  return `${launchdDomainTarget()}/${LAUNCHD_LABEL}`;
}

// launchd 没有 systemd 的 EnvironmentFile 机制，用这个 shell 包装先 source ~/.config/agy-rotate/env
function launchdStartScriptPath() {
  return path.join(os.homedir(), '.config', 'agy-rotate', 'serve-launchd.sh');
}

// 生成 bash 单引号安全片段：路径里可能含空格甚至单引号（如 /Users/O'Brien）
function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function launchdStartScriptContents() {
  const server = path.join(PKG_DIR, 'server.js');
  return `#!/usr/bin/env bash
# 由 agy-rotate install 在 macOS 上生成。launchd 不支持 EnvironmentFile，故启动前 source env（代理 / PASEO_*）。
set -a
[ -f "$HOME/.config/agy-rotate/env" ] && . "$HOME/.config/agy-rotate/env"
set +a
exec ${shQuote(process.execPath)} --use-env-proxy --disable-warning=UNDICI-EHPA ${shQuote(server)}
`;
}

function launchdPlistContents() {
  const log = path.join(os.homedir(), '.local', 'state', 'agy-rotate', 'daemon.log');
  const nodeDir = path.dirname(process.execPath);
  const pathValue = [nodeDir, path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${xmlEscape(launchdStartScriptPath())}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${xmlEscape(os.homedir())}</string>
    <key>PATH</key><string>${xmlEscape(pathValue)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <!-- 对齐 systemd Restart=always：异常退出与自更新主动 exit(0) 都由 launchd 拉起 -->
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>${xmlEscape(log)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(log)}</string>
</dict>
</plist>
`;
}

// 终端命令软链 ~/.local/bin/agy-rotate -> cli.js（shebang 已带 node flags）
function installBinLink(opts = {}) {
  const link = path.join(os.homedir(), '.local', 'bin', 'agy-rotate');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.chmodSync(CLI_ENTRY, 0o755);
  try {
    const current = fs.readlinkSync(link);
    if (current !== CLI_ENTRY) {
      const targetMissing = !fs.existsSync(current);
      const isAgyRotate = /^(cli\.js|agy-rotate)$/.test(path.basename(current));
      if (targetMissing || isAgyRotate || opts.force) {
        fs.unlinkSync(link);
        fs.symlinkSync(CLI_ENTRY, link);
      } else {
        throw new Error(`${link} 已指向 ${current}，未覆盖（加 --force 可替换）`);
      }
    }
  } catch (error) {
    if (error.code === 'ENOENT') fs.symlinkSync(CLI_ENTRY, link);
    else if (error.code === 'EINVAL') {
      if (opts.force) { fs.rmSync(link, { force: true }); fs.symlinkSync(CLI_ENTRY, link); }
      else throw new Error(`${link} 已存在且不是链接，未覆盖（加 --force 可替换）`);
    } else throw error;
  }
  return link;
}

function removeBinLink() {
  const link = path.join(os.homedir(), '.local', 'bin', 'agy-rotate');
  try {
    const cur = fs.readlinkSync(link);
    if (cur === CLI_ENTRY || cur === __filename) fs.rmSync(link);
  } catch { /* 不存在或不是链接 */ }
}

function restartService() {
  if (process.platform === 'darwin') {
    try {
      execFileSync('launchctl', ['kickstart', '-k', launchdServiceTarget()], { stdio: 'inherit' });
    } catch (error) {
      throw new Error(`launchd 服务 ${LAUNCHD_LABEL} 未运行（先执行 agy-rotate install）：${error.message}`);
    }
    return;
  }
  execFileSync('systemctl', ['--user', 'restart', SERVICE_NAME], { stdio: 'inherit' });
}

// 查额度要和 agy 走同一个出网代理。默认取当前 shell 的代理变量；
// 如果 agy 是经包装脚本以单独的代理启动的，用 --proxy-env <文件> 指定那份（KEY=VALUE，可带 export）
function proxyVars(file) {
  const vars = {};
  if (file) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_]+)=(.*)$/);
      if (m && /proxy$/i.test(m[1])) vars[m[1].toUpperCase()] = m[2].replace(/^['"]|['"]$/g, '');
    }
    return { vars, source: file };
  }
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']) {
    const v = process.env[k] || process.env[k.toLowerCase()];
    if (v) vars[k] = v;
  }
  return { vars, source: '当前 shell' };
}

function writeServiceEnv(paths, opts) {
  const file = path.join(paths.configDir, 'env');
  const proxyEnv = typeof opts['proxy-env'] === 'string' ? opts['proxy-env'] : '';
  if (fs.existsSync(file) && !opts['rewrite-env'] && !proxyEnv) return `${file}（已存在，未覆盖；--rewrite-env 重新生成）`;
  const { vars, source } = proxyVars(proxyEnv);
  const lines = Object.entries(vars).flatMap(([k, v]) => [`${k}=${v}`, `${k.toLowerCase()}=${v}`]);
  // 自动继续要调 Paseo CLI：记下脚本路径与连接口令
  const paseoBin = resolvePaseoBin();
  if (paseoBin) lines.push(`AGY_ROTATE_PASEO_BIN=${paseoBin}`);
  if (process.env.PASEO_PASSWORD) lines.push(`PASEO_PASSWORD=${process.env.PASEO_PASSWORD}`);
  writeFileAtomic(file, `${lines.join('\n')}\n`, 0o600);
  return `${file}（代理来自 ${source}${paseoBin ? '；已记录 paseo CLI' : '；未找到 paseo CLI'}${process.env.PASEO_PASSWORD ? '' : '；当前环境没有 PASEO_PASSWORD，自动继续可能连不上 Paseo'}）`;
}

// ------------------------------------------------------------------ Paseo 接入

const PASEO_CONFIG = path.join(os.homedir(), '.paseo', 'config.json');
const LAUNCHER_LINK = path.join(os.homedir(), '.local', 'bin', 'agy-rotate-acp');

// Paseo 提供方（默认名 antigravity，--provider 指定）有三种接法：
//   1. command 直接是 agy → 把 command[0] 换成启动器；
//   2. 经包装脚本启动、用某个环境变量指定 agy → 换这个变量（自动识别值为 agy 二进制的变量，或 --bin-env 指定）；
//   3. 配置里还没有这个提供方 → 新建一个（ACP stdio，command = 启动器 acp）。
function writePaseoConfig(config, tag) {
  const backup = path.join(os.homedir(), '.paseo', `config.before-${tag}-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}.json`);
  fs.copyFileSync(PASEO_CONFIG, backup);
  // 与原文件格式一致：2 空格缩进，末尾换行与原文件相同
  const trailing = fs.readFileSync(PASEO_CONFIG, 'utf8').endsWith('\n') ? '\n' : '';
  writeFileAtomic(PASEO_CONFIG, JSON.stringify(config, null, 2) + trailing, fs.statSync(PASEO_CONFIG).mode & 0o777);
  const paseoBin = resolvePaseoBin();
  if (paseoBin) {
    // macOS 的 paseo 是 /bin/sh 包装器，不能拿 node 显式执行；按 shebang 选择直接起或 node 起
    const inv = paseoInvocation(paseoBin, ['daemon', 'reload']);
    execFileSync(inv.cmd, inv.cmdArgs, { stdio: 'inherit' });
  } else console.log('没找到 paseo CLI，请手动执行 paseo daemon reload');
  return backup;
}

// 值是否指向 agy 二进制：文件名是 agy，或解析后与本机 agy 是同一个文件
function isAgyPath(value) {
  if (!value || value === LAUNCHER_LINK) return false;
  if (path.basename(value) === 'agy') return true;
  const real = agyBinary();
  try { return Boolean(real) && fs.realpathSync(value) === real; } catch { return false; }
}

function launcherSlot(provider, binEnv = '') {
  return providerSlot(provider, { binEnv, launcher: LAUNCHER_LINK, isAgy: isAgyPath });
}

async function paseoCommand(store, opts) {
  const action = opts.positional[0] || 'status';
  const launcher = path.join(PKG_DIR, 'agy-acp');
  if (!fs.existsSync(PASEO_CONFIG)) throw new Error(`没有找到 ${PASEO_CONFIG}（Paseo 未安装？）`);
  const config = JSON.parse(fs.readFileSync(PASEO_CONFIG, 'utf8'));
  config.agents ??= {};
  config.agents.providers ??= {};
  const saved = store.readConfig();
  const name = typeof opts.provider === 'string' ? opts.provider : saved.paseoProvider || 'antigravity';
  const binEnv = typeof opts['bin-env'] === 'string' ? opts['bin-env'] : (saved.paseoPrev?.kind === 'env' && saved.paseoPrev.name) || '';
  let provider = config.agents.providers[name];
  if (action === 'install') {
    fs.chmodSync(launcher, 0o755);
    try { fs.unlinkSync(LAUNCHER_LINK); } catch { /* 不存在 */ }
    fs.mkdirSync(path.dirname(LAUNCHER_LINK), { recursive: true });
    fs.symlinkSync(launcher, LAUNCHER_LINK);
    let realAgy = agyBinary();
    if (!provider) {
      provider = config.agents.providers[name] = { extends: 'acp', label: 'Antigravity', description: 'Google Antigravity CLI via ACP stdio (agy-rotate)', command: [LAUNCHER_LINK, 'acp'], env: {}, enabled: true };
      await store.withLock(() => store.writeConfig({ paseoProvider: name, paseoCreatedProvider: true }));
    } else {
      const slot = launcherSlot(provider, typeof opts['bin-env'] === 'string' ? opts['bin-env'] : '');
      if (!slot) throw new Error(`Paseo 提供方 ${name} 没有 command，也没有值为 agy 的环境变量；用 --bin-env <变量名> 指定包装脚本找 agy 用的变量`);
      const prev = slot.get();
      if (prev !== LAUNCHER_LINK) {
        await store.withLock(() => store.writeConfig({ paseoProvider: name, paseoPrev: { kind: slot.kind, name: slot.name, value: prev } }));
        if (isAgyPath(prev)) realAgy = prev;
      }
      slot.set(LAUNCHER_LINK);
      console.log(`接入点：${slot.kind === 'env' ? `环境变量 ${slot.name}` : 'command[0]'}（原值 ${prev}）`);
    }
    // 启动器用和本工具相同的 node（Paseo 的 PATH 里不一定有 node），并记下真正的 agy
    provider.env ??= {};
    provider.env.AGY_ROTATE_NODE = process.execPath;
    if (realAgy) provider.env.AGY_ROTATE_AGY_BIN = realAgy;
    else console.log('没找到 agy 二进制：启动器会依次尝试 ~/.local/bin/agy 和 PATH 里的 agy（也可以给 Paseo 提供方设 AGY_ROTATE_AGY_BIN）');
    const backup = writePaseoConfig(config, 'agy-rotate');
    console.log(`已接入：Paseo 新建 / reload 的 antigravity 会话经 ${LAUNCHER_LINK} 按会话分配账号（原配置备份在 ${backup}）`);
    console.log('已在运行的 antigravity 会话不受影响；对它们执行一次 paseo agent reload <id> 即可接入。');
    return;
  }
  if (action === 'uninstall') {
    if (!provider) throw new Error(`Paseo 配置里没有提供方 ${name}`);
    if (saved.paseoCreatedProvider) {
      delete config.agents.providers[name];
    } else {
      const slot = launcherSlot(provider, binEnv);
      if (slot?.get() === LAUNCHER_LINK) slot.set(saved.paseoPrev?.value || saved.paseoPrevBin || provider.env?.AGY_ROTATE_AGY_BIN || agyBinary() || 'agy');
      if (provider.env) {
        delete provider.env.AGY_ROTATE_NODE;
        delete provider.env.AGY_ROTATE_AGY_BIN;
      }
    }
    await store.withLock(() => store.writeConfig({ paseoPrev: null, paseoCreatedProvider: false }));
    const backup = writePaseoConfig(config, 'agy-rotate-uninstall');
    console.log(`已恢复（备份 ${backup}）`);
    return;
  }
  if (!provider) {
    console.log(`Paseo 配置里没有提供方 ${name}（agy-rotate paseo install 会新建一个；别的名字用 --provider=<名称>）`);
    return;
  }
  const slot = launcherSlot(provider, binEnv);
  console.log(`Paseo 提供方 ${name} 启动：${(provider.command || []).join(' ')}${slot?.kind === 'env' ? `（${slot.name}=${slot.get()}）` : ''}`);
  console.log(slot?.get() === LAUNCHER_LINK ? '已接入 agy-rotate' : '未接入（agy-rotate paseo install）');
}

// 家目录写成 ~：只替换开头，家目录是软链接时真实路径也认
function tildePath(p) {
  if (!p) return '';
  const homes = [os.homedir()];
  try { homes.push(fs.realpathSync(os.homedir())); } catch { /* 无 */ }
  const home = homes.find(h => p === h || p.startsWith(`${h}/`));
  return home ? `~${p.slice(home.length)}` : p;
}

function printAgents(snapshot) {
  const now = Date.parse(snapshot.now);
  if (!snapshot.agents.length) {
    console.log('还没有经 agy-rotate 启动的 Paseo 会话（agy-rotate paseo install 接入后，新建或 reload 的会话会出现在这里）');
    return;
  }
  const rows = [['会话', '账号', '进程', '启动于', '自动继续', '状态', '目录']];
  for (const a of snapshot.agents) {
    const resumes = (a.resumes || []).filter(t => now - Date.parse(t) < 86400_000).length;
    rows.push([a.id.slice(0, 8), a.email, a.alive ? `运行 ${a.pid}` : '已退出', fmtTime(a.startedAt), `${resumes}/24h`, a.waiting ? `等额度（${fmtAgo(a.waiting.since, now)}）` : '', tildePath(a.cwd)]);
  }
  console.log(table(rows));
  console.log(`\n账号使用方式：${snapshot.config.assignMode === 'spread' ? `负载均衡 spread（新会话分给在用会话最少的账号，最多同时 ${snapshot.config.spreadMaxAccounts} 个账号）` : '集中使用 fill（新会话都用当前账号，用完才换）'}；自动继续：${snapshot.config.autoResume ? '开' : '关'}`);
}

// 换了安装方式（比如 git 克隆改成 npm 全局安装）：Paseo 启动器链接仍指向旧目录的 agy-acp，跟着切到本目录。
// 只改链接，不动 Paseo 配置（它本来就指向这个固定链接）。Linux/macOS 共用。
function migrateLauncherLink() {
  try {
    const cur = fs.readlinkSync(LAUNCHER_LINK);
    const mine = path.join(PKG_DIR, 'agy-acp');
    if (cur !== mine && path.basename(cur) === 'agy-acp') {
      fs.unlinkSync(LAUNCHER_LINK);
      fs.symlinkSync(mine, LAUNCHER_LINK);
      console.log(`Paseo 启动器 ${LAUNCHER_LINK} 已从 ${cur} 改指向 ${mine}（新建的会话生效）`);
    }
  } catch (error) {
    // ENOENT：没接入过 Paseo；EINVAL：是普通文件不是链接，不动它
    if (!['ENOENT', 'EINVAL'].includes(error.code)) console.error(`未能更新 Paseo 启动器 ${LAUNCHER_LINK}：${error.message}`);
  }
}

function installModeLine(paths) {
  const { mode } = detectInstallMode(PKG_DIR);
  let auto = true;
  try { auto = JSON.parse(fs.readFileSync(paths.configFile, 'utf8')).autoUpdate !== false; } catch { /* 还没有配置 = 默认开 */ }
  return `安装方式：${{ git: 'Git 仓库', npm: 'npm 包', standalone: '独立目录（不能自动更新）' }[mode] || mode}；自动更新：${auto ? '开' : '关（agy-rotate config set autoUpdate=true 开启）'}`;
}

function installDarwin(paths, opts) {
  console.log(`服务环境：${writeServiceEnv(paths, opts)}`);
  // 守护进程日志里有账号邮箱：先建好 0600 的文件，launchd 追加时沿用权限
  const stateDir = path.join(os.homedir(), '.local', 'state', 'agy-rotate');
  const daemonLog = path.join(stateDir, 'daemon.log');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(daemonLog, 'a', 0o600));
  // launchd 不支持 EnvironmentFile：生成 source env 的启动包装脚本
  const startScript = launchdStartScriptPath();
  fs.mkdirSync(path.dirname(startScript), { recursive: true });
  writeFileAtomic(startScript, launchdStartScriptContents(), 0o700);
  const plistPath = launchdPlistPath();
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  writeFileAtomic(plistPath, launchdPlistContents(), 0o644);
  const target = launchdServiceTarget();
  try { execFileSync('launchctl', ['bootout', target], { stdio: 'ignore' }); } catch { /* 旧服务未加载 */ }
  execFileSync('launchctl', ['bootstrap', launchdDomainTarget(), plistPath], { stdio: 'inherit' });
  execFileSync('launchctl', ['kickstart', '-k', target], { stdio: 'inherit' });
  const link = installBinLink(opts);
  migrateLauncherLink();
  console.log(`已安装 ${plistPath}（launchd ${LAUNCHD_LABEL}），并链接 ${link}`);
  console.log(`状态：launchctl print ${target}；日志：tail -f ${daemonLog}`);
  console.log(installModeLine(paths));
}

function install(paths, opts) {
  if (process.platform === 'darwin') return installDarwin(paths, opts);
  if (process.platform !== 'linux') throw new Error('install 支持 Linux systemd --user 与 macOS launchd；其他平台用 agy-rotate serve');
  const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
  fs.mkdirSync(unitDir, { recursive: true });
  const unitPath = path.join(unitDir, SERVICE_NAME);
  console.log(`服务环境：${writeServiceEnv(paths, opts)}`);
  fs.writeFileSync(unitPath, serviceUnit());
  // 守护进程日志里有账号邮箱：先建好 0600 的文件，systemd 追加时沿用权限
  const daemonLog = path.join(os.homedir(), '.local/state/agy-rotate/daemon.log');
  fs.mkdirSync(path.dirname(daemonLog), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(daemonLog, 'a', 0o600));
  execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
  execFileSync('systemctl', ['--user', 'enable', SERVICE_NAME], { stdio: 'inherit' });
  execFileSync('systemctl', ['--user', 'restart', SERVICE_NAME], { stdio: 'inherit' });
  const link = installBinLink(opts);
  migrateLauncherLink();
  console.log(`已安装 ${unitPath}，并链接 ${link}`);
  console.log(installModeLine(paths));
}

function uninstall() {
  if (process.platform === 'darwin') {
    const plistPath = launchdPlistPath();
    try { execFileSync('launchctl', ['bootout', launchdServiceTarget()], { stdio: 'ignore' }); } catch { /* 已停止/未加载 */ }
    if (fs.existsSync(plistPath)) fs.rmSync(plistPath, { force: true });
    const startScript = launchdStartScriptPath();
    if (fs.existsSync(startScript)) fs.rmSync(startScript, { force: true });
    removeBinLink();
    console.log('已卸载 launchd 守护进程与启动脚本（账号池 ~/.config/agy-rotate 保留）');
    return;
  }
  const unitPath = path.join(os.homedir(), '.config', 'systemd', 'user', SERVICE_NAME);
  if (fs.existsSync(unitPath)) {
    try { execFileSync('systemctl', ['--user', 'disable', '--now', SERVICE_NAME], { stdio: 'inherit' }); } catch { /* 已停止 */ }
    fs.rmSync(unitPath, { force: true });
    try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' }); } catch { /* 忽略 */ }
  }
  removeBinLink();
  console.log('已卸载守护进程（账号池 ~/.config/agy-rotate 保留）');
}

// 内网 IP 对应的主机名（反查 /etc/hosts 风格的 getent），查不到返回空
function hostNameFor(ip) {
  try {
    const out = execFileSync('getent', ['hosts', ip], { encoding: 'utf8', timeout: 2000 }).trim().split(/\s+/);
    return out.slice(1).find(n => n.includes('.')) || out[1] || '';
  } catch {
    return '';
  }
}

// ------------------------------------------------------------------ main

async function main(argv) {
  // ACP 中间层：stdout 是 ACP 通道，这里不能打印任何别的内容
  if (argv[0] === 'acp') {
    const { runAcp } = await import('./acp-proxy.js');
    const { agyBinary } = await import('./service.js');
    const bin = agyBinary();
    if (!bin) throw new Error('找不到 agy（设置 AGY_ROTATE_AGY_BIN）');
    return runAcp(argv.slice(1), { rotator: new Rotator(), agyBin: bin });
  }
  const opts = parseArgs(argv);
  const cmd = opts.positional.shift() || (opts.version ? 'version' : (opts.help ? 'help' : 'status'));
  const paths = defaultPaths();
  const store = new Store(paths);
  const rotator = new Rotator({ store });

  switch (cmd) {
    case 'help': case '-h': case '--help':
      console.log(HELP);
      return 0;
    case 'version': case '-v': case '--version': {
      const rootDir = path.dirname(__filename);
      const pkg = readPackageMeta(rootDir);
      const mode = detectInstallMode(rootDir);
      console.log(`${pkg.name} v${pkg.version} (proxy v${PROXY_VERSION}, mode=${mode.mode}, dir=${rootDir})`);
      return 0;
    }
    case 'update': {
      if (opts.check) {
        const info = await checkUpdate();
        const loc = info.mode === 'git'
          ? `${info.currentCommit} (${info.branch}${info.dirty ? ', dirty' : ''}) → ${info.latestCommit} (origin/${info.defaultBranch}, 落后 ${info.behind} 个提交)`
          : `v${info.currentVersion} → v${info.latestVersion}`;
        console.log(`安装方式：${info.mode} · 包：${info.packageName}`);
        console.log(`当前版本：v${info.currentVersion}`);
        console.log(`更新状态：${info.updateAvailable ? `有新版本（${loc}）` : `已是最新（${loc}）`}`);
        if (info.latestSubject && info.updateAvailable) console.log(`最新提交：${info.latestSubject}`);
        if (info.blockReason) console.log(`自动更新受限：${info.blockReason}`);
        return 0;
      }
      const res = await applyUpdate({ restartService: !opts['no-restart'] });
      if (res.action === 'up-to-date') {
        console.log(`已是最新：${res.packageName} v${res.currentVersion}${res.currentCommit ? ` (${res.currentCommit})` : ''}（mode=${res.mode}）`);
        return 0;
      }
      if (res.action === 'blocked') {
        console.log(`未执行更新：${res.reason}`);
        return 1;
      }
      const diff = res.fromCommit || res.toCommit
        ? `${res.fromCommit} → ${res.toCommit}（v${res.toVersion}）`
        : `v${res.fromVersion} → v${res.toVersion}`;
      console.log(`已更新 ${res.packageName}：${diff}${res.restarted ? `，并已重启 ${SERVICE_NAME}` : ''}`);
      return 0;
    }
    case 'status': case 'list': case 'ls': {
      await rotator.syncTokenFile();
      if (opts.refresh) {
        const results = await rotator.refreshAll({ scope: opts.all ? 'all' : 'healthy' });
        for (const r of results) if (r.ok === false) console.log(`查询 ${r.email} 失败：${r.error}`);
      }
      printStatus(rotator.snapshot(), rotator);
      return 0;
    }
    case 'add': {
      const file = store.readTokenFile();
      if (!file.exists || !file.email) throw new Error(`没有可收入的登录：${paths.tokenFile} 不存在或缺少邮箱。先运行 agy 登录`);
      const result = await rotator.syncTokenFile();
      console.log(result.action === 'unchanged' && store.getAccount(file.email) ? `${file.email} 已在账号池里` : `已收入账号池：${file.email}（${result.action}）`);
      try {
        await rotator.checkAccount(file.email, { reason: 'add' });
      } catch (error) {
        console.log(`查询额度失败：${error.message}`);
      }
      printStatus(rotator.snapshot(), rotator);
      return 0;
    }
    case 'import': {
      const src = opts.positional[0];
      if (!src) throw new Error('用法：agy-rotate import <agy 凭证文件>');
      const data = JSON.parse(fs.readFileSync(src, 'utf8'));
      const email = String(data.id_token_email || '').toLowerCase();
      if (!email || !data.token?.refresh_token) throw new Error('文件里缺少 id_token_email 或 token.refresh_token，不是 agy 凭证文件');
      const existing = store.getAccount(email);
      await store.withLock(() => store.saveAccount({ email, addedAt: existing?.addedAt || new Date().toISOString(), disabled: existing?.disabled || false, note: existing?.note || '', tokenFile: data }));
      store.event('import', `从 ${src} 导入 ${email}`, { email });
      console.log(`已导入 ${email}`);
      try { await rotator.checkAccount(email, { reason: 'import' }); } catch (error) { console.log(`查询额度失败：${error.message}`); }
      return 0;
    }
    case 'assign': {
      // agy-acp 启动器调用：stdout 只输出 --app-data-dir 的值（stdout 之后是 ACP 通道，不能有别的输出）
      if (!process.env.PASEO_AGENT_ID) throw new Error('assign 只给 Paseo 会话用（缺少 PASEO_AGENT_ID）');
      const result = await rotator.assignAgent({ agentId: process.env.PASEO_AGENT_ID, pid: Number(opts.pid) || process.ppid, cwd: typeof opts.cwd === 'string' ? opts.cwd : '' });
      process.stdout.write(`${result.appDataDir}\n`);
      return 0;
    }
    case 'agents':
      printAgents(rotator.snapshot());
      return 0;
    case 'resume': {
      const query = opts.positional[0];
      if (!query) throw new Error('用法：agy-rotate resume <会话 id 或前缀>');
      const ids = Object.keys(store.readState().agents || {}).filter(id => id.startsWith(query));
      if (ids.length !== 1) throw new Error(ids.length ? `前缀匹配到多个会话：${ids.join(', ')}` : `没有绑定记录：${query}`);
      const { makePaseo } = await import('./paseo.js');
      const r = new Rotator({ store, paseo: makePaseo() });
      console.log(JSON.stringify(await r.recoverAgent(ids[0], { trigger: 'manual', force: true }), null, 2));
      return 0;
    }
    case 'paseo':
      await paseoCommand(store, opts);
      return 0;
    case 'login':
      if (opts['via-agy']) await login(store, rotator, opts);
      else await oauthLogin(rotator, opts);
      return 0;
    case 'use': case 'switch': {
      const mode = String(opts.positional[0] || '').toLowerCase();
      if (opts.positional.length === 1 && ['carbon', 'neon', 'all', 'auto'].includes(mode)) {
        const { setModelPool } = await import('./model-pool.js');
        const result = await setModelPool(mode, { rotator });
        if (result.mode === 'all') console.log('已取消模型池限制，当前账号保持不变。');
        else {
          console.log(`已选择 ${result.mode} 模型池（${result.model}）：${result.eligible.length} 个支持，当前账号 ${result.active}。`);
          if (result.unconfirmed.length) console.log(`模型目录未确认，暂不加入池：${result.unconfirmed.join(', ')}`);
          console.log('新启动的 agy 默认使用该模型；已运行的终端会话需重启。');
        }
        return 0;
      }
      const account = requireAccount(store, opts.positional[0]);
      const modelPool = store.readConfig().modelPoolModel;
      const models = store.readState().meta[account.email]?.models;
      if (modelPool && (models?.error || !models?.enabled?.includes(modelPool))) {
        throw new Error(`该账号未确认支持当前模型池 ${modelPool}；先用 agy-rotate use all 解除限制`);
      }
      const result = await rotator.activate(account.email, { reason: '命令行手动切换' });
      const mig = result.migrated ? `；已将 ${result.migrated} 个既有会话改绑至此账号（下一轮开始前自动生效）` : '';
      console.log(result.changed
        ? `已切换：${result.from || '（无）'} → ${result.to}${mig}。终端直接运行的 agy 需重启（agy -c 可接着原对话）`
        : `${result.to} 已是当前账号${mig}`);
      return 0;
    }
    case 'refresh': {
      if (opts.positional[0]) {
        const account = requireAccount(store, opts.positional[0]);
        try {
          await rotator.checkAccount(account.email, { reason: 'manual' });
        } catch (error) {
          console.log(`查询 ${account.email} 失败：${error.message}`);
        }
      } else {
        const results = await rotator.refreshAll({ scope: opts.all ? 'all' : 'healthy' });
        for (const r of results) if (r.ok === false) console.log(`查询 ${r.email} 失败：${r.error}`);
        const skipped = results.filter(r => r.skipped);
        if (skipped.length) console.log(`跳过 ${skipped.length} 个：${skipped.map(r => `${r.email}（${r.skipped}）`).join('、')}；agy-rotate refresh --all 刷新全部`);
      }
      printStatus(rotator.snapshot(), rotator);
      return 0;
    }
    case 'enable': case 'disable': {
      const account = requireAccount(store, opts.positional[0]);
      await rotator.setDisabled(account.email, cmd === 'disable');
      console.log(`${cmd === 'disable' ? '已停用' : '已启用'} ${account.email}`);
      return 0;
    }
    case 'remove': case 'rm': {
      const account = requireAccount(store, opts.positional[0]);
      await rotator.remove(account.email);
      console.log(`已从账号池删除 ${account.email}`);
      return 0;
    }
    case 'note': {
      const account = requireAccount(store, opts.positional[0]);
      await rotator.setNote(account.email, opts.positional.slice(1).join(' '));
      console.log('已更新备注');
      return 0;
    }
    case 'proxy': {
      const account = requireAccount(store, opts.positional[0]);
      const val = opts.positional[1];
      if (val === undefined) {
        const eff = rotator.effectiveProxyFor(account.email);
        console.log(`${account.email} 独立代理：${maskProxyUrl(account.proxyUrl || '') || '（未设置）'}；当前生效：${eff.value ? maskProxyUrl(eff.value) : (eff.envDisplay || '直连/环境默认')}（来源：${eff.source}）`);
        return 0;
      }
      const next = val === 'clear' || val === 'none' ? '' : val;
      const res = await rotator.updateAccountSettings(account.email, { proxyUrl: next });
      console.log(`已更新 ${account.email} 代理：${res.proxyDisplay || '跟随默认'}`);
      return 0;
    }
    case 'cooldown': {
      const action = opts.positional[0] || 'ls';
      if (action === 'clear') {
        const account = requireAccount(store, opts.positional[1]);
        const r = await rotator.clearCooldown(account.email, { group: typeof opts.group === 'string' ? opts.group : '', includeVerify: Boolean(opts.verify), includeSuspended: Boolean(opts.suspended) });
        console.log(r.cleared ? `已清除 ${account.email} 的冷却状态` : `${account.email} 当前没有生效中的冷却`);
        return 0;
      }
      const snap = rotator.snapshot();
      const now = Date.parse(snap.now);
      const cooling = snap.accounts.filter(a => ['cooling', 'verify', 'suspended'].includes(a.status.reason));
      if (!cooling.length) {
        console.log('当前没有冷却中、待验证或被封禁的账号');
        return 0;
      }
      for (const a of cooling) {
        const left = a.status.availableAt ? `，剩余 ${fmtDuration(a.status.availableAt - now)}` : '';
        const detail = a.status.cooldown?.reason || a.status.detail || a.meta?.verification?.message || '';
        console.log(`${a.email}  [${REASON_LABELS[a.status.reason] || a.status.reason}]${left}${detail ? `  ${detail}` : ''}`);
      }
      return 0;
    }
    case 'pool': {
      const action = opts.positional[0] || 'ls';
      const args = opts.positional.slice(1);
      if (action === 'proxy') {
        const val = args[0];
        if (val === undefined) {
          console.log(`负载均衡池默认代理：${maskProxyUrl(store.readConfig().spreadProxyUrl || '') || '（未设置，沿用全局环境）'}`);
          return 0;
        }
        const next = val === 'clear' || val === 'none' ? '' : normalizeProxyUrl(val, { strict: true });
        await store.withLock(() => store.writeConfig({ spreadProxyUrl: next }));
        store.event('config', `更新负载均衡池代理：${maskProxyUrl(next) || '默认'}`);
        console.log(`负载均衡池默认代理已设为：${maskProxyUrl(next) || '（未设置，沿用全局环境）'}`);
        return 0;
      }
      if (action === 'clear') {
        await store.withLock(() => store.writeConfig({ spreadAccounts: [] }));
        store.event('config', '清空负载均衡账号白名单（改为全部启用账号）');
        console.log('已清空负载均衡账号白名单（负载均衡时将使用全部启用账号）');
        return 0;
      }
      if (action === 'add' || action === 'rm' || action === 'remove' || action === 'set') {
        if (!args.length) throw new Error(`用法：agy-rotate pool ${action} <账号...>`);
        const emails = args.map(q => requireAccount(store, q).email);
        const cur = new Set(action === 'set' ? [] : (store.readConfig().spreadAccounts || []));
        for (const e of emails) {
          if (action === 'rm' || action === 'remove') cur.delete(e);
          else cur.add(e);
        }
        const list = [...cur];
        await store.withLock(() => store.writeConfig({ spreadAccounts: list }));
        store.event('config', `更新负载均衡账号池：${list.join(', ') || '（全部启用账号）'}`);
        console.log(`负载均衡账号池（${list.length}）：${list.join(', ') || '（全部启用账号）'}`);
        return 0;
      }
      const cfg = store.readConfig();
      const failoverTxt = cfg.stickyFailover === false ? '仅手动切' : '异常自动切';
      const stickyTxt = cfg.stickySessions === false ? '关' : (cfg.stickyTtlHours > 0 ? `开（${cfg.stickyTtlHours}h · ${failoverTxt}）` : `开（永久 · ${failoverTxt}）`);
      const snap = rotator.snapshot();
      console.log(`分配模式：${cfg.assignMode} · 最大同时账号数：${cfg.spreadMaxAccounts} · 会话粘性：${stickyTxt}${snap.stickyCount ? `（已记录 ${snap.stickyCount} 条对话粘性）` : ''} · 新号爬坡：${cfg.rampHours}h / ≤${cfg.rampMaxSessions} 会话`);
      console.log(`池默认代理：${maskProxyUrl(cfg.spreadProxyUrl || '') || '（未设置，沿用全局环境）'}`);
      console.log(`均衡池账号（${cfg.spreadAccounts.length || '全部启用'}）：${cfg.spreadAccounts.length ? cfg.spreadAccounts.join(', ') : '（未限定，所有启用账号均可参与）'}`);
      return 0;
    }
    case 'check': {
      const result = await rotator.tick({ trigger: 'manual' });
      const labels = { stay: '当前账号额度充足，不切换', switch: `已切换 ${result.from} → ${result.to}`, blocked: `需要切换但被护栏拦下：${result.reason}`, 'none-available': '没有可切换的账号', 'check-failed': `查询当前账号额度失败：${result.error}`, 'no-accounts': '账号池为空', 'no-active': '没有当前账号（agy-rotate use <账号>）' };
      console.log(labels[result.action] || JSON.stringify(result));
      printStatus(rotator.snapshot(), rotator);
      return 0;
    }
    case 'auto': {
      const action = opts.positional[0];
      if (action === 'on' || action === 'off') {
        await store.withLock(() => store.writeConfig({ autoRotate: action === 'on' }));
        store.event('config', `自动轮换${action === 'on' ? '打开' : '关闭'}`);
      }
      console.log(`自动轮换：${store.readConfig().autoRotate ? '开' : '关'}`);
      return 0;
    }
    case 'warmup': {
      const target = opts.positional[0];
      if (!target) {
        const res = await rotator.warmupTick({ limit: 5 });
        console.log(res.length ? JSON.stringify(res, null, 2) : '当前没有需要预热的账号');
        return 0;
      }
      if (target === 'on' || target === 'off') {
        await store.withLock(() => store.writeConfig({ autoWarmup: target === 'on' }));
        store.event('config', `重置自动预热（全局）${target === 'on' ? '打开' : '关闭'}`);
        console.log(`重置自动预热（全局）：${store.readConfig().autoWarmup ? '开' : '关'}`);
        return 0;
      }
      const email = resolveAccount(store, target).email;
      const r = await rotator.warmupAccount(email, { reason: 'manual', force: true });
      console.log(`已预热 ${r.email}（模型 ${r.model}，消耗 ${r.totalTokens || 0} token）`);
      if (r.after?.fiveHour) console.log(`  5h: ${(r.after.fiveHour.remaining * 100).toFixed(2)}%  resetAt=${r.after.fiveHour.resetAt}`);
      if (r.after?.weekly) console.log(`  周: ${(r.after.weekly.remaining * 100).toFixed(2)}%  resetAt=${r.after.weekly.resetAt}`);
      return 0;
    }
    case 'config': {
      if (opts.positional[0] === 'set') {
        const patch = {};
        for (const kv of opts.positional.slice(1)) {
          const [key, value] = kv.split('=');
          if (value === undefined) throw new Error(`参数格式是 key=value：${kv}`);
          const raw = kv.slice(key.length + 1);
          if (key === 'groups') patch[key] = raw.split(',').map(s => s.trim());
          else if (key === 'spreadAccounts') patch[key] = raw ? raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : [];
          else if (key === 'spreadProxyUrl') patch[key] = normalizeProxyUrl(raw, { strict: true });
          else if (key === 'autoRotate' || key === 'autoWarmup' || key === 'keyringRefreshRecovery' || key === 'autoResume' || key === 'proxyAutoUpgrade' || key === 'autoUpdate' || key === 'stickySessions' || key === 'stickyFailover' || key === 'cooldownEnabled' || key === 'tosAutoDisable') patch[key] = raw === 'true' || raw === 'on';
          else if (key === 'assignMode' || key === 'resumePrompt' || key === 'retryPrompt') patch[key] = raw;
          else if (key === 'listen') patch[key] = raw.split(',').map(s => s.trim()).filter(Boolean);
          else patch[key] = Number(raw);
        }
        await store.withLock(() => store.writeConfig(patch));
        const logPatch = patch.spreadProxyUrl !== undefined ? { ...patch, spreadProxyUrl: maskProxyUrl(patch.spreadProxyUrl) } : patch;
        store.event('config', `修改设置：${JSON.stringify(logPatch)}`);
      }
      const cur = store.readConfig();
      console.log(JSON.stringify({ ...cur, spreadProxyUrl: maskProxyUrl(cur.spreadProxyUrl || '') }, null, 2));
      return 0;
    }
    case 'events': {
      for (const e of store.readEvents(Number(opts.n || 30)).reverse()) console.log(`${fmtTime(e.at)}  ${e.type.padEnd(14)} ${e.message}`);
      return 0;
    }
    case 'exec': case 'run': {
      let agyArgs = opts.passthrough.length ? [...opts.passthrough] : [...opts.positional];
      const utility = new Set(['models', 'agent', 'agents', 'help', 'mcp', 'plugin', 'plugins', 'install', 'update', 'changelog', 'mic-serve', 'remote-control', 'acp']);
      const isUtility = utility.has(agyArgs[0]);
      const hasModel = agyArgs.some(arg => arg === '--model' || arg.startsWith('--model='));
      const poolModel = store.readConfig().modelPoolModel;
      try {
        await rotator.syncTokenFile();
        const state = store.readState();
        const quota = state.quota[state.active];
        // 5 分钟内查过且可用就直接起，避免每次启动都打一次额度接口
        const snap = rotator.snapshot().accounts.find(a => a.active);
        const recent = quota?.checkedAt && Date.now() - Date.parse(quota.checkedAt) < 300_000;
        if (!recent || !snap?.status.usable) {
          const result = await rotator.tick({ trigger: 'exec' });
          if (result.action === 'switch') console.error(`[agy-rotate] 已切换 ${result.from} → ${result.to}`);
          else if (result.action === 'none-available' || result.action === 'blocked') console.error(`[agy-rotate] 当前账号额度不足且无法切换：${result.reason || '没有可用账号'}`);
        }
        if (!isUtility && store.readConfig().modelPoolModel !== poolModel) {
          console.error('[agy-rotate] 模型池配置已变化，请重新启动。');
          return 1;
        }
        if (poolModel && !isUtility) {
          const after = rotator.snapshot();
          const active = after.accounts.find(a => a.active);
          if (!active?.status.usable || !active.inTokenFile) {
            console.error('[agy-rotate] 当前模型池没有可用账号；请刷新模型池或执行 agy-rotate use all。');
            return 1;
          }
        }
      } catch (error) {
        if (poolModel && !isUtility) {
          console.error('[agy-rotate] 无法确认模型池状态；未启动 agy。');
          return 1;
        }
        console.error(`[agy-rotate] 启动前检查失败（照常启动 agy）：${error.message}`);
      }
      if (poolModel && !isUtility && !hasModel) agyArgs = ['--model', poolModel, ...agyArgs];
      return runAgy(agyArgs);
    }
    case 'web': {
      const cfg = store.readConfig();
      const token = store.controlToken();
      const extra = cfg.listen.filter(h => h !== '127.0.0.1');
      for (const h of extra) {
        const name = hostNameFor(h);
        console.log(`http://${name || h}:${cfg.port}/#token=${token}${name ? `   （也可用 http://${h}:${cfg.port}/）` : ''}`);
      }
      console.log(`http://127.0.0.1:${cfg.port}/#token=${token}`);
      if (!extra.length) console.log(`只监听本机：远程访问先做端口转发 ssh -L ${cfg.port}:127.0.0.1:${cfg.port} <这台机器>，或 agy-rotate config set listen=<内网 IP> 后 agy-rotate restart`);
      return 0;
    }
    case 'serve': {
      const { createDaemon } = await import('./server.js');
      const daemon = createDaemon();
      await daemon.start();
      await new Promise(() => {});
      return 0;
    }
    case 'install':
      install(paths, opts);
      return 0;
    case 'uninstall':
      uninstall();
      return 0;
    case 'restart':
      restartService();
      return 0;
    default:
      console.log(HELP);
      return 1;
  }
}

main(process.argv.slice(2)).then(code => process.exit(code ?? 0), error => {
  console.error(`错误：${error.message}`);
  process.exit(1);
});
