// 自动检查更新与热更新：
// - git 模式：仅在默认分支（main/master）且工作区干净、可 fast-forward 时执行 git pull --ff-only，绝不破坏本地改动；
// - npm 模式（目录在 node_modules 下）：从安装来源的 registry 查最新版本，全局安装时 npm install -g 升级；
//   不写死任何 registry（见 resolveRegistry），公司内部镜像只出现在用户的安装记录或发布用的 package.json 里；
// - 升级后做语法自检（node --check）并平滑重启 systemd --user 守护进程（不影响 Paseo 与运行中的会话）。

import { execFile as execFileCb, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const SERVICE_NAME = 'agy-rotate.service';
export const LAUNCHD_LABEL = 'com.agy-rotate.daemon';

// macOS launchd 服务目标 gui/<uid>/<label>；非 root 用户态 Agent 固定 gui 域
export function launchdTarget() {
  return `gui/${process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`;
}

// 重启常驻服务：Linux 走 systemctl --user，macOS 走 launchctl kickstart。
// 返回是否成功发起重启；调用方在失败时退化为退出进程，由服务管理器的常驻策略拉起。
export async function restartServiceManager(serviceName = SERVICE_NAME) {
  if (process.platform === 'darwin') {
    try {
      await execFileAsync('launchctl', ['kickstart', '-k', launchdTarget()], { timeout: 15_000 });
      return true;
    } catch {
      return false;
    }
  }
  if (process.platform === 'linux') {
    try {
      await execFileAsync('systemctl', ['--user', 'is-active', '--quiet', serviceName], { timeout: 5_000 });
      await execFileAsync('systemctl', ['--user', 'restart', serviceName], { timeout: 15_000 });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function readPackageMeta(rootDir = __dirname) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    return {
      name: String(raw.name || 'agy-rotate'),
      version: String(raw.version || '0.0.0'),
      publishRegistry: String(raw.publishConfig?.registry || ''),
    };
  } catch {
    return { name: 'agy-rotate', version: '0.0.0' };
  }
}

export function compareSemver(a, b) {
  const parse = v => {
    const clean = String(v || '').trim().replace(/^v/i, '');
    const dash = clean.indexOf('-');
    const core = dash < 0 ? clean : clean.slice(0, dash);
    const pre = dash < 0 ? '' : clean.slice(dash + 1).split('+')[0];
    const nums = core.split('.').map(n => Number.parseInt(n, 10) || 0);
    while (nums.length < 3) nums.push(0);
    return { nums: nums.slice(0, 3), pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  // 预发布段按 semver：逐段比较，纯数字按数值且低于字母段，段数少的更低（alpha.2 < alpha.10 < alpha.beta）
  const xa = pa.pre.split('.');
  const xb = pb.pre.split('.');
  for (let i = 0; i < Math.max(xa.length, xb.length); i += 1) {
    if (xa[i] === undefined) return -1;
    if (xb[i] === undefined) return 1;
    const na = /^\d+$/.test(xa[i]);
    const nb = /^\d+$/.test(xb[i]);
    if (na && nb) { if (Number(xa[i]) !== Number(xb[i])) return Number(xa[i]) > Number(xb[i]) ? 1 : -1; continue; }
    if (na !== nb) return na ? -1 : 1;
    if (xa[i] !== xb[i]) return xa[i] > xb[i] ? 1 : -1;
  }
  return 0;
}

export function stablePackageDir(rootDir = __dirname) {
  return path.resolve(rootDir);
}

export function detectInstallMode(rootDir = __dirname) {
  const resolved = path.resolve(rootDir);
  if (fs.existsSync(path.join(resolved, '.git'))) {
    return { mode: 'git' };
  }
  const parts = resolved.split(path.sep);
  const idx = parts.lastIndexOf('node_modules');
  if (idx > 0) return { mode: 'npm', nodeModulesDir: parts.slice(0, idx + 1).join(path.sep) };
  return { mode: 'standalone' };
}

// 用守护进程自己的 node 跑 npm：systemd --user 的 PATH 只有系统目录，直接调 npm 可能找不到，
// 或者 `#!/usr/bin/env node` 落到系统里的另一个 node 上，npm 的全局目录随之变成 /usr/lib/node_modules（2026-11-26 实测）。
// npm-cli.js 依次找：node 同前缀的 lib/node_modules/npm、PATH 里的 npm、常见系统位置；都找不到时退回 PATH 里的 npm
export function resolveNpm(env = process.env, nodePath = process.execPath) {
  const candidates = [path.join(path.dirname(nodePath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  for (const dir of [...String(env.PATH || '').split(path.delimiter).filter(Boolean), '/usr/local/bin', '/usr/bin']) {
    candidates.push(path.join(dir, 'npm'));
  }
  for (const c of candidates) {
    try {
      const real = fs.realpathSync(c);
      if (real.endsWith(`${path.sep}npm-cli.js`)) return [nodePath, real];
    } catch { /* 下一个 */ }
  }
  return ['npm'];
}

// 跑 npm 时把本 node 所在目录放到 PATH 最前，npm 里再起的 node 也是同一个
function npmRunner(execImpl, npm, env) {
  const runEnv = { ...env, PATH: [path.dirname(process.execPath), env.PATH || ''].filter(Boolean).join(path.delimiter) };
  return (args, opts = {}) => execImpl(npm[0], [...npm.slice(1), ...args], { env: runEnv, ...opts });
}

// 全局安装的目录形如 <prefix>/lib/node_modules：从安装位置推出 prefix，安装时显式 --prefix，不依赖 npm 认为的全局目录
export function globalPrefixOf(nodeModulesDir) {
  const nm = path.resolve(nodeModulesDir);
  return path.basename(nm) === 'node_modules' && path.basename(path.dirname(nm)) === 'lib' ? path.dirname(path.dirname(nm)) : '';
}

// 从 tarball 地址取 registry：https://reg.example/agy-rotate/-/agy-rotate-0.3.0.tgz → https://reg.example
export function registryFromResolved(resolved, name) {
  const s = String(resolved || '');
  const i = s.indexOf(`/${name}/-/`);
  return i > 0 && /^https?:\/\//.test(s) ? s.slice(0, i) : '';
}

// npm 模式查更新用哪个 registry：环境变量 AGY_ROTATE_UPDATE_REGISTRY > 已安装包的 publishConfig.registry
// > node_modules/.package-lock.json 里本包的 resolved（即当初从哪装的）> npm config get registry
export async function resolveRegistry({ rootDir, nodeModulesDir, name, env = process.env, execImpl = defaultExec, npm = resolveNpm(env) } = {}) {
  if (env.AGY_ROTATE_UPDATE_REGISTRY) return { registry: env.AGY_ROTATE_UPDATE_REGISTRY.replace(/\/+$/, ''), source: 'env' };
  const pkg = readPackageMeta(rootDir);
  if (pkg.publishRegistry) return { registry: pkg.publishRegistry.replace(/\/+$/, ''), source: 'publishConfig' };
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(nodeModulesDir, '.package-lock.json'), 'utf8'));
    const reg = registryFromResolved(lock?.packages?.[`node_modules/${name}`]?.resolved, name);
    if (reg) return { registry: reg, source: 'install' };
  } catch { /* 没有隐藏 lockfile（npm 6 及以前） */ }
  try {
    const { stdout } = await npmRunner(execImpl, npm, env)(['config', 'get', 'registry'], { timeout: 10_000 });
    const reg = stdout.trim().replace(/\/+$/, '');
    if (/^https?:\/\//.test(reg)) return { registry: reg, source: 'npm-config' };
  } catch { /* 用默认 */ }
  return { registry: 'https://registry.npmjs.org', source: 'default' };
}

async function checkNpmUpdate({ rootDir, detected, pkg, execImpl, env, checkedAt, npm }) {
  const run = npmRunner(execImpl, npm, env);
  const { registry, source } = await resolveRegistry({ rootDir, nodeModulesDir: detected.nodeModulesDir, name: pkg.name, env, execImpl, npm });
  let stdout;
  try {
    ({ stdout } = await run(['view', `${pkg.name}@latest`, 'version', '--registry', registry], { timeout: 25_000 }));
  } catch (error) {
    // 包不在这个 registry 上（尚未发布 / 装自本地 tgz 时退回到了 npm 默认 registry）：不算检查失败，给出提示
    if (!/E404|404 Not Found|is not in this registry/i.test(`${error.message} ${error.stderr || ''}`)) throw error;
    return {
      mode: 'npm', packageName: pkg.name, currentVersion: pkg.version, latestVersion: pkg.version, registry, registrySource: source,
      global: false, updateAvailable: false, canAutoApply: false,
      blockReason: `更新源 ${registry} 上找不到 ${pkg.name}（可能尚未发布；可用 AGY_ROTATE_UPDATE_REGISTRY 指定）`, checkedAt,
    };
  }
  // 只认形如 1.2.3 的行：镜像异常时可能混进告警或多版本列表，取错会触发错误的升级 / 降级
  const latestVersion = String(stdout || '').split('\n').map(l => l.replace(/['"]/g, '').trim()).find(l => /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(l));
  if (!latestVersion) throw new Error(`npm view 没有返回版本号：${String(stdout || '').trim().slice(0, 120) || '（空）'}`);
  const prefix = globalPrefixOf(detected.nodeModulesDir);
  const global = Boolean(prefix);
  const updateAvailable = compareSemver(latestVersion, pkg.version) > 0;
  const blockReason = updateAvailable && !global
    ? `不是全局安装，请在安装目录手动执行：npm install ${pkg.name}@${latestVersion} --registry ${registry}`
    : '';
  return {
    mode: 'npm',
    packageName: pkg.name,
    currentVersion: pkg.version,
    latestVersion,
    registry,
    registrySource: source,
    global,
    prefix,
    updateAvailable,
    canAutoApply: updateAvailable && global,
    blockReason,
    checkedAt,
  };
}

function defaultExec(cmd, args, opts = {}) {
  return execFileAsync(cmd, args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024, ...opts });
}

async function detectGitDefaultBranch(rootDir, execImpl) {
  try {
    const { stdout } = await execImpl('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: rootDir, timeout: 10_000 });
    const name = stdout.trim().replace(/^origin\//, '');
    if (name) return name;
  } catch { /* 尝试 main / master */ }
  for (const cand of ['main', 'master']) {
    try {
      await execImpl('git', ['rev-parse', '--verify', `refs/remotes/origin/${cand}`], { cwd: rootDir, timeout: 5_000 });
      return cand;
    } catch { /* 下一个 */ }
  }
  return 'main';
}

export async function checkUpdate({
  rootDir = __dirname,
  execImpl = defaultExec,
  now = () => Date.now(),
  env = process.env,
  npm = resolveNpm(env),
} = {}) {
  const pkg = readPackageMeta(rootDir);
  const detected = detectInstallMode(rootDir);
  const checkedAt = new Date(now()).toISOString();

  if (detected.mode === 'npm') return checkNpmUpdate({ rootDir, detected, pkg, execImpl, env, checkedAt, npm });
  if (detected.mode !== 'git') {
    return {
      mode: 'standalone',
      packageName: pkg.name,
      currentVersion: pkg.version,
      latestVersion: pkg.version,
      updateAvailable: false,
      canAutoApply: false,
      blockReason: '当前不是 Git 仓库目录，也不在 node_modules 下；请通过 git clone 或 npm install -g 安装以启用自动更新',
      checkedAt,
    };
  }

  const git = args => execImpl('git', args, { cwd: rootDir, env, timeout: 25_000 });
  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
  const currentCommit = (await git(['rev-parse', '--short', 'HEAD'])).stdout.trim();
  const dirty = Boolean((await git(['status', '--porcelain'])).stdout.trim());
  const defaultBranch = await detectGitDefaultBranch(rootDir, execImpl);

  await git(['fetch', '--quiet', 'origin', defaultBranch]);
  const ref = `origin/${defaultBranch}`;
  const latestCommit = (await git(['rev-parse', '--short', ref])).stdout.trim();
  const latestSubject = (await git(['log', '-1', '--format=%s', ref])).stdout.trim();
  const counts = (await git(['rev-list', '--left-right', '--count', `HEAD...${ref}`])).stdout.trim().split(/\s+/);
  const ahead = Number(counts[0]) || 0;
  const behind = Number(counts[1]) || 0;

  let latestVersion = pkg.version;
  try {
    const remotePkg = JSON.parse((await git(['show', `${ref}:package.json`])).stdout);
    if (remotePkg?.version) latestVersion = String(remotePkg.version);
  } catch { /* 忽略 */ }

  const updateAvailable = behind > 0;
  let blockReason = '';
  if (updateAvailable) {
    if (branch !== defaultBranch) blockReason = `当前在分支 ${branch}（仅在 ${defaultBranch} 分支自动更新）`;
    else if (dirty) blockReason = '工作区有未提交改动，已跳过自动更新';
    else if (ahead > 0) blockReason = `本地有 ${ahead} 个未推送提交，无法 fast-forward`;
  }

  return {
    mode: 'git',
    packageName: pkg.name,
    currentVersion: pkg.version,
    latestVersion,
    currentCommit,
    latestCommit,
    latestSubject,
    branch,
    defaultBranch,
    dirty,
    ahead,
    behind,
    updateAvailable,
    canAutoApply: updateAvailable && !blockReason,
    blockReason,
    checkedAt,
  };
}

export async function applyUpdate({
  rootDir = __dirname,
  execImpl = defaultExec,
  now = () => Date.now(),
  env = process.env,
  verifySyntax = true,
  restartService = false,
  serviceName = SERVICE_NAME,
  npm = resolveNpm(env),
} = {}) {
  const info = await checkUpdate({ rootDir, execImpl, now, env, npm });
  if (!info.updateAvailable) return { action: 'up-to-date', ...info };
  if (!info.canAutoApply) return { action: 'blocked', reason: info.blockReason || '当前状态不允许自动更新', ...info };

  const fromVersion = info.currentVersion;
  const fromCommit = info.currentCommit || '';

  if (info.mode === 'npm') {
    // 全局安装原地替换包目录；版本号写明，避免 registry 的 latest 在检查与安装之间变化
    await npmRunner(execImpl, npm, env)(['install', '-g', '--prefix', info.prefix, `${info.packageName}@${info.latestVersion}`, '--registry', info.registry, '--no-fund', '--no-audit'], { timeout: 180_000 });
  } else {
    await execImpl('git', ['pull', '--ff-only', 'origin', info.defaultBranch], { cwd: rootDir, env, timeout: 60_000 });
  }

  if (verifySyntax) {
    for (const f of ['cli.js', 'server.js']) {
      const fp = path.join(rootDir, f);
      if (fs.existsSync(fp)) await execImpl(process.execPath, ['--check', fp], { cwd: rootDir, timeout: 15_000 });
    }
  }

  const afterPkg = readPackageMeta(rootDir);
  let toCommit = '';
  if (info.mode === 'git') {
    try { toCommit = (await execImpl('git', ['rev-parse', '--short', 'HEAD'], { cwd: rootDir, timeout: 5_000 })).stdout.trim(); } catch { /* 忽略 */ }
  }

  let restarted = false;
  if (restartService) restarted = await restartServiceManager(serviceName);

  return {
    action: 'updated',
    mode: info.mode,
    packageName: afterPkg.name,
    fromVersion,
    toVersion: afterPkg.version,
    fromCommit,
    toCommit,
    latestSubject: info.latestSubject || '',
    updatedAt: new Date(now()).toISOString(),
    restarted,
  };
}

// 守护进程自更新后平滑重启：先让 HTTP 响应发完，再交给服务管理器重启
// （Linux systemctl --user / macOS launchctl kickstart；失败时退化为退出，由 Restart=always / KeepAlive 拉起）
export function scheduleDaemonRestart({ serviceName = SERVICE_NAME, delayMs = 400 } = {}) {
  const timer = setTimeout(() => {
    if (process.platform === 'linux' || process.platform === 'darwin') {
      try {
        const [cmd, args] = process.platform === 'darwin'
          ? ['launchctl', ['kickstart', '-k', launchdTarget()]]
          : ['systemctl', ['--user', 'restart', serviceName]];
        const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
        child.unref();
        child.on('error', () => process.exit(0));
        return;
      } catch { /* 回退退出 */ }
    }
    process.exit(0);
  }, delayMs);
  timer.unref?.();
  return timer;
}
