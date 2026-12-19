// 管理控制台：左侧导航 + 顶部动作栏 + 账号卡片/表格双视图 + 请求右侧抽屉 + ⌘K 命令面板 + 自定义模态框。
// 令牌来自地址栏 #token=，存 localStorage；所有接口带 x-agy-rotate-token。

const GROUPS = { gemini: 'Gemini', partner: 'Claude/GPT', argon: 'Argon' };
const WINDOWS = { fiveHour: '5 小时', weekly: '每周' };
const ACCOUNT_STATUS = {
  ok: ['可用', 'good'], stale: ['可用 · 待复查', 'good'], unknown: ['未查询', ''],
  exhausted: ['额度用尽', 'critical'], cooling: ['冷却中', 'warning'], disabled: ['已停用', ''],
  invalid: ['凭证失效', 'critical'], verify: ['需要验证', 'critical'], suspended: ['ToS 已封禁', 'critical'],
  model: ['套餐无此模型', 'warning'], starter: ['Starter 不调度', ''], 'model-pool': ['不在当前模型池', 'warning'],
};
// 账号本身健康、只是暂时不能用（冷却 / 额度用尽，到点自动恢复）：算作「可用」，单独标出冷却中
const WAITING_REASONS = ['cooling', 'exhausted'];
const isReady = a => a.status.usable && !a.disabled;
const isWaiting = a => !a.disabled && WAITING_REASONS.includes(a.status.reason);
const EVENT_KINDS = {
  switch: ['切换', 'info', 'switch'], adopt: ['改用', 'info', 'switch'],
  resume: ['自动继续', 'good', 'session'], 'resume-failed': ['继续失败', 'critical', 'problem'], 'resume-blocked': ['暂不继续', 'warning', 'session'],
  'agent-waiting': ['等额度', 'warning', 'session'], 'agent-assign': ['会话换号', 'info', 'session'], 'agent-move': ['手动改绑', 'info', 'session'],
  'new-account': ['新账号', 'good', 'account'], relogin: ['重新登录', 'good', 'account'], import: ['导入', 'good', 'account'],
  remove: ['删除', '', 'account'], disable: ['停用', '', 'account'], enable: ['启用', 'good', 'account'],
  'verify-required': ['需要验证', 'critical', 'problem'], 'verify-cleared': ['验证通过', 'good', 'account'],
  'tos-suspended': ['ToS 封禁', 'critical', 'problem'], 'tier-change': ['套餐变化', 'warning', 'problem'],
  'sticky-hold': ['强粘性锁定', 'warning', 'session'],
  cooldown: ['自动冷却', 'warning', 'problem'], 'cooldown-clear': ['解除冷却', 'good', 'account'],
  'account-settings': ['账号配置', 'info', 'account'],
  invalid: ['凭证失效', 'critical', 'problem'], writeback: ['写回恢复', 'info', 'switch'], blocked: ['未切换', 'warning', 'problem'],
  'none-available': ['无可用账号', 'warning', 'problem'], 'token-missing': ['凭证缺失', 'critical', 'problem'], 'token-unknown': ['凭证异常', 'warning', 'problem'],
  retry: ['自动重试', 'info', 'session'], respawn: ['异常重启', 'warning', 'session'], 'crash-limit': ['重启上限', 'critical', 'problem'],
  config: ['设置', '', 'config'], 'proxy-upgrade': ['中间层升级', 'info', 'session'],
  warmup: ['自动预热', 'good', 'account'], 'warmup-failed': ['预热失败', 'warning', 'problem'],
  update: ['软件更新', 'good', 'config'],
};
const EVENT_FILTERS = [['all', '全部'], ['switch', '切换'], ['session', '会话'], ['account', '账号'], ['problem', '异常'], ['config', '设置']];
const SETTING_NUMBERS = ['fiveHourThreshold', 'weeklyThreshold', 'checkIntervalSec', 'busyCheckIntervalSec', 'minSwitchIntervalSec', 'maxSwitchesPerDay', 'candidateFreshSec', 'spreadMaxAccounts', 'stickyTtlHours', 'rampHours', 'rampMaxSessions', 'resumeMinGapSec', 'maxResumesPerDay', 'maxRetriesPerTurn', 'retryDelaySec', 'updateCheckIntervalSec', 'warmupIdleMin'];

const NAV_GROUPS = [
  { label: '监控', items: [['overview', '概览', 'grid'], ['accounts', '账号', 'users'], ['sessions', 'ACP 会话', 'layers'], ['swarms', '蜂群', 'swarm']] },
  { label: '记录与分析', items: [['requests', '请求记录', 'list'], ['analytics', '用量分析', 'chart'], ['events', '事件日志', 'bell']] },
  { label: '系统', items: [['settings', '设置', 'sliders']] },
];
const VIEWS = NAV_GROUPS.flatMap(g => g.items.map(([k, l]) => [k, l]));
const OUTCOMES = { ok: ['成功', 'good'], error: ['失败', 'critical'], cancelled: ['已取消', ''] };
const RANGES = [['1h', '1 小时'], ['24h', '24 小时'], ['7d', '7 天'], ['30d', '30 天']];
const ERROR_KINDS = { quota: '额度用尽', network: '网络错误', unavailable: '服务不可用', region: '地区限制', auth: '认证 / 权限', other: '其他错误' };
const REQ_RANGES = [['1h', '1 小时'], ['24h', '24 小时'], ['7d', '7 天'], ['', '全部']];
const WEEKDAYS = '日一二三四五六';
const PAGE = 100;

// ---------------------------------------------------------------- 内联 SVG 图标库

const SVG = {
  grid: '<rect width="7" height="7" x="3" y="3" rx="1.5"/><rect width="7" height="7" x="14" y="3" rx="1.5"/><rect width="7" height="7" x="14" y="14" rx="1.5"/><rect width="7" height="7" x="3" y="14" rx="1.5"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
  list: '<path d="M3 12h.01"/><path d="M3 18h.01"/><path d="M3 6h.01"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M8 6h13"/>',
  chart: '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  sliders: '<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  monitor: '<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  checkCircle: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  xCircle: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  cards: '<rect width="7" height="9" x="3" y="3" rx="1.5"/><rect width="7" height="5" x="14" y="3" rx="1.5"/><rect width="7" height="9" x="14" y="12" rx="1.5"/><rect width="7" height="5" x="3" y="16" rx="1.5"/>',
  table: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/><path d="M9 3v18"/>',
  focus: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/>',
  spread: '<path d="M16 3h5v5"/><path d="M8 3H3v5"/><path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3"/><path d="m15 9 6-6"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  chevR: '<path d="m9 18 6-6-6-6"/>',
  chevU: '<path d="m18 15-6-6-6 6"/>',
  chevD: '<path d="m6 9 6 6 6-6"/>',
  refresh: '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>',
  zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>',
  power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
  swarm: '<circle cx="12" cy="5" r="2.5"/><circle cx="5" cy="18" r="2.5"/><circle cx="19" cy="18" r="2.5"/><path d="M10.7 7.1 6.3 15.9"/><path d="M13.3 7.1 17.7 15.9"/><path d="M7.5 18h9"/>',
};
const ic = (name, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SVG[name] || ''}</svg>`;

const $ = sel => document.querySelector(sel);
const ui = {
  token: '', data: null, loadedAt: 0, online: true, refreshing: false, view: 'overview',
  accountFilter: 'all', accountSort: localStorage.getItem('agy-rotate-acct-sort') || 'index',
  accountView: localStorage.getItem('agy-rotate-acct-view') || 'cards',
  sessionAccount: 'all', sessionState: 'all', sessionSearch: '', showExited: false,
  eventFilter: 'all', eventSearch: '',
  dismissedAlerts: (() => {
    try { return new Set(JSON.parse(localStorage.getItem('agy-rotate-dismissed-alerts') || '[]')); }
    catch { return new Set(); }
  })(),
  configDirty: false, loginSession: null, flash: null,
  checkingAccounts: new Set(),
  warmingAccounts: new Set(),
  warmingAll: false,
  drawer: { type: '', id: '' },
  cmdkIndex: 0, cmdkItems: [],
  req: { filters: { range: '', account: '', outcome: '', kind: '', model: '', key: '' }, items: [], total: 0, hasMore: false, summary: null, sessions: {}, facets: { models: [], accounts: [] }, loaded: false, loading: false },
  stats: { range: '24h', data: null, at: 0 },
  overview: { data: null, at: 0 },
  acct: { email: '', range: '24h', group: 'gemini', data: null, at: 0 },
  swarmFilter: 'all', swarmSearch: '',
  swarmsList: { items: [], at: 0, loading: false },
  swarm: {
    id: '', data: null, at: 0, loading: false, boardSig: '',
    autoRefresh: true,
    boardSender: 'all', boardHideBrief: false, boardOrder: 'desc', boardSearch: '',
    expandedPosts: new Set(), killedOpen: false,
  },
  swarmTrace: { swarmId: '', member: '', data: null, limit: 80, filter: 'all', order: 'desc', loading: false, stepsSeen: 0 },
};

// ---------------------------------------------------------------- 主题切换

const THEME_OPTS = [['auto', 'monitor', '跟随系统'], ['light', 'sun', '浅色'], ['dark', 'moon', '深色']];

function applyTheme(mode) {
  const m = THEME_OPTS.some(([k]) => k === mode) ? mode : 'auto';
  if (m === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', m);
  localStorage.setItem('agy-rotate-theme', m);
  const el = $('#theme-group');
  if (el) el.innerHTML = THEME_OPTS.map(([k, icon, label]) => `<button type="button" class="${m === k ? 'on' : ''}" role="radio" aria-checked="${m === k}" data-act="theme" data-k="${k}" title="外观：${label}" aria-label="${label}">${ic(icon, 'ic-sm')}</button>`).join('');
}

// ---------------------------------------------------------------- 工具与 Token 拆分

// 外部链接只放行 http(s)：验证链接来自上游响应，不能让 javascript: 之类进 href
function safeUrl(url) {
  try { return /^https?:$/.test(new URL(String(url || '')).protocol) ? String(url) : ''; } catch { return ''; }
}

function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function summarizeError(text) {
  let s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(/^⚠\s*/, '');
  s = s.replace(/^agent executor error:\s*/i, '');
  s = s.replace(/^generating and executing:\s*/i, '');
  s = s.replace(/^request failed:\s*/i, '');
  s = s.replace(/^(?:Post|Get|Put|Delete)\s+"https?:\/\/([^/"?]+)[^"]*":\s*(.+)$/i, '$2 ($1)');
  return s;
}

function usageParts(u, estimatedTokens = 0) {
  if (u) {
    const input = Math.max(0, Number(u.input) || 0);
    const cachedRead = Math.max(0, Number(u.cachedRead) || 0);
    const rawOutput = Math.max(0, Number(u.output) || 0);
    const thought = Math.max(0, Number(u.thought) || 0);
    const estimated = Math.max(0, Number(u.estimated) || 0);
    const rawTotal = Math.max(0, Number(u.total) || 0);
    if (u.estimated === true || (rawTotal > 0 && !input && !cachedRead && !rawOutput && !thought && !estimated)) {
      return { input: 0, cachedRead: 0, output: 0, visibleOutput: 0, thought: 0, estimated: rawTotal, total: rawTotal, estimatedOnly: true };
    }
    if (u.visibleOutput !== undefined) {
      const total = rawTotal || (input + cachedRead + rawOutput + estimated);
      return { input, cachedRead, output: rawOutput, visibleOutput: Math.max(0, Number(u.visibleOutput) || 0), thought, estimated, total, estimatedOnly: false };
    }
    const sum3 = input + cachedRead + rawOutput;
    const sum4 = sum3 + thought;
    const includesThought = thought > 0 && rawTotal > 0 && rawOutput >= thought && Math.abs(sum3 - rawTotal) <= Math.abs(sum4 - rawTotal);
    const output = includesThought ? rawOutput : rawOutput + thought;
    const visibleOutput = includesThought ? rawOutput - thought : rawOutput;
    const total = rawTotal > 0 ? rawTotal : (includesThought ? sum3 : sum4);
    return { input, cachedRead, output, visibleOutput, thought, estimated: 0, total, estimatedOnly: false };
  }
  if (Number(estimatedTokens) > 0) {
    const total = Math.round(Number(estimatedTokens));
    return { input: 0, cachedRead: 0, output: 0, visibleOutput: 0, thought: 0, estimated: total, total, estimatedOnly: true };
  }
  return null;
}

function dur(ms, compact = false) {
  if (!Number.isFinite(ms)) return '—';
  let s = Math.max(0, Math.round(Math.abs(ms) / 1000));
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60);
  if (compact) {
    if (d) return `${d}d${h ? `${h}h` : ''}`;
    if (h) return `${h}h${m ? `${m}m` : ''}`;
    if (m) return `${m}m`;
    return `${s}s`;
  }
  if (d) return `${d} 天${h ? ` ${h} 小时` : ''}`;
  if (h) return `${h} 小时${m ? ` ${m} 分` : ''}`;
  if (m) return `${m} 分钟`;
  return `${s} 秒`;
}
const ago = (iso, compact = false) => {
  if (!iso) return '—';
  const diff = Date.now() - Date.parse(iso);
  if (Number.isFinite(diff) && diff >= 0 && diff < 5000) return '刚刚';
  return `${dur(diff, compact)}前`;
};
const clock = iso => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
const pct = v => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(v < 0.1 && v > 0 ? 1 : 0)}%`);
const pct1 = v => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`);
const int = v => (v === null || v === undefined ? '—' : Number(v).toLocaleString('zh-CN'));
function tok(v) {
  if (v === null || v === undefined) return '—';
  const n = Number(v);
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`;
  return String(Math.round(n));
}
function msText(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const sec = Math.round(ms / 1000);
  if (sec >= 3600) return `${Math.floor(sec / 3600)}h${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}m`;
  return `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, '0')}s`;
}
const fullTime = iso => new Date(iso).toLocaleString('zh-CN', { hour12: false });
const hms = iso => new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });

function toast(text, bad = false) {
  const el = $('#toast');
  el.className = `toast ${bad ? 'bad' : 'ok'}`;
  el.innerHTML = `${ic(bad ? 'xCircle' : 'checkCircle')}<span>${esc(text)}</span>`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add('hidden'), bad ? 5500 : 3200);
}

function legacyCopy(text) {
  // 在打开的模态 <dialog> 内创建临时输入框，避免 Top Layer 焦点隔离导致 HTTP 局域网地址复制失败
  const container = document.querySelector('dialog[open]') || document.body;
  const prev = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;left:0;top:0;width:2em;height:2em;padding:0;border:0;outline:0;box-shadow:none;background:transparent;opacity:0;font-size:16px;';
  container.appendChild(ta);
  ta.focus({ preventScroll: true });
  ta.select();
  ta.setSelectionRange(0, text.length);
  let copied = false;
  try { copied = document.execCommand('copy'); } catch { copied = false; }
  ta.remove();
  if (prev && typeof prev.focus === 'function' && container.contains(prev)) prev.focus({ preventScroll: true });
  return copied;
}

async function copyText(text, label = '已复制') {
  const value = String(text ?? '');
  let ok = false;
  if (navigator.clipboard?.writeText && window.isSecureContext) {
    try { await navigator.clipboard.writeText(value); ok = true; } catch { ok = false; }
  }
  if (!ok) ok = legacyCopy(value);
  if (ok) toast(label);
  else toast('复制失败，请手动选中复制', true);
  return ok;
}

// 自定义确认 / 输入弹窗（替代原生 window.confirm / window.prompt）
function openModal({ title, html, warn = '', danger = '', okText = '确认', okDanger = false, inputValue = null, inputPlaceholder = '' }) {
  return new Promise(resolve => {
    const dlg = $('#modal-dialog');
    $('#modal-title').textContent = title;
    $('#modal-body').innerHTML = `${html ? `<div>${html}</div>` : ''}${warn ? `<div class="modal-warn">${warn}</div>` : ''}${danger ? `<div class="modal-danger">${danger}</div>` : ''}${inputValue !== null ? `<input id="modal-input" class="input" value="${esc(inputValue)}" placeholder="${esc(inputPlaceholder)}" autocomplete="off">` : ''}`;
    const okBtn = $('#modal-ok');
    okBtn.textContent = okText;
    okBtn.className = `btn ${okDanger ? 'btn-danger-solid' : 'btn-primary'}`;
    const done = val => {
      cleanup();
      if (dlg.open) dlg.close();
      resolve(val);
    };
    const onOk = () => done(inputValue !== null ? $('#modal-input').value : true);
    const onCancel = () => done(inputValue !== null ? null : false);
    const onKey = e => { if (e.key === 'Enter' && inputValue !== null) { e.preventDefault(); onOk(); } };
    const cleanup = () => {
      okBtn.removeEventListener('click', onOk);
      $('#modal-cancel').removeEventListener('click', onCancel);
      $('#modal-close').removeEventListener('click', onCancel);
      dlg.removeEventListener('cancel', onCancel);
      dlg.removeEventListener('keydown', onKey);
    };
    okBtn.addEventListener('click', onOk);
    $('#modal-cancel').addEventListener('click', onCancel);
    $('#modal-close').addEventListener('click', onCancel);
    dlg.addEventListener('cancel', onCancel);
    dlg.addEventListener('keydown', onKey);
    dlg.showModal();
    if (inputValue !== null) { const inp = $('#modal-input'); inp.focus(); inp.select(); }
    else okBtn.focus();
  });
}

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { 'x-agy-rotate-token': ui.token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401) { showAuth(); throw new Error(json.error || '未授权'); }
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

async function busy(button, fn) {
  if (button) { button.disabled = true; button.classList.add('busy'); }
  try {
    return await fn();
  } catch (error) {
    toast(error.message, true);
    return null;
  } finally {
    if (button) { button.disabled = false; button.classList.remove('busy'); }
    await load({ force: true });
  }
}

function accountIndex(email) {
  return ui.data?.accounts.find(a => a.email === email)?.index || 0;
}
function mark(email) {
  const i = accountIndex(email);
  return `<span class="acct-mark ${i >= 1 && i <= 3 ? `c${i}` : ''}" aria-hidden="true">${i || '?'}</span>`;
}
function acct(email, extra = '', short = false) {
  const label = short ? email.split('@')[0] : email;
  return `<span class="acct" title="${esc(email)}">${mark(email)}<span class="acct-email">${esc(label)}</span>${extra}</span>`;
}
function tierPill(meta) {
  const name = meta?.paidTier || meta?.tierName || '';
  if (!name) return '';
  const cls = /ultra/i.test(name) ? 'ultra' : /pro/i.test(name) ? 'pro' : 'other';
  const short = /ultra/i.test(name) ? 'Ultra' : /pro/i.test(name) ? 'Pro' : name;
  const off = meta?.models?.disabled || [];
  const title = off.length ? `${name}；套餐不含：${off.join(', ')}` : name;
  return `<span class="tier-pill ${cls}" title="${esc(title)}">${esc(short)}</span>`;
}
function badge(label, tone = '', cls = '', title = '') {
  return `<span class="badge ${tone} ${cls}" ${title ? `title="${esc(title)}"` : ''}><span class="bdot" aria-hidden="true"></span>${esc(label)}</span>`;
}
function copyBtn(text, title = '复制') {
  return `<button type="button" class="copy-btn" data-act="copy" data-text="${esc(text)}" title="${esc(title)}" aria-label="${esc(title)}">${ic('copy', 'ic-sm')}</button>`;
}

// ---------------------------------------------------------------- 会话

function sessionName(s) {
  if (s.paseoInfo?.name) return s.paseoInfo.name.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s+/i, '') || s.paseoInfo.name;
  if (s.paseo) return `Paseo 会话 ${s.id.slice(0, 8)}`;
  if (s.id.startsWith('proc-')) return `ACP 会话（进程 ${s.id.slice(5)}）`;
  return s.id;
}
function sessionSource(s) {
  if (s.paseo) return 'Paseo';
  return s.client || 'ACP';
}
function sessionState(s) {
  if (s.waiting) return ['等额度', 'warning', '', 'waiting', '额度用尽，等待账号恢复'];
  if (!s.alive) return ['已退出', '', '', 'exited', '进程已退出'];
  if (s.paseoInfo?.status === 'error') return ['出错', 'critical', '', 'error', '上一轮返回错误'];
  if (s.busy || s.paseoInfo?.status === 'running') return ['运行中', 'good', 'running', 'running', '主轮次正在运行'];
  if (s.bgActive) return ['后台运行中', 'bg-run', '', 'bg', s.bgReason || '检测到 agy 内部子代理或后台任务仍在运行'];
  return ['空闲', '', '', 'idle', ''];
}
function shortPath(p) {
  if (!p) return '—';
  const home = (ui.data?.homes || []).find(h => p === h || p.startsWith(`${h}/`)) || p.match(/^\/home\/[^/]+/)?.[0];
  const t = home ? `~${p.slice(home.length)}` : p;
  const parts = t.split('/').filter(Boolean);
  return parts.length > 4 ? `${t.startsWith('/') ? '/' : ''}${parts[0]}/…/${parts.slice(-2).join('/')}` : t;
}
function sessionModel(s) {
  return s.model || s.paseoInfo?.model || '';
}
const outdated = s => s.alive && s.proxy && (s.proxyVersion || 1) < (ui.data?.proxyVersion || 1);

// 负载均衡模式下「当前账号」只决定命令行直接运行 agy 时用哪个号，Paseo 会话按均衡池分配，不跟随它
const isSpread = () => ui.data?.config?.assignMode === 'spread';
function activeBadge(a) {
  if (!a.active) return '';
  return isSpread() ? badge('CLI 默认', 'current', '', '负载均衡模式：命令行直接运行 agy 时用这个账号；Paseo 会话按均衡池分配，不跟随它') : badge('当前', 'current');
}
// 一行负载摘要：账号、会话数、5h 剩余（侧边栏与概览共用）
function loadRow(a, gKey) {
  const d = ui.data;
  const v = a.quota?.groups?.[gKey]?.fiveHour?.remaining;
  const cls = v === undefined ? '' : v <= winThreshold(d.config, 'fiveHour') || a.status.projected ? 'out' : v < 0.25 ? 'low' : '';
  const n = liveSessions(a.email).length;
  return `<div class="sa-row ${inPool(a) ? '' : 'outside'}" title="${esc(a.email)}：${n} 个会话${v === undefined ? '' : `，5h 剩 ${pct(v)}`}${inPool(a) ? '' : '（池外）'}">${mark(a.email)}<span class="sa-name">${esc(a.email.split('@')[0])}</span><span class="sa-n tnum">${n}</span><span class="mini-bar ${cls}"><span class="mini-bar-track"><i style="width:${((v ?? 0) * 100).toFixed(1)}%"></i></span></span></div>`;
}

// 均衡池成员：没圈定白名单时 = 全部启用账号
function inPool(a) {
  const list = ui.data?.config?.spreadAccounts || [];
  return list.length ? list.includes(a.email) : !a.disabled;
}

function liveSessions(email) {
  const rank = s => {
    const code = sessionState(s)[3];
    return code === 'running' ? 0 : code === 'bg' ? 1 : code === 'waiting' ? 2 : 3;
  };
  return ui.data.agents.filter(s => s.email === email && (s.alive || s.waiting)).sort((a, b) => rank(a) - rank(b));
}

// ---------------------------------------------------------------- 外壳：侧边栏、顶栏、提醒

function renderShellMeta() {
  if (!ui.data) return;
  const d = ui.data;
  const verEl = $('#brand-ver');
  const u = d.update;
  verEl.textContent = d.version ? `v${d.version}${u?.updateAvailable ? ' ↑' : ''}` : (d.proxyVersion ? `v${d.proxyVersion}` : '');
  verEl.classList.toggle('has-update', Boolean(u?.updateAvailable));
  verEl.title = [
    d.version ? `版本 v${d.version}` : '',
    d.proxyVersion ? `ACP 中间层 v${d.proxyVersion}` : '',
    u?.mode ? `安装方式：${u.mode}` : '',
    u?.updateAvailable ? `发现新版本 ${u.mode === 'git' && u.latestCommit ? u.latestCommit : `v${u.latestVersion}`}` : '',
  ].filter(Boolean).join(' · ');
  const pill = $('#daemon-pill');
  pill.className = `daemon-pill${ui.online ? '' : ' offline'}`;
  pill.innerHTML = `<span class="dot" aria-hidden="true"></span><span>${ui.online ? (d.daemon?.tickRunning ? '巡检中…' : `运行中${d.daemon?.nextCheckAt ? ` · 下次 ${clock(d.daemon.nextCheckAt).slice(-5)}` : ''}`) : '连接中断'}</span>`;
  const fr = $('#freshness');
  fr.className = `freshness${ui.online ? '' : ' stale'}`;
  fr.textContent = ui.loadedAt ? (ui.online ? `更新于 ${hms(new Date(ui.loadedAt).toISOString())}` : `连接中断 · 数据停在 ${hms(new Date(ui.loadedAt).toISOString())}`) : '';

  // 侧边栏底部：集中使用 = 当前账号迷你状态卡；负载均衡 = 在用账号与下一个分配
  const active = d.accounts.find(a => a.active);
  const sa = $('#sidebar-active');
  if (d.config.assignMode === 'spread') {
    const gKey = d.config.groups[0] || 'gemini';
    const used = d.accounts.filter(a => liveSessions(a.email).length).sort((x, y) => liveSessions(y.email).length - liveSessions(x.email).length);
    const poolN = d.accounts.filter(inPool).length;
    const rows = used.slice(0, 4).map(a => loadRow(a, gKey)).join('');
    const next = d.nextPick?.usable ? d.nextPick.email.split('@')[0] : '';
    sa.innerHTML = `<a href="#/accounts" style="text-decoration:none;color:inherit;display:block">
      <div class="sa-head"><span>负载均衡</span><span class="muted small">池 ${poolN} · 在用 ${used.length}</span></div>
      ${rows || '<div class="muted small">暂无在线会话</div>'}
      <div class="sa-next muted small">${next ? `下一个新会话 → <b>${esc(next)}</b>` : '暂无可分配的账号'}</div>
    </a>`;
  } else if (!active) {
    sa.innerHTML = '<div class="muted small">尚未设置当前账号</div>';
  } else {
    const gKey = d.config.groups[0] || 'gemini';
    const g = active.quota?.groups?.[gKey];
    const bar = (w, lbl) => {
      if (!w) return '';
      const v = w.remaining ?? 0;
      const cls = v <= d.config.threshold ? 'out' : v < 0.25 ? 'low' : '';
      return `<div class="mini-bar ${cls}"><div class="mini-bar-top"><span>${lbl}</span><span>${pct(v)}</span></div><div class="mini-bar-track"><i style="width:${(v * 100).toFixed(1)}%"></i></div></div>`;
    };
    sa.innerHTML = `<a href="#/account/${encodeURIComponent(active.email)}" style="text-decoration:none;color:inherit;display:block">
      <div class="sa-head"><span>当前账号</span>${tierPill(active.meta)}</div>
      <div class="sa-email">${acct(active.email, '', true)}</div>
      ${g ? `<div class="mini-bars">${bar(g.fiveHour, '5h')}${bar(g.weekly, '周')}</div>` : ''}
    </a>`;
  }
}

function renderNav() {
  const d = ui.data;
  const counts = {};
  const alerts = {};
  if (d) {
    const bad = d.accounts.filter(a => ['invalid', 'verify'].includes(a.status.reason)).length;
    counts.accounts = d.accounts.length;
    if (bad) alerts.accounts = 'alert';
    const running = d.agents.filter(s => s.alive).length;
    if (running) counts.sessions = running;
    if (d.agents.some(s => s.waiting)) alerts.sessions = 'warn';
    if (d.swarms?.total) {
      counts.swarms = d.swarms.active || d.swarms.total;
      if (d.swarms.running) alerts.swarms = 'live';
    }
  }
  const on = k => ui.view === k || (k === 'accounts' && ui.view === 'account') || (k === 'swarms' && ui.view === 'swarm');
  $('#nav').innerHTML = NAV_GROUPS.map(g => `
    <div class="nav-section">${g.label}</div>
    ${g.items.map(([k, label, icon]) => `<a href="#/${k}" class="${on(k) ? 'on' : ''}" ${on(k) ? 'aria-current="page"' : ''}>
      ${ic(icon)}<span>${label}</span>
      <span class="nav-right">${alerts[k] ? `<span class="nav-dot-${alerts[k]}"></span>` : ''}${counts[k] !== undefined ? `<span class="nav-count">${counts[k]}</span>` : ''}</span>
    </a>`).join('')}`).join('');
}

function renderPageHeader() {
  const swarmTitle = ui.swarm.data?.title || (ui.swarm.id ? `蜂群 ${ui.swarm.id.slice(0, 8)}` : '蜂群详情');
  const swarmSub = ui.swarm.data?.goal?.line || '实时成员状态、共享消息板与单节点执行轨迹';
  const titles = {
    overview: ['概览', '账号池健康度、近期用量与轮换策略'],
    accounts: ['账号', '查看各账号额度、估算容量与关联会话'],
    account: [ui.acct.email || '账号详情', '窗口容量预测、历史走势与用量明细'],
    sessions: ['ACP 会话', '按会话绑定账号、实时状态与后台活跃检测'],
    swarms: ['蜂群', 'Antigravity /swarm 实时成员状态、共享消息板与执行轨迹'],
    swarm: [swarmTitle, swarmSub],
    requests: ['请求记录', '逐轮调用明细、Token 拆分与失败诊断'],
    analytics: ['用量分析', '轮次成功率、Token 走势与缓存命中率'],
    events: ['事件日志', '切换、验证、自动继续与系统配置记录'],
    settings: ['设置', '轮换护栏、分配模式与自动继续参数'],
  };
  const [title, sub] = titles[ui.view] || ['agy-rotate', ''];
  $('#page-title').textContent = title;
  $('#page-sub').textContent = sub;
  document.title = `${title} · agy-rotate`;
}

function saveDismissedAlerts() {
  try { localStorage.setItem('agy-rotate-dismissed-alerts', JSON.stringify([...ui.dismissedAlerts].slice(-60))); } catch { /* 忽略 */ }
}

function winThreshold(cfg, win) {
  if (win === 'fiveHour') return cfg?.fiveHourThreshold ?? cfg?.threshold ?? 0.02;
  if (win === 'weekly') return cfg?.weeklyThreshold ?? cfg?.threshold ?? 0.01;
  return cfg?.threshold ?? 0.03;
}

function renderAlerts() {
  const d = ui.data;
  const items = [];
  if (d.tokenFileMissing) items.push(['token-missing', 'critical', 'agy 凭证文件不存在（可能执行过 /logout）。在账号页点「设为当前」即可恢复。']);
  else if (d.tokenFileEmail && d.active && d.tokenFileEmail !== d.active) items.push([`token-mismatch:${d.tokenFileEmail}:${d.active}`, 'warning', `凭证文件里是 ${esc(d.tokenFileEmail)}，与当前账号 ${esc(d.active)} 不一致，守护进程会在 5 秒内自动恢复。`]);
  if (d.login) items.push([`login:${d.login.since}`, 'warning', `正在终端里添加账号（开始于 ${clock(d.login.since)}），期间暂停自动轮换。`]);
  for (const a of d.accounts) {
    if (a.status.reason === 'suspended') items.push([`suspended:${a.email}:${a.meta.suspended?.at || ''}`, 'critical', `${esc(a.email)} 已被 Google 判定违反服务条款（403 ToS），已自动隔离${a.disabled ? '并停用' : ''}：${esc(a.meta.suspended?.message || '')}。申诉通过后点击「启用账号」或「重新登录」恢复。`]);
    if (a.status.reason === 'invalid') items.push([`invalid:${a.email}:${a.meta.invalid?.at || a.meta.invalid?.reason || ''}`, 'critical', `${esc(a.email)} 凭证失效：${esc(a.meta.invalid?.reason || '')}。点击「添加账号」用该账号重新登录即可修复。`]);
    if (a.status.reason === 'verify') {
      const url = safeUrl(a.meta.verification?.url);
      const lvl = a.meta.verification?.level ? `（第 ${a.meta.verification.level} 级休眠${a.status.availableAt ? `，${dur(a.status.availableAt - Date.now(), true)}后复查` : ''}）` : '';
      items.push([`verify:${a.email}:${a.meta.verification?.at || ''}`, 'critical', `${esc(a.email)} 需要 Google 账号验证${lvl}，验证前所有请求都会被拒，已自动隔离。${url ? `请在<b>登录着该账号</b>的常用设备上<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">打开验证页面 ↗</a>，` : ''}完成后点「查额度」恢复。`]);
    }
  }
  if (d.config.autoRotate && d.blocked && d.blocked !== '自动轮换已关闭') items.push([`blocked:${d.blocked}`, 'warning', `当前不会自动切换：${esc(d.blocked)}`]);
  if (d.update?.updateAvailable) {
    const u = d.update;
    const tag = u.mode === 'git' && u.latestCommit ? `${u.currentCommit || ''} → ${u.latestCommit} (v${u.latestVersion})` : `v${u.currentVersion} → v${u.latestVersion}`;
    const actionHtml = u.canAutoApply
      ? ` <button type="button" class="btn btn-xs btn-primary" data-act="update-apply" style="margin-left:6px">立即更新</button>`
      : (u.blockReason ? `（${esc(u.blockReason)}）` : '');
    items.push([
      `update:${u.latestCommit || u.latestVersion}`,
      'info',
      `发现新版本 <code>${esc(tag)}</code>${u.latestSubject ? `：${esc(u.latestSubject)}` : ''}。仅重启守护进程，不影响运行中的会话与蜂群。${actionHtml}`,
    ]);
  }
  // 清理已自动恢复/消失的历史关闭记录，保证以后再次出现新故障时仍会提醒
  const activeKeys = new Set(items.map(([k]) => k));
  let pruned = false;
  for (const k of [...ui.dismissedAlerts]) {
    if (!activeKeys.has(k)) { ui.dismissedAlerts.delete(k); pruned = true; }
  }
  if (pruned) saveDismissedAlerts();
  const visible = items.filter(([k]) => !ui.dismissedAlerts.has(k));
  $('#alerts').innerHTML = visible.map(([key, tone, html]) => `
    <div class="alert ${tone}" role="alert">
      ${ic(tone === 'info' ? 'info' : 'alert')}
      <div class="alert-body">${html}</div>
      <button type="button" class="icon-btn alert-close" data-act="dismiss-alert" data-key="${esc(key)}" title="关闭此提示" aria-label="关闭此提示">✕</button>
    </div>`).join('');
}

// ---------------------------------------------------------------- 概览页

function inlineQuotaPrev(win, threshold, isKey = true) {
  if (!win || win.remaining === null || win.remaining === undefined) return '<span class="muted">—</span>';
  const v = win.remaining;
  const cls = `${!isKey ? 'muted-bar ' : ''}${v <= threshold ? 'out' : v < 0.25 ? 'low' : ''}`;
  const reset = win.resetAt ? Date.parse(win.resetAt) - Date.now() : NaN;
  const tip = `剩余 ${pct(v)}${Number.isFinite(reset) && reset > 0 && v < 0.995 ? ` · ${dur(reset, true)} 后重置` : ' · 未使用'}`;
  return `<span class="qprev ${cls}" title="${esc(tip)}"><span class="qprev-track"><i style="width:${(v * 100).toFixed(1)}%"></i></span><span class="qprev-pct">${pct(v)}</span></span>`;
}

function renderOverview() {
  const d = ui.data;
  const activeAcct = d.accounts.find(a => a.active);
  // 与账号页「可用」同一口径：健康账号加上暂时冷却 / 等额度恢复的
  const usableAccounts = d.accounts.filter(a => isReady(a) || isWaiting(a));
  const waitingN = usableAccounts.filter(a => !isReady(a)).length;
  const running = d.agents.filter(s => s.alive);
  const bgCount = running.filter(s => !s.busy && s.bgActive).length;
  const byAccount = d.accounts.filter(a => a.sessions).map(a => `<span class="acct">${mark(a.email)}${a.sessions}</span>`).join('');
  const last = d.switches[0];
  const mainGroup = d.config.groups[0] || 'gemini';
  const ag = activeAcct?.quota?.groups?.[mainGroup];

  const miniMeter = (w, label) => {
    if (!w) return '';
    const v = w.remaining ?? 0;
    const cls = v <= d.config.threshold ? 'out' : v < 0.25 ? 'low' : '';
    return `<div class="mini-bar ${cls}"><div class="mini-bar-top"><span>${label}</span><span>${pct(v)}</span></div><div class="mini-bar-track"><i style="width:${(v * 100).toFixed(1)}%"></i></div></div>`;
  };

  const pool5 = d.capacity?.pool?.[mainGroup]?.fiveHour;
  const poolW = d.capacity?.pool?.[mainGroup]?.weekly;
  const poolValue = pool5 && (pool5.own + pool5.borrowed) ? `${tok(pool5.remainingTokens)} <span class="muted small">/ ${tok(pool5.tokens)}</span>` : '<span class="muted">估算中</span>';
  const poolSub = poolW && (poolW.own + poolW.borrowed) ? `周剩 <b>${tok(poolW.remainingTokens)}</b> / ${tok(poolW.tokens)} · ${GROUPS[mainGroup]}` : `${GROUPS[mainGroup]} 5h 池预估`;

  const ultraN = usableAccounts.filter(a => /ultra/i.test(a.meta?.paidTier || a.meta?.tierName || '')).length;
  const proN = usableAccounts.filter(a => /pro/i.test(a.meta?.paidTier || a.meta?.tierName || '')).length;
  const tierSummary = [ultraN ? `<span class="tier-pill ultra">${ultraN} Ultra</span>` : '', proN ? `<span class="tier-pill pro">${proN} Pro</span>` : ''].filter(Boolean).join('');

  const spreadUsed = d.accounts.filter(a => liveSessions(a.email).length);
  const firstTile = d.config.assignMode === 'spread'
    ? `<a class="tile tile-link" href="#/accounts">
      <div class="tile-head"><span class="tile-label">调度 · 负载均衡</span><span class="muted small">池 ${d.accounts.filter(inPool).length} 个</span></div>
      <div class="tile-value">${spreadUsed.length} <span class="muted small">个号在接会话</span></div>
      <div class="tile-load">${spreadUsed.sort((x, y) => liveSessions(y.email).length - liveSessions(x.email).length).slice(0, 4).map(a => loadRow(a, mainGroup)).join('')}</div>
      <div class="tile-sub">${d.nextPick?.usable ? `下一个新会话 → ${acct(d.nextPick.email, '', true)}` : '暂无可分配的账号'}${d.active ? ` · CLI 默认 ${esc(d.active.split('@')[0])}` : ''}</div>
    </a>`
    : `<a class="tile tile-link" href="${activeAcct ? `#/account/${encodeURIComponent(activeAcct.email)}` : '#/accounts'}">
      <div class="tile-head"><span class="tile-label">当前账号</span>${tierPill(activeAcct?.meta)}</div>
      <div class="tile-value small-value">${d.active ? acct(d.active) : '（无）'}</div>
      ${ag ? `<div class="mini-bars">${miniMeter(ag.fiveHour, '5h')}${miniMeter(ag.weekly, '周')}</div>` : ''}
      <div class="tile-sub">${last ? `最近切换 ${clock(last.at)}${last.auto ? '（自动）' : ''}` : '尚未切换过'}</div>
    </a>`;
  $('#tiles').innerHTML = `
    ${firstTile}
    <a class="tile tile-link" href="#/accounts">
      <div class="tile-head"><span class="tile-label">可用账号</span><span class="row" style="gap:4px">${tierSummary}</span></div>
      <div class="tile-value">${usableAccounts.length} <span class="muted small">/ ${d.accounts.length}${waitingN ? `（${waitingN} 个冷却中）` : ''}</span></div>
      <div class="tile-sub">${d.accounts.filter(a => !a.status.usable || a.disabled).map(a => `<span class="acct">${mark(a.email)} ${esc((ACCOUNT_STATUS[a.status.reason] || [a.status.reason])[0])}</span>`).join('') || '全部启用账号可用'}</div>
    </a>
    <a class="tile tile-link" href="#/accounts">
      <div class="tile-head"><span class="tile-label">池预估剩余（5h）</span><span class="muted small">${GROUPS[mainGroup]}</span></div>
      <div class="tile-value">${poolValue}</div>
      <div class="tile-sub">${poolSub}</div>
    </a>
    <a class="tile tile-link" href="#/sessions">
      <div class="tile-head"><span class="tile-label">在线 ACP 会话</span>${bgCount ? badge(`后台 ${bgCount}`, 'bg-run') : ''}</div>
      <div class="tile-value">${running.length}</div>
      <div class="tile-sub">${byAccount || '没有运行中的会话'}${d.agents.some(s => s.waiting) ? badge(`${d.agents.filter(s => s.waiting).length} 等额度`, 'warning') : ''}</div>
    </a>`;

  // 概览里的紧凑账号额度表（免跳转一眼扫清 + 一键切换）
  const activeFirst = [...d.accounts].filter(a => !a.disabled).sort((a, b) => (b.active - a.active) || (a.index - b.index));
  $('#overview-accounts').innerHTML = `
    <div class="panel-head">
      <h2>启用账号快览 <span class="count">${activeFirst.length}</span></h2>
      <a href="#/accounts" class="link-more">管理全部 ${d.accounts.length} 个账号 →</a>
    </div>
    <div class="table-wrap"><table class="table">
      <thead><tr><th>账号</th><th>套餐</th><th>状态</th><th>${GROUPS[mainGroup]} 5h</th><th>${GROUPS[mainGroup]} 每周</th><th class="num">会话</th><th class="num">操作</th></tr></thead>
      <tbody>${activeFirst.map(a => {
        const [stLabel, stTone] = ACCOUNT_STATUS[a.status.reason] || [a.status.reason, ''];
        const g = a.quota?.groups?.[mainGroup];
        const est = d.capacity?.accounts?.[a.email]?.[mainGroup];
        const cap5 = est?.fiveHour ? (est.fiveHour.tokens || est.fiveHour.borrowedTokens) : null;
        const capW = est?.weekly ? (est.weekly.tokens || est.weekly.borrowedTokens) : null;
        const e = encodeURIComponent(a.email);
        return `<tr class="clickable ${a.active ? 'row-active' : ''}" data-act="goto-account" data-email="${e}">
          <td>${acct(a.email)}</td>
          <td>${tierPill(a.meta)}</td>
          <td><div class="row nowrap">${activeBadge(a)}${badge(stLabel, stTone)}</div></td>
          <td>${inlineQuotaPrev(g?.fiveHour, d.config.threshold, true)}${cap5 && g?.fiveHour ? ` <span class="muted small tnum">≈${tok(cap5 * g.fiveHour.remaining)}</span>` : ''}</td>
          <td>${inlineQuotaPrev(g?.weekly, d.config.threshold, true)}${capW && g?.weekly ? ` <span class="muted small tnum">≈${tok(capW * g.weekly.remaining)}</span>` : ''}</td>
          <td class="num tnum">${a.sessions || '—'}</td>
          <td class="num nowrap">${a.active ? `<span class="muted small">${isSpread() ? 'CLI 默认' : '使用中'}</span>` : `<button class="btn btn-xs" data-act="use" data-email="${e}" ${a.status.reason === 'invalid' || a.status.reason === 'verify' ? 'disabled' : ''}>${isSpread() ? '设为 CLI 默认' : '设为当前'}</button>`}</td>
        </tr>`;
      }).join('') || '<tr><td colspan="7" class="empty">暂无启用账号</td></tr>'}</tbody>
    </table></div>`;

  renderMode();
}

const MODES = {
  fill: { title: '集中使用', tag: '推荐', icon: 'focus', desc: '新会话都用当前账号，用完了才整体换到下一个号。除换号过渡期外，同一时刻只有一个号在用，风控风险最低。' },
  spread: { title: '负载均衡', tag: '会话粘性', icon: 'spread', desc: '新会话按 5h 速率与余量在均衡池中分摊，已建立会话强粘性固定在原账号（重启/续聊不跳号、保缓存），仅异常时才换号。' },
};
function renderMode() {
  const cfg = ui.data.config;
  const inUse = ui.data.accounts.filter(a => a.sessions).length;
  const spreadList = cfg.spreadAccounts || [];
  const poolAccts = spreadList.length ? ui.data.accounts.filter(a => spreadList.includes(a.email)) : ui.data.accounts.filter(a => !a.disabled);
  const poolHealthy = poolAccts.filter(a => a.status.usable && !a.disabled).length;
  const poolCooling = poolAccts.filter(a => a.status.reason === 'cooling').length;
  const poolPills = ui.data.accounts.filter(a => !['invalid', 'suspended'].includes(a.status.reason)).map(a => {
    const on = a.inSpreadPool;
    const e = encodeURIComponent(a.email);
    const short = a.email.split('@')[0];
    const extra = a.disabled ? '（停用）' : a.status.reason === 'cooling' ? '（冷却）' : '';
    return `<button type="button" class="chip ${on ? 'on' : ''}" data-act="toggle-pool" data-email="${e}" title="${esc(`${on ? '点击移出均衡池' : '点击加入均衡池'} · ${a.email}${a.effectiveProxyDisplay ? ` · 代理 ${a.effectiveProxyDisplay}` : ''}`)}">${mark(a.email)}${esc(short)}${extra}</button>`;
  }).join('');
  const warmupCustomN = ui.data.accounts.filter(a => a.autoWarmup === true).length;
  const warmupIdleLabel = cfg.warmupIdleMin && cfg.warmupIdleMin !== 60 ? `${cfg.warmupIdleMin} 分钟` : '1 小时';
  $('#mode-bar').innerHTML = `
    <div class="mode-head">
      <div><h2>账号使用方式与自动化</h2><span class="muted small">使用方式仅影响之后新开或重启的 ACP 会话；已在运行的会话保持原账号（已隔离每账号 installation_id）</span></div>
      <div class="mode-toggles">
        <label class="mode-toggle-item" title="当前账号额度用尽时自动切换到下一个可用账号">
          <span>自动轮换</span>
          <span class="switch"><input type="checkbox" data-act="auto-rotate" ${cfg.autoRotate ? 'checked' : ''}><i></i></span>
        </label>
        <label class="mode-toggle-item" title="会话因额度耗尽中断时自动换号并发送继续">
          <span>自动继续</span>
          <span class="switch"><input type="checkbox" data-act="auto-resume" ${cfg.autoResume ? 'checked' : ''}><i></i></span>
        </label>
        <label class="mode-toggle-item" title="默认关闭；开启后额度重置满 ${warmupIdleLabel} 无真实使用时，自动发极轻请求启动 5h / 每周窗口计时（也可按账号单独开关）">
          <span>重置预热${!cfg.autoWarmup && warmupCustomN ? `（${warmupCustomN} 号）` : ''}</span>
          <span class="switch"><input type="checkbox" data-act="auto-warmup" ${cfg.autoWarmup ? 'checked' : ''}><i></i></span>
        </label>
        ${warmupAllBtn()}
      </div>
    </div>
    <div class="mode-options" role="radiogroup" aria-label="账号使用方式">
      ${Object.entries(MODES).map(([k, m]) => `<button type="button" class="mode-option ${cfg.assignMode === k ? 'on' : ''}" role="radio" aria-checked="${cfg.assignMode === k}" data-act="mode" data-mode="${k}">
        <span class="mode-icon" aria-hidden="true">${ic(m.icon)}</span>
        <span class="mode-text"><span class="mode-title">${m.title}<span class="mode-tag ${k}">${m.tag}</span>${cfg.assignMode === k ? '<span class="mode-current">✓ 当前</span>' : ''}</span><span class="mode-desc">${m.desc}</span></span>
      </button>`).join('')}
    </div>
    ${cfg.assignMode === 'spread' || spreadList.length ? `<div class="mode-extra ${cfg.assignMode !== 'spread' ? 'mode-extra-muted' : ''}">
      <div class="row" style="width:100%;justify-content:space-between;flex-wrap:wrap;gap:8px">
        <div class="row" style="flex-wrap:wrap;gap:10px">
          <label class="toggle">同时最多 <input class="input" type="number" min="1" max="${Math.max(1, ui.data.accounts.length)}" value="${cfg.spreadMaxAccounts}" data-act="spread-max" style="width:64px"> 个账号</label>
          <label class="mode-toggle-item" title="开启后同一会话与跨进程按对话 ID 续聊始终固定在同一健康账号，保留提示词缓存">
            <span>会话粘性${cfg.stickySessions !== false ? (cfg.stickyTtlHours > 0 ? `（${cfg.stickyTtlHours >= 24 && cfg.stickyTtlHours % 24 === 0 ? `${cfg.stickyTtlHours / 24}天` : `${cfg.stickyTtlHours}h`}）` : '（永久）') : ''}</span>
            <span class="switch"><input type="checkbox" data-act="sticky-sessions" ${cfg.stickySessions !== false ? 'checked' : ''}><i></i></span>
          </label>
          ${cfg.stickySessions !== false ? `<label class="mode-toggle-item" title="开启（默认）：粘性账号不可用时自动切到池内其他健康账号；关闭：强粘性锁，禁止自动切号，仅允许手动改绑">
            <span>${cfg.stickyFailover === false ? '仅手动切号' : '异常自动切'}</span>
            <span class="switch"><input type="checkbox" data-act="sticky-failover" ${cfg.stickyFailover !== false ? 'checked' : ''}><i></i></span>
          </label>` : ''}
          <span class="muted small">${spreadList.length ? `均衡池已指定 ${spreadList.length} 个（健康 ${poolHealthy}${poolCooling ? ` · 冷却 ${poolCooling}` : ''}）` : `未限定白名单（全部启用号均可参与 · 当前在跑 ${inUse} 个）`}</span>
          ${cfg.spreadProxyDisplay ? `<span class="proxy-pill">池代理 ${esc(cfg.spreadProxyDisplay)}</span>` : ''}
        </div>
        <a href="#/settings" class="link-more small">池代理与爬坡设置 →</a>
      </div>
      <div class="spread-picker-bar"><span class="small muted">指定均衡池：</span>${poolPills || '<span class="muted small">暂无可选账号</span>'}</div>
      ${cfg.assignMode === 'spread' ? '<span class="mode-risk"><b>风控提示</b>：已自动隔离每账号 <code>installation_id</code> 并统一 CLI 身份；但同出口 IP 并发仍存在关联风险，建议<b>排除个人主力号</b>、控制 2–3 个号并发，或为账号/池配置独立代理。</span>' : ''}
    </div>` : ''}`;
}

// ---------------------------------------------------------------- 账号页（池总览 + 卡片 / 表格双视图）

function meterHtml(win, label, threshold, isKey = false, { winName = 'fiveHour', checkedAt = '', warmedAt = '' } = {}) {
  const { remaining, resetAt } = win;
  const v = remaining ?? 0;
  const level = remaining === null || remaining === undefined ? '' : remaining <= threshold ? 'out' : remaining < 0.25 ? 'low' : '';
  const lvl = level === 'out' ? '用尽' : level === 'low' ? '偏低' : '';
  const rstMs = resetAt ? Date.parse(resetAt) : NaN;
  const reset = Number.isFinite(rstMs) ? rstMs - Date.now() : NaN;
  const span = winName === 'weekly' ? 7 * 86400_000 : 5 * 3600_000;
  const checkedMs = checkedAt ? Date.parse(checkedAt) : Date.now();
  const warmedMs = warmedAt ? Date.parse(warmedAt) : 0;
  const recentlyWarmed = warmedMs > 0 && Number.isFinite(rstMs) && warmedMs >= rstMs - span - 10 * 60_000 && warmedMs <= rstMs;
  const isFloating = v >= 1 - 1e-7 && (!Number.isFinite(rstMs) || Math.abs((rstMs - checkedMs) - span) <= 15 * 60_000) && !recentlyWarmed;
  const started = Number.isFinite(reset) && reset > 0 && (v < 1 - 1e-7 || !isFloating);
  const sub = started ? `${dur(reset, true)} 后重置` : '未使用';
  return `<div class="meter ${isKey ? 'key' : ''} ${level}" title="${esc(`${label}：剩余 ${pct(remaining)}；重置于 ${clock(resetAt)}`)}">
    <div class="meter-top"><span>${label}</span><span><span class="lvl">${lvl}</span> <span class="pct">${pct(remaining)}</span></span></div>
    <div class="meter-track" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(v * 100)}" aria-label="${esc(label)} 剩余"><div class="meter-fill" style="width:${(v * 100).toFixed(1)}%"></div></div>
    <div class="meter-sub">${sub}</div></div>`;
}

function quotaHtml(a, cfg) {
  const groups = a.quota?.groups;
  if (!groups || !Object.keys(groups).length) return `<div class="quota-empty">${a.status.reason === 'verify' ? '需要完成 Google 验证后才能查额度' : a.status.reason === 'suspended' ? 'Google ToS 已封禁此账号' : '还没查过额度，点击「查额度」获取'}</div>`;
  const checkedAt = a.quota?.checkedAt || '';
  const warmedAt = a.meta?.warmup?.lastAt || '';
  return `<div class="quota">${Object.entries(GROUPS).filter(([g]) => groups[g]).map(([g, name]) => {
    const key = cfg.groups.includes(g);
    const winEntries = Object.entries(WINDOWS).filter(([w]) => groups[g][w]);
    const wins = winEntries.map(([w, label]) => meterHtml(groups[g][w], label, winThreshold(cfg, w), key, { winName: w, checkedAt, warmedAt: a.meta?.warmup?.lastGroup === g ? warmedAt : '' })).join('');
    return `<div class="quota-name ${key ? 'key' : ''}">${name}${key ? ' *' : ''}</div><div class="quota-wins ${winEntries.length === 1 ? 'single' : ''}">${wins}</div>`;
  }).join('')}</div>`;
}

function checkQuotaBtn(email, cls = 'btn btn-sm') {
  const e = encodeURIComponent(email);
  if (ui.checkingAccounts.has(email)) {
    return `<button type="button" class="${cls} busy" data-act="check" data-email="${e}" disabled>${ic('refresh', 'ic-sm spin')}查询中…</button>`;
  }
  return `<button type="button" class="${cls}" data-act="check" data-email="${e}">查额度</button>`;
}

function warmupNowBtn(a, cls = 'btn btn-sm', label = '预热') {
  const blocked = ['invalid', 'verify', 'suspended'].includes(a.status.reason) || a.disabled;
  const e = encodeURIComponent(a.email);
  if (ui.warmingAccounts.has(a.email)) {
    return `<button type="button" class="${cls} busy" data-act="warmup-now" data-email="${e}" disabled>${ic('refresh', 'ic-sm spin')}预热中…</button>`;
  }
  const lastTip = a.meta?.warmup?.lastAt ? `（上次预热 ${clock(a.meta.warmup.lastAt)}）` : '';
  return `<button type="button" class="${cls}" data-act="warmup-now" data-email="${e}" ${blocked ? 'disabled' : ''} title="${esc(`立即向该账号发一条极轻请求，主动启动 5h / 每周窗口计时${lastTip}`)}">${ic('zap', 'ic-sm')}${label}</button>`;
}

function warmupAllBtn(cls = 'btn btn-sm') {
  if (ui.warmingAll) {
    return `<button type="button" class="${cls} busy" data-act="warmup-all" disabled>${ic('refresh', 'ic-sm spin')}批量预热中…</button>`;
  }
  return `<button type="button" class="${cls}" data-act="warmup-all" title="立即扫描并预热所有满额且尚未开始计时的健康账号（已在计时的账号会自动跳过）">${ic('zap', 'ic-sm')}立即预热满额</button>`;
}

function formatQuotaBrief(q) {
  const g = q?.groups || {};
  const parts = Object.entries(GROUPS).filter(([k]) => g[k]).map(([k, name]) => {
    const wins = Object.entries(WINDOWS).filter(([w]) => g[k][w]).map(([w, wl]) => `${wl === '5 小时' ? '5h' : '周'} ${pct(g[k][w].remaining)}`);
    return `${name} ${wins.join(' / ')}`;
  });
  return parts.join(' · ');
}

// 负载均衡模式：池外账号（或不可用账号）上还挂着会话时，一键按均衡规则分回池里
function rebalanceBtn(a, size = 'btn-sm') {
  const n = liveSessions(a.email).filter(s => !s.pinned).length;
  if (!isSpread() || !n || (inPool(a) && a.status.usable && !a.disabled)) return '';
  return `<button type="button" class="btn ${size}" data-act="rebalance" data-from="${encodeURIComponent(a.email)}" title="把这 ${n} 个会话按负载均衡规则分到均衡池里的健康账号（不中断运行中的轮次，下一轮开始前自动切换；手动固定的会话不动）">迁回均衡池 ${n}</button>`;
}

function accountSessionsHtml(a) {
  const list = liveSessions(a.email);
  const shown = list.slice(0, 4);
  const rows = shown.map(s => {
    const [label, tone, cls, , tip] = sessionState(s);
    const pending = s.pendingSwitchFrom ? badge('待切', 'current', '', `当前进程仍持有 ${s.pendingSwitchFrom}，下一轮开始前自动切至 ${s.email}`) : '';
    return `<div class="srow" data-act="goto-session" data-id="${esc(s.id)}" title="${esc(s.cwd || '')}"><span class="src">${esc(sessionSource(s))}</span><span class="sname">${esc(sessionName(s))}</span>${pending}${badge(label, tone, cls, tip)}</div>`;
  }).join('');
  const active = ui.data?.active;
  const activeObj = active && ui.data.accounts.find(x => x.email === active);
  const canMigrate = !isSpread() && Boolean(list.length && active && a.email !== active && activeObj?.status?.usable && !activeObj.disabled);
  const migrateBtn = canMigrate ? `<button type="button" class="btn btn-xs" data-act="migrate-agents" data-from="${encodeURIComponent(a.email)}" data-to="${encodeURIComponent(active)}" title="将这 ${list.length} 个会话改绑到当前账号 ${esc(active)}（不中断正在运行的轮次，下一轮自动生效）">切到当前</button>` : '';
  const more = list.length > shown.length ? `<button class="btn btn-xs" data-act="filter-account" data-email="${esc(a.email)}">查看全部 ${list.length} 个会话</button>` : '';
  return `<div class="asessions"><div class="asessions-head"><span>关联会话 ${list.length}</span><span class="row">${migrateBtn}${isSpread() && !inPool(a) && list.length ? rebalanceBtn(a, 'btn-xs') : ''}${list.length ? `<a href="#/sessions" data-act="filter-account" data-email="${esc(a.email)}">会话表</a>` : ''}<a href="#/requests" data-act="requests-account" data-email="${esc(a.email)}">请求记录</a></span></div>
    ${rows || '<div class="asessions-empty">没有运行中的会话</div>'}${more}</div>`;
}

function capacityLine(a) {
  const g = ui.data.config.groups.find(x => a.quota?.groups?.[x]) || 'gemini';
  const est = ui.data.capacity?.accounts?.[a.email]?.[g];
  if (!est) return '';
  const part = (w, label) => {
    const e = est[w];
    if (!e) return '';
    const cap = e.tokens || e.borrowedTokens;
    if (!cap) return `<span>${label} <span class="muted">估算中</span></span>`;
    const prefix = e.fit === 'ok' ? '' : '≈';
    const tip = e.fit === 'ok'
      ? `实测拟合 · 80% 区间 ${tok(e.tokensLo)} – ${tok(e.tokensHi)}`
      : e.fit === 'derived'
        ? `由${e.derivedFrom === 'fiveHour' ? '5 小时' : '每周'}容量按稳定比例（${e.windowRatio?.toFixed(1)}×）推算`
        : '本账号数据不足，按同套餐账号中位数估算';
    return `<span title="${esc(tip)}">${label} <b>${tok(cap * e.remaining)}</b>/${prefix}${tok(cap)}</span>`;
  };
  return `<a class="capline" href="#/account/${encodeURIComponent(a.email)}"><span class="capline-vals"><span class="muted">${GROUPS[g]} 预估</span>${part('fiveHour', '5h')}${part('weekly', '周')}</span><span class="go">详情 ${ic('chevR', 'ic-sm')}</span></a>`;
}

function renderPool() {
  const d = ui.data;
  const pool = d.capacity?.pool || {};
  const usableAccounts = d.accounts.filter(a => isReady(a) || isWaiting(a));
  const ultraN = usableAccounts.filter(a => /ultra/i.test(a.meta?.paidTier || a.meta?.tierName || '')).length;
  const proN = usableAccounts.filter(a => /pro/i.test(a.meta?.paidTier || a.meta?.tierName || '')).length;
  const mainGroup = d.config.groups[0] || 'gemini';
  const winBox = (win, wl) => {
    const p = pool[mainGroup]?.[win];
    if (!p || !(p.own + p.borrowed)) {
      return `<div class="pool-stat"><div class="pool-stat-top"><span class="k">${GROUPS[mainGroup]} · ${wl}合计</span></div><div class="muted small">积累用量与额度读数中…</div></div>`;
    }
    const ratio = p.tokens > 0 ? Math.min(1, p.remainingTokens / p.tokens) : 0;
    const cls = ratio <= d.config.threshold ? 'out' : ratio < 0.25 ? 'low' : 'key';
    const parts = [];
    if (p.fitted) parts.push(`${p.fitted} 实测`);
    if (p.derived) parts.push(`${p.derived} 比例推算`);
    if (p.borrowed) parts.push(`${p.borrowed} 同套餐`);
    if (p.missing) parts.push(`${p.missing} 未计入`);
    return `<div class="pool-stat">
      <div class="pool-stat-top"><span class="k">${GROUPS[mainGroup]} · ${wl}池预估</span><span class="tnum small muted">剩 ${pct(ratio)}</span></div>
      <div><span class="big">${tok(p.remainingTokens)}</span> <span class="muted small">/ ${tok(p.tokens)} token</span></div>
      <div class="meter ${cls}"><div class="meter-track"><div class="meter-fill" style="width:${(ratio * 100).toFixed(1)}%"></div></div></div>
      <div class="muted small">${parts.join(' · ') || `${p.own} 自身估算`}</div>
    </div>`;
  };
  $('#pool').innerHTML = `
    <div class="panel-head"><h2>账号池总览（估算）</h2><span class="muted small">汇总全部启用且可用账号的估算容量；点击任意账号查看详细拟合依据</span></div>
    <div class="pool-bar">
      <div class="pool-stat">
        <div class="pool-stat-top"><span class="k">可用账号</span><span class="small muted">共 ${d.accounts.length} 个</span></div>
        <div><span class="big">${usableAccounts.length}</span> <span class="muted small">个参与轮换</span></div>
        <div class="pool-tiers">${ultraN ? `<span class="tier-pill ultra">${ultraN} Google AI Ultra</span>` : ''}${proN ? `<span class="tier-pill pro">${proN} Google AI Pro</span>` : ''}</div>
      </div>
      ${winBox('fiveHour', '5 小时')}
      ${winBox('weekly', '每周')}
    </div>`;
}

function accountMenu(a, down = false) {
  const e = encodeURIComponent(a.email);
  const warmupBlocked = ['invalid', 'verify', 'suspended'].includes(a.status.reason) || a.disabled;
  return `<details class="more ${down ? 'menu-down' : ''}"><summary class="btn btn-sm" aria-label="更多操作">${ic('more', 'ic-sm')}</summary><div class="menu">
    <button data-act="acct-settings" data-email="${e}">${ic('sliders', 'ic-sm')}代理与均衡配置</button>
    <button data-act="toggle-pool" data-email="${e}">${ic('spread', 'ic-sm')}${a.inSpreadPool ? '移出负载均衡池' : '加入负载均衡池'}</button>
    <button data-act="toggle-warmup" data-email="${e}">${ic('zap', 'ic-sm')}${a.effectiveWarmup ? '关闭重置预热' : '开启重置预热'}</button>
    <button data-act="warmup-now" data-email="${e}" ${warmupBlocked ? 'disabled' : ''}>${ic('refresh', 'ic-sm')}立即预热窗口</button>
    ${isSpread() && !a.active ? `<button data-act="use" data-email="${e}" ${['invalid', 'verify', 'suspended'].includes(a.status.reason) || a.disabled ? 'disabled' : ''}>${ic('monitor', 'ic-sm')}设为 CLI 默认账号</button>` : ''}
    ${a.status.reason === 'cooling' ? `<button data-act="clear-cooldown" data-email="${e}">${ic('zap', 'ic-sm')}清除冷却状态</button>` : ''}
    <button data-act="copy" data-text="${esc(a.email)}">${ic('copy', 'ic-sm')}复制邮箱</button>
    <button data-act="note" data-email="${e}" data-note="${esc(a.note || '')}">${ic('edit', 'ic-sm')}编辑备注</button>
    <button data-act="relogin" data-email="${e}">${ic('refresh', 'ic-sm')}重新登录</button>
    <button data-act="${a.disabled ? 'enable' : 'disable'}" data-email="${e}">${ic('power', 'ic-sm')}${a.disabled ? '启用账号' : '停用（不参与轮换）'}</button>
    ${a.active ? '' : `<div class="menu-sep"></div><button class="danger" data-act="delete" data-email="${e}">${ic('trash', 'ic-sm')}从账号池删除</button>`}
  </div></details>`;
}

// 账号异常原因：卡片里逐条展示，账号页顶部按类汇总。一个账号可以同时有多条（如已停用 + 凭证失效）
const ISSUE_KINDS = {
  suspended: ['ToS 封禁', 'critical'], invalid: ['凭证失效', 'critical'], verify: ['需要验证', 'critical'],
  quota: ['额度限流', 'warning'], region: ['地区限制', 'warning'], cooling: ['故障冷却', 'warning'],
  tier: ['套餐不含模型', 'warning'], starter: ['Starter 不调度', 'neutral'], query: ['查询失败', 'warning'], disabled: ['已停用', 'neutral'],
};
const REGION_ERR_RE = /location is not supported|not currently available in your location/i;

// 去掉 agy 报错里固定的前后缀，只留原因和恢复时间
function issueText(s) {
  return String(s || '').replace(/^⚠\s*/, '').replace(/\s*Please upgrade your subscription to increase your limits\.?/i, '').replace(/[.:]*\s*RESOURCE_EXHAU\S*$/, '').trim();
}

// 未到期的冷却（账号级、组级与额度硬限流 quotaHolds），同组取最晚到期的
function activeCooldowns(meta, now = Date.now()) {
  const list = [];
  const add = (c, group) => {
    const untilMs = Date.parse(c?.until || 0);
    if (untilMs > now) list.push({ ...c, group, untilMs });
  };
  add(meta?.cooldown, '');
  for (const [g, c] of Object.entries(meta?.groupCooldowns || {})) add(c, g);
  for (const [g, h] of Object.entries(meta?.quotaHolds || {})) add({ kind: 'quota_exhausted', reason: '额度耗尽', ...h }, g);
  list.sort((x, y) => y.untilMs - x.untilMs);
  return list.filter((c, i) => list.findIndex(o => o.group === c.group) === i);
}

function accountIssues(a) {
  const m = a.meta || {};
  const issues = [];
  const push = (kind, detail, extra = {}) => issues.push({ kind, label: ISSUE_KINDS[kind][0], tone: ISSUE_KINDS[kind][1], detail: String(detail || ''), ...extra });
  // 只看最近一次查询之后的报错；之后查成功过就不算
  const err = a.quota?.error && Date.parse(a.quota.errorAt || 0) > Date.parse(a.quota.checkedAt || 0) ? a.quota.error : '';
  if (m.suspended) push('suspended', m.suspended.message || 'Google 判定违反服务条款');
  if (m.invalid || /invalid_grant/i.test(err)) push('invalid', `登录凭证已被吊销或过期，需要重新登录（${m.invalid?.reason || err}）`, { act: 'relogin' });
  if (m.verification) push('verify', m.verification.message || '需要完成 Google 账号验证', { url: safeUrl(m.verification.url), until: Date.parse(m.verification.until || 0) || null });
  for (const c of activeCooldowns(m)) {
    const kind = ['quota_exhausted', 'rate_limited'].includes(c.kind) ? 'quota' : c.kind === 'region' ? 'region' : 'cooling';
    const where = c.group ? `${GROUPS[c.group] || c.group} ` : '';
    const hard = /Individual quota reached|Resets in/i.test(c.detail || '');
    const head = kind === 'quota' ? `${where}${hard ? '被 Google 硬限流，到点前汇总可能显示有余量' : '额度耗尽'}` : `${where}${c.reason || c.kind || '冷却'}`;
    push(kind, c.detail ? `${head}（${issueText(c.detail)}）` : head, { until: c.untilMs, act: 'clear-cooldown' });
  }
  if (a.status.reason === 'exhausted' && !issues.some(i => i.kind === 'quota')) push('quota', a.status.projected ? '按当前消耗速度，下次读数前就会用到预留线，已提前停用（读数还有余量）' : '额度汇总显示已用尽', { until: a.status.availableAt || null });
  if (REGION_ERR_RE.test(err) && !issues.some(i => i.kind === 'region')) push('region', `出网节点所在地区被 Google 拒绝，换代理或稍后重试（${err}）`);
  const off = m.models?.disabled?.length ? `，不含 ${m.models.disabled.join('、')}` : '';
  // 按套餐判断而不是 status：已停用的 Starter 号状态显示「已停用」，也要归到这一类
  if (/starter/i.test(m.paidTier || '') && !ui.data?.config?.scheduleStarter) push('starter', `${m.paidTier}：默认不参与轮换与会话分配${off}（设置里可放开）`);
  else if (off) push('tier', `${m.paidTier || '当前套餐'}${off}，用这些模型的会话不会分到这里`);
  if (err && !/invalid_grant/i.test(err) && !REGION_ERR_RE.test(err)) push('query', `最近一次额度查询失败（${err}）`);
  if (a.disabled) push('disabled', '不参与轮换与会话分配');
  return issues;
}

// 卡片里的异常原因列表；「已停用」右上角徽章已经显示，这里不重复
function issuesHtml(a) {
  const list = accountIssues(a).filter(i => i.kind !== 'disabled');
  if (!list.length) return '';
  const e = encodeURIComponent(a.email);
  return `<div class="issue-list">${list.map(i => `<div class="issue ${i.tone}">
    <span class="issue-kind">${esc(i.label)}</span>
    <span class="issue-detail" title="${esc(i.detail)}">${esc(i.detail)}</span>
    ${i.until ? `<span class="issue-until tnum">${dur(i.until - Date.now(), true)}后恢复</span>` : ''}
    ${i.act === 'clear-cooldown' ? `<button type="button" class="btn btn-xs" data-act="clear-cooldown" data-email="${e}">清除冷却</button>` : ''}
    ${i.act === 'relogin' ? `<button type="button" class="btn btn-xs" data-act="relogin" data-email="${e}">重新登录</button>` : ''}
    ${i.url ? `<a class="btn btn-xs" href="${esc(i.url)}" target="_blank" rel="noopener">去验证</a>` : ''}
  </div>`).join('')}</div>`;
}

// 账号页顶部：按异常原因分类计数，点一下只看这一类，再点取消
function renderIssueSummary(accounts) {
  const box = $('#account-issues');
  if (!box) return;
  const counts = {};
  for (const a of accounts) for (const k of new Set(accountIssues(a).map(i => i.kind))) counts[k] = (counts[k] || 0) + 1;
  const kinds = Object.keys(ISSUE_KINDS).filter(k => counts[k]);
  box.classList.toggle('hidden', !kinds.length);
  box.innerHTML = kinds.length ? `<span class="issue-summary-label">异常原因</span>${kinds.map(k => {
    const on = ui.accountFilter === `issue:${k}`;
    return `<button type="button" class="chip issue-chip ${ISSUE_KINDS[k][1]} ${on ? 'on' : ''}" data-act="acct-filter" data-k="${on ? 'all' : `issue:${k}`}" title="${on ? '取消筛选' : `只看「${ISSUE_KINDS[k][0]}」的账号`}"><span class="idot" aria-hidden="true"></span>${ISSUE_KINDS[k][0]} ${counts[k]}</button>`;
  }).join('')}` : '';
}

// ---------------------------------------------------------------- 调度视图：哪些号在接活、各挂了多少会话、额度还能撑多久

// 会话按状态计数：负载条分段 + 文字计数（同一个会话只算一种状态；「下一轮切入」单独计，不和状态混在一个图形里）
const SCHED_STATES = [['running', '运行'], ['bg', '后台'], ['waiting', '等额度'], ['idle', '空闲']];

// 5h 剩余 + 预留线刻度 + 消耗速度（正在服务的账号才有）
function schedQuota(a, cfg) {
  const g = cfg.groups[0] || 'gemini';
  const w = a.quota?.groups?.[g]?.fiveHour;
  if (!w || !Number.isFinite(w.remaining)) return '<div class="sched-quota muted small">额度未知</div>';
  const thr = winThreshold(cfg, 'fiveHour');
  const v = w.remaining;
  const cls = v <= thr || a.status.projected ? 'out' : v < 0.25 ? 'low' : '';
  const busyNow = Date.now() - (Date.parse(a.meta?.lastServedAt || 0) || 0) < 5 * 60_000;
  const rate = busyNow ? a.quota?.burn?.[g]?.fiveHour?.perMin : 0;
  let note = '';
  if (a.status.projected) note = '<span class="sched-burn out">预计到线 · 已提前停用</span>';
  else if (rate > 0) {
    const eta = (v - thr) / rate;
    note = `<span class="sched-burn ${eta < 15 ? 'low' : ''}" title="最近两次读数算出的消耗速度">−${(rate * 100).toFixed(rate < 0.01 ? 2 : 1)}%/分${eta > 0 && eta < 600 ? ` · 约 ${Math.round(eta)} 分到线` : ''}</span>`;
  }
  return `<div class="sched-quota ${cls}" title="${GROUPS[g]} 5 小时剩 ${pct(v)}，预留线 ${pct(thr)}${w.resetAt ? `，${dur(Date.parse(w.resetAt) - Date.now(), true)}后重置` : ''}">
    <div class="sched-track"><i style="width:${(v * 100).toFixed(1)}%"></i><b style="left:${(thr * 100).toFixed(1)}%"></b></div>
    <span class="sched-pct tnum">${pct(v)}</span>${note}
  </div>`;
}

function schedRow(a, cfg, { next = false, outside = false, maxLoad = 1 } = {}) {
  const list = liveSessions(a.email);
  const counts = { running: 0, bg: 0, waiting: 0, idle: 0 };
  for (const s of list) {
    const code = sessionState(s)[3];
    counts[code in counts ? code : 'idle'] += 1;
  }
  const pend = list.filter(s => s.pendingSwitchFrom);
  const pendFrom = [...new Set(pend.map(s => s.pendingSwitchFrom.split('@')[0]))];
  const [label, tone] = ACCOUNT_STATUS[a.status.reason] || [a.status.reason, ''];
  const avail = a.status.availableAt ? ` ${dur(a.status.availableAt - Date.now(), true)}` : '';
  const cap = a.effectiveMaxSessions ? `上限 ${a.effectiveMaxSessions}` : '';
  // 负载条：长度按会话数在各行之间可比，分段是各状态占比
  const width = list.length ? Math.max(4, (list.length / maxLoad) * 100) : 0;
  const segs = SCHED_STATES.filter(([k]) => counts[k]).map(([k, lbl]) => `<i class="ls ${k}" style="flex:${counts[k]}" title="${lbl} ${counts[k]}"></i>`).join('');
  const nums = SCHED_STATES.filter(([k]) => counts[k]).map(([k, lbl]) => `<span class="ln ${k}"><i></i>${lbl} <b>${counts[k]}</b></span>`).join('');
  const pendTip = `这 ${pend.length} 个会话已改绑到这里，但本轮还在 ${pendFrom.join('、')} 上跑，下一轮开始前切过来`;
  const load = list.length
    ? `<div class="sched-bar-row"><div class="sched-bar" style="width:${width.toFixed(1)}%">${segs}</div><span class="sched-total tnum">${list.length}</span></div>
      <div class="sched-nums">${nums}${pend.length ? `<span class="ln pend" title="${esc(pendTip)}">↪ 下一轮切入 <b>${pend.length}</b></span>` : ''}${cap ? `<span class="muted">${cap}</span>` : ''}</div>`
    : `<div class="sched-nums"><span class="muted">没有会话${cap ? ` · ${cap}` : ''}</span></div>`;
  const e = encodeURIComponent(a.email);
  return `<div class="sched-row ${next ? 'is-next' : ''} ${outside ? 'is-outside' : ''} ${a.status.usable && !a.disabled ? '' : 'is-off'}">
    <a class="sched-acct" href="#/account/${e}">${acct(a.email, '', true)}${tierPill(a.meta)}</a>
    <div class="sched-state">${badge(label + avail, tone, '', a.status.cooldown?.reason || a.status.detail || '')}${next ? '<span class="sched-next" title="按当前规则，下一个新建的 Paseo 会话会分到这里">← 下一个新会话</span>' : ''}</div>
    <div class="sched-load">${load}</div>
    ${schedQuota(a, cfg)}
    <div class="sched-act">${outside ? rebalanceBtn(a, 'btn-xs') : ''}</div>
  </div>`;
}

function renderSchedule() {
  const host = $('#schedule');
  if (!host) return;
  const d = ui.data;
  const cfg = d.config;
  const spread = cfg.assignMode === 'spread';
  const next = d.nextPick?.usable ? d.nextPick.email : '';
  const live = d.agents.filter(s => s.alive || s.waiting);
  const order = a => (isReady(a) ? 0 : isWaiting(a) ? 1 : 2);
  const byLoad = (x, y) => (order(x) - order(y)) || (liveSessions(y.email).length - liveSessions(x.email).length) || (x.index - y.index);
  let main;
  let rest;
  if (spread) {
    main = d.accounts.filter(a => inPool(a)).sort(byLoad);
    rest = d.accounts.filter(a => !inPool(a) && liveSessions(a.email).length).sort(byLoad);
  } else {
    const active = d.accounts.find(a => a.active);
    const others = d.accounts.filter(a => !a.active && liveSessions(a.email).length).sort(byLoad);
    main = [active, ...others].filter(Boolean);
    rest = [];
  }
  const inUse = main.filter(a => liveSessions(a.email).length).length;
  const maxLoad = Math.max(1, ...[...main, ...rest].map(a => liveSessions(a.email).length));
  const restN = rest.reduce((n, a) => n + liveSessions(a.email).length, 0);
  const modeSeg = Object.entries(MODES).map(([k, m]) => `<button type="button" class="${cfg.assignMode === k ? 'on' : ''}" role="radio" aria-checked="${cfg.assignMode === k}" data-act="mode" data-mode="${k}">${ic(m.icon, 'ic-sm')}<span>${m.title}</span></button>`).join('');
  const warmupCustomN = d.accounts.filter(a => a.autoWarmup === true).length;
  const warmupIdleLabel = cfg.warmupIdleMin && cfg.warmupIdleMin !== 60 ? `${cfg.warmupIdleMin} 分钟` : '1 小时';
  const warmupGlobalSwitch = `<label class="mode-toggle-item" title="默认关闭；一键开启后，账号额度重置满 ${warmupIdleLabel} 无真实使用时自动发极轻请求启动窗口计时（也可按账号单独开关）">
    <span>重置预热${!cfg.autoWarmup && warmupCustomN ? `（${warmupCustomN} 号）` : ''}</span>
    <span class="switch"><input type="checkbox" data-act="auto-warmup" ${cfg.autoWarmup ? 'checked' : ''}><i></i></span>
  </label>`;
  const facts = spread
    ? [`均衡池 <b>${main.length}</b> 个号`, `在用 <b>${inUse}</b> 个（最多同时 ${cfg.spreadMaxAccounts}）`, `在线会话 <b>${live.length}</b>`, cfg.autoRotate ? '' : '<span class="warn-text">自动换号已关闭</span>']
    : [`当前账号 <b>${d.active ? esc(d.active.split('@')[0]) : '无'}</b>`, `在线会话 <b>${live.length}</b>`, cfg.autoRotate ? '用完自动整体换号' : '<span class="warn-text">自动换号已关闭</span>'];
  host.innerHTML = `<div class="panel-head">
      <h2>调度 <span class="muted small">${spread ? '新会话分给池里负载最轻的健康账号，老会话粘在原账号' : '所有会话集中在当前账号，用完整体换下一个'}</span></h2>
      <div class="row" style="gap:10px;flex-wrap:wrap">${warmupGlobalSwitch}${warmupAllBtn()}<div class="segmented" role="radiogroup" aria-label="账号使用方式">${modeSeg}</div></div>
    </div>
    <div class="sched-facts">${facts.filter(Boolean).map(f => `<span>${f}</span>`).join('')}${next ? `<span>下一个新会话 → <b>${esc(next.split('@')[0])}</b></span>` : '<span class="warn-text">暂无可分配的账号</span>'}
      <span class="sched-legend" aria-hidden="true"><span class="sched-legend-thr"><b></b>额度条上的红线 = 预留线（到线即停用）</span></span></div>
    <div class="sched-rows">${main.map(a => schedRow(a, cfg, { next: a.email === next, maxLoad })).join('') || '<div class="empty">均衡池里没有账号，在账号卡片上点「+ 均衡池」加入</div>'}</div>
    ${rest.length ? `<div class="sched-outside-head"><span>池外仍挂着 <b>${restN}</b> 个会话</span><span class="muted small">之前分配的会话会粘在原账号（保提示词缓存），不会自动迁走；需要时点「迁回均衡池」</span></div>
    <div class="sched-rows">${rest.map(a => schedRow(a, cfg, { outside: true, maxLoad })).join('')}</div>` : ''}`;
}

function renderAccounts() {
  renderPool();
  renderSchedule();
  const d = ui.data;
  const readyN = d.accounts.filter(isReady).length;
  const waitingN = d.accounts.filter(isWaiting).length;
  const poolN = d.accounts.filter(a => a.inSpreadPool).length;
  const offN = d.accounts.length - readyN - waitingN;
  $('#account-filters').innerHTML = [
    ['all', `全部 ${d.accounts.length}`, ''],
    ['usable', `可用 ${readyN + waitingN}`, waitingN ? `${readyN} 个立即可用，${waitingN} 个冷却中（到点自动恢复）` : ''],
    ...(waitingN ? [['waiting', `冷却中 ${waitingN}`, '账号健康，暂时冷却或额度用尽，到点自动恢复']] : []),
    ...(poolN ? [['pool', `均衡池 ${poolN}`, '']] : []),
    ...(offN ? [['off', `停用/异常 ${offN}`, '停用、凭证失效、封禁、需要验证或 Starter 不调度，需要人工处理']] : []),
  ].map(([k, label, tip]) => `<button class="chip ${ui.accountFilter === k ? 'on' : ''}" data-act="acct-filter" data-k="${k}" ${tip ? `title="${esc(tip)}"` : ''}>${label}</button>`).join('');
  renderIssueSummary(d.accounts);
  $('#account-sort').value = ui.accountSort;
  $('#account-view-mode').innerHTML = [
    ['cards', 'cards', '卡片'],
    ['table', 'table', '表格'],
  ].map(([k, icon, label]) => `<button type="button" class="${ui.accountView === k ? 'on' : ''}" role="radio" aria-checked="${ui.accountView === k}" data-act="acct-view" data-k="${k}" title="${label}视图">${ic(icon, 'ic-sm')}<span>${label}</span></button>`).join('');

  const mainGroup = d.config.groups[0] || 'gemini';
  const filtered = d.accounts.filter(a => {
    if (ui.accountFilter === 'usable') return isReady(a) || isWaiting(a);
    if (ui.accountFilter === 'waiting') return isWaiting(a);
    if (ui.accountFilter === 'pool') return a.inSpreadPool;
    if (ui.accountFilter === 'off') return !isReady(a) && !isWaiting(a);
    if (ui.accountFilter.startsWith('issue:')) return accountIssues(a).some(i => i.kind === ui.accountFilter.slice(6));
    return true;
  }).sort((a, b) => {
    if (ui.accountSort === 'quota') {
      const qa = a.disabled ? -1 : (a.quota?.groups?.[mainGroup]?.fiveHour?.remaining ?? -0.5);
      const qb = b.disabled ? -1 : (b.quota?.groups?.[mainGroup]?.fiveHour?.remaining ?? -0.5);
      return qb - qa || a.index - b.index;
    }
    if (ui.accountSort === 'sessions') return (b.sessions - a.sessions) || (b.active - a.active) || (a.index - b.index);
    return a.index - b.index;
  });

  $('#accounts-count').textContent = filtered.length === d.accounts.length ? d.accounts.length : `${filtered.length} / ${d.accounts.length}`;
  $('#threshold-label').textContent = `5h ${pct(winThreshold(d.config, 'fiveHour'))} / 周 ${pct(winThreshold(d.config, 'weekly'))}`;
  const host = $('#accounts');

  if (!filtered.length) {
    host.innerHTML = '<div class="empty">没有符合筛选条件的账号。点击右上角「添加账号」加入新账号。</div>';
    return;
  }

  const proxyTag = a => {
    if (a.hasProxy) return `<span class="proxy-pill" title="账号独立代理：${esc(a.proxyDisplay)}">${a.proxyDisplay === 'direct' ? '直连' : `代理 ${esc(a.proxyDisplay.replace(/^https?:\/\//, ''))}`}</span>`;
    if (a.effectiveProxySource === 'pool' && a.effectiveProxyDisplay) return `<span class="proxy-pill pool-proxy" title="继承负载均衡池代理：${esc(a.effectiveProxyDisplay)}">池代理</span>`;
    return '';
  };

  if (ui.accountView === 'table') {
    host.innerHTML = `<div class="table-wrap"><table class="table accounts-table">
      <thead><tr><th>账号</th><th>状态</th><th>${GROUPS[mainGroup]} 5h</th><th>${GROUPS[mainGroup]} 每周</th><th>Claude/GPT</th><th class="num">会话</th><th>查询于</th><th class="num">操作</th></tr></thead>
      <tbody>${filtered.map(a => {
        const [label, tone] = ACCOUNT_STATUS[a.status.reason] || [a.status.reason, ''];
        const avail = a.status.availableAt ? ` ${dur(a.status.availableAt - Date.now(), true)}` : '';
        const e = encodeURIComponent(a.email);
        const g = a.quota?.groups?.[mainGroup];
        const gp = a.quota?.groups?.partner;
        const est = d.capacity?.accounts?.[a.email]?.[mainGroup];
        const cap5 = est?.fiveHour ? (est.fiveHour.tokens || est.fiveHour.borrowedTokens) : null;
        const capW = est?.weekly ? (est.weekly.tokens || est.weekly.borrowedTokens) : null;
        const blockedUse = ['invalid', 'verify', 'suspended'].includes(a.status.reason) || a.disabled;
        return `<tr class="clickable ${a.active ? 'row-active' : ''} ${a.disabled || !a.status.usable ? 'row-off' : ''}" data-act="goto-account" data-email="${e}">
          <td><div>${acct(a.email)}</div><div class="acct-sub">${tierPill(a.meta)}${a.inSpreadPool ? '<span class="pool-pill">均衡池</span>' : ''}${proxyTag(a)}${a.note ? `<span class="muted small">${esc(a.note)}</span>` : ''}</div></td>
          <td><div class="row nowrap">${activeBadge(a)}${badge(label + avail, tone, '', a.status.cooldown?.reason || a.status.detail || '')}</div>${accountIssues(a).filter(i => i.kind !== 'disabled').map(i => `<div class="issue-line ${i.tone}" title="${esc(i.detail)}"><b>${esc(i.label)}</b> ${esc(i.detail)}</div>`).join('')}</td>
          <td>${inlineQuotaPrev(g?.fiveHour, winThreshold(d.config, 'fiveHour'), true)}${cap5 && g?.fiveHour ? `<div class="muted small tnum">剩 ${tok(cap5 * g.fiveHour.remaining)} / ${tok(cap5)}</div>` : ''}</td>
          <td>${inlineQuotaPrev(g?.weekly, winThreshold(d.config, 'weekly'), true)}${capW && g?.weekly ? `<div class="muted small tnum">剩 ${tok(capW * g.weekly.remaining)} / ${tok(capW)}</div>` : ''}</td>
          <td>${inlineQuotaPrev(gp?.fiveHour, winThreshold(d.config, 'fiveHour'), false)}</td>
          <td class="num tnum">${a.sessions || '—'}</td>
          <td class="small muted nowrap">${ago(a.quota?.checkedAt, true)}</td>
          <td class="num"><div class="row nowrap" style="justify-content:flex-end">
            ${a.status.reason === 'cooling' ? `<button class="btn btn-sm" data-act="clear-cooldown" data-email="${e}">清冷却</button>` : ''}
            ${a.active || isSpread() ? rebalanceBtn(a) : `<button class="btn btn-sm btn-primary" data-act="use" data-email="${e}" ${blockedUse ? 'disabled' : ''}>设为当前</button>`}
            ${!blockedUse && a.status.reason !== 'starter' ? warmupNowBtn(a) : ''}
            ${checkQuotaBtn(a.email)}
            ${accountMenu(a, true)}
          </div></td>
        </tr>`;
      }).join('')}</tbody>
    </table></div>`;
    return;
  }

  const otherLiveCount = d.active ? d.agents.filter(s => (s.alive || s.waiting) && s.email !== d.active).length : 0;
  host.innerHTML = `<div class="account-grid">${filtered.map(a => {
    const [label, tone] = ACCOUNT_STATUS[a.status.reason] || [a.status.reason, ''];
    const e = encodeURIComponent(a.email);
    const avail = a.status.availableAt ? ` · ${dur(a.status.availableAt - Date.now(), true)}后恢复` : '';
    const err = a.quota?.error && Date.parse(a.quota.errorAt) > Date.parse(a.quota.checkedAt || 0)
      ? ` · <span class="warn-text" title="${esc(a.quota.error)}">${ago(a.quota.errorAt, true)}查询失败</span>`
      : '';
    const pullBtn = a.active && otherLiveCount > 0 && a.status.usable && !a.disabled
      ? `<button type="button" class="btn btn-sm" data-act="migrate-agents" data-to="${e}" title="把仍绑在其他账号上的 ${otherLiveCount} 个会话改绑到当前账号（不中断运行中的轮次，下一轮自动生效）">迁入 ${otherLiveCount} 个会话</button>`
      : '';
    const blockedUse = ['invalid', 'verify', 'suspended'].includes(a.status.reason) || a.disabled;
    const poolBtn = `<button type="button" class="pool-pill-btn ${a.inSpreadPool ? 'on' : ''}" data-act="toggle-pool" data-email="${e}" title="${a.inSpreadPool ? '已在负载均衡池中，点击移出' : '点击加入负载均衡池'}">${a.inSpreadPool ? '✓ 均衡池' : '+ 均衡池'}</button>`;
    const wmSrc = a.autoWarmup === true ? '本账号单独开启' : a.autoWarmup === false ? '本账号单独关闭' : (d.config.autoWarmup ? '跟随全局开启' : '跟随全局关闭');
    const wmLast = a.meta?.warmup?.lastAt ? `；上次预热 ${clock(a.meta.warmup.lastAt)}（${a.meta.warmup.lastModel || ''}）` : '';
    const warmupBtn = !a.disabled && !['invalid', 'verify', 'suspended', 'starter'].includes(a.status.reason)
      ? `<button type="button" class="pool-pill-btn ${a.effectiveWarmup ? 'on' : ''}" data-act="toggle-warmup" data-email="${e}" title="${esc(`重置自动预热：${wmSrc}${wmLast}；点击切换`)}">${a.effectiveWarmup ? '✓ 预热' : '+ 预热'}</button>`
      : '';
    const capPill = a.isRamping && a.effectiveMaxSessions
      ? `<span class="ramp-pill" title="新号 24h 爬坡期保护，最多承接 ${a.effectiveMaxSessions} 个并发会话">爬坡 ≤${a.effectiveMaxSessions}</span>`
      : (a.maxSessions ? `<span class="ramp-pill" title="单账号最大并发会话上限">上限 ${a.maxSessions}</span>` : '');
    return `<article class="acard ${a.active ? 'is-active' : ''} ${a.disabled || !a.status.usable ? 'is-off' : ''}" id="acct-${a.index}">
      <div class="acard-head">
        <div style="min-width:0">
          <a class="acard-title" href="#/account/${e}" title="查看账号详情：额度预测、走势与用量">${acct(a.email)}${ic('chevR', 'ic-sm muted')}</a>
          <div class="acard-meta">${tierPill(a.meta)}${poolBtn}${warmupBtn}${proxyTag(a)}${capPill}<span>${esc(a.meta.project || '项目未知')}</span></div>
        </div>
        <div class="acard-badges">${activeBadge(a)}${badge(label + avail, tone)}</div>
      </div>
      ${issuesHtml(a)}
      ${a.note ? `<div class="acard-note">${esc(a.note)}</div>` : ''}
      ${quotaHtml(a, d.config)}
      ${capacityLine(a)}
      ${accountSessionsHtml(a)}
      <div class="acard-foot">
        <span class="acard-foot-meta" title="${esc(`额度查询于 ${a.quota?.checkedAt ? fullTime(a.quota.checkedAt) : '未查询'}${a.quota?.error ? `\n最近报错：${a.quota.error}` : ''}`)}">查于 ${ago(a.quota?.checkedAt, true)}${err}</span>
        <div class="acard-actions">
          ${isSpread() ? rebalanceBtn(a) : a.active ? pullBtn : `<button class="btn btn-sm btn-primary" data-act="use" data-email="${e}" ${blockedUse ? 'disabled' : ''}>设为当前</button>`}
          ${!blockedUse && a.status.reason !== 'starter' ? warmupNowBtn(a) : ''}
          ${checkQuotaBtn(a.email)}
          ${accountMenu(a)}
        </div>
      </div>
    </article>`;
  }).join('')}</div>`;
}

// ---------------------------------------------------------------- 会话页

function renderSessions() {
  const d = ui.data;
  const baseList = d.agents.filter(s => ui.showExited || s.alive || s.waiting);
  const stateCounts = { all: baseList.length, running: 0, bg: 0, waiting: 0, idle: 0 };
  for (const s of baseList) {
    const code = sessionState(s)[3];
    if (stateCounts[code] !== undefined) stateCounts[code] += 1;
  }
  $('#session-state-filters').innerHTML = [
    ['all', '全部'],
    ['running', '运行中'],
    ['bg', '后台运行中'],
    ['waiting', '等额度'],
    ['idle', '空闲'],
  ].filter(([k]) => k === 'all' || stateCounts[k] > 0)
    .map(([k, lbl]) => `<button class="chip ${ui.sessionState === k ? 'on' : ''}" data-act="session-state" data-k="${k}">${lbl} ${stateCounts[k]}</button>`).join('');

  const acctCounts = {};
  for (const s of baseList) acctCounts[s.email] = (acctCounts[s.email] || 0) + 1;
  const activeObj = d.active && d.accounts.find(x => x.email === d.active);
  const otherLive = d.active ? baseList.filter(s => (s.alive || s.waiting) && s.email !== d.active).length : 0;
  const migrateAllChip = !isSpread() && otherLive > 0 && activeObj?.status?.usable && !activeObj.disabled
    ? `<button type="button" class="btn btn-xs btn-primary" style="margin-left:auto" data-act="migrate-agents" data-to="${encodeURIComponent(d.active)}" title="把仍绑在其他账号上的 ${otherLive} 个会话切到当前账号 ${esc(d.active)}（下一轮开始前自动生效）">把其他 ${otherLive} 个会话切到当前</button>`
    : '';
  $('#session-filters').innerHTML = [
    `<button class="chip ${ui.sessionAccount === 'all' ? 'on' : ''}" data-act="filter-account" data-email="all">全部账号 ${baseList.length}</button>`,
    ...d.accounts.filter(a => acctCounts[a.email] > 0 || ui.sessionAccount === a.email).map(a => `<button class="chip ${ui.sessionAccount === a.email ? 'on' : ''}" data-act="filter-account" data-email="${esc(a.email)}">${mark(a.email)}${esc(a.email.split('@')[0])} ${acctCounts[a.email] || 0}</button>`),
    migrateAllChip,
  ].join('');
  const exitedCheckbox = document.querySelector('[data-act="show-exited"]');
  if (exitedCheckbox) exitedCheckbox.checked = ui.showExited;

  const q = ui.sessionSearch.trim().toLowerCase();
  const rows = baseList
    .filter(s => ui.sessionAccount === 'all' || s.email === ui.sessionAccount)
    .filter(s => ui.sessionState === 'all' || sessionState(s)[3] === ui.sessionState)
    .filter(s => !q || `${sessionName(s)} ${s.id} ${s.cwd || ''} ${s.email}`.toLowerCase().includes(q));
  $('#sessions-count').textContent = rows.length;
  const options = email => d.accounts.map(a => `<option value="${esc(a.email)}" ${a.email === email ? 'selected' : ''} ${a.email !== email && (!a.status.usable || a.disabled) ? 'disabled' : ''}>${a.index}. ${esc(a.email.split('@')[0])}${a.status.usable ? '' : `（${(ACCOUNT_STATUS[a.status.reason] || [''])[0]}）`}</option>`).join('');
  $('#sessions tbody').innerHTML = rows.map(s => {
    const [label, tone, cls, , tip] = sessionState(s);
    const resumes = (s.resumes || []).filter(t => Date.now() - Date.parse(t) < 86400_000).length;
    const id = encodeURIComponent(s.id);
    const liveTok = s.busy && s.live?.tokens ? ` · ≈${tok(s.live.tokens)}` : '';
    const activity = s.busy
      ? `进行中 ${dur(Date.now() - Date.parse(s.lastPromptAt || s.startedAt), true)}${liveTok}`
      : ago(s.lastActivityAt || s.lastTurnEndAt || s.lastPromptAt || s.startedAt, true);
    const model = sessionModel(s);
    const sw = d.swarms?.byKey?.[s.id];
    return `<tr data-session="${esc(s.id)}" class="${s.alive ? '' : 'exited'} ${ui.flash === s.id ? 'flash' : ''}">
      <td><div class="sess-name" title="${esc(sessionName(s))}">${esc(sessionName(s))}</div>
        <div class="sess-sub"><span class="src">${esc(sessionSource(s))}</span><code title="${esc(`${s.id}${s.alive && s.pid ? ` · PID ${s.pid}` : ''}`)}">${esc(s.id.slice(0, 8))}</code>${s.cwd ? `<span class="cwd-inline" title="${esc(s.cwd)}">${esc(shortPath(s.cwd))}</span>` : ''}</div></td>
      <td>${s.alive ? `<span class="acct" title="${esc(s.email)}">${mark(s.email)}<select class="input acct-select" data-act="move" data-id="${id}" aria-label="改绑账号">${options(s.email)}</select></span>` : acct(s.email, '', true)}</td>
      <td><div class="row nowrap">${badge(label, tone, cls, tip)}${s.pendingSwitchFrom ? badge('待下轮切换', 'current', '', `当前进程仍运行 ${s.pendingSwitchFrom}，下一轮发消息前自动切至 ${s.email}`) : ''}${s.pinned ? badge('固定', 'neutral', '', `手动固定在 ${s.email}`) : (s.strictSticky ? badge('强粘性', 'warning', '', `强粘性锁：固定在 ${s.email}，即使账号不可用也不自动切号，仅允许手动改绑`) : (s.stickyActive ? badge('粘性', 'neutral', '', `负载均衡会话粘性：固定在 ${s.email}，保留提示词缓存；原账号不可用时自动切到健康账号`) : ''))}${outdated(s) ? badge(`v${s.proxyVersion || 1}`, 'warning', '', `中间层版本 v${s.proxyVersion || 1}（最新 v${d.proxyVersion}）`) : ''}</div></td>
      <td class="nowrap">${model ? `<span class="model-pill" title="${esc(model)}">${esc(model)}</span>` : '<span class="muted">—</span>'}</td>
      <td class="small nowrap tnum" title="${esc(s.bgReason || '')}">${esc(activity)}</td>
      <td class="num">${resumes || '—'}</td>
      <td class="num"><div class="row nowrap" style="justify-content:flex-end">
        ${sw ? `<a class="btn btn-sm btn-swarm" href="#/swarm/${encodeURIComponent(sw.id)}" title="${esc(`蜂群：${sw.title}（${sw.working} 执行中 · ${sw.waiting} 等待 · ${sw.boardCount} 条消息）`)}">${ic('swarm', 'ic-sm')}蜂群${sw.working ? ` · ${sw.working}` : ''}</a>` : ''}
        <button class="btn btn-sm" data-act="requests-session" data-id="${id}" title="查看该会话的请求记录">请求</button>
        ${outdated(s) && s.paseo ? `<button class="btn btn-sm" data-act="upgrade-agent" data-id="${id}" title="检查无后台活动后重新拉起以升级中间层">升级</button>` : ''}
        ${s.paseo && (s.alive || s.waiting) ? `<button class="btn btn-sm" data-act="resume-agent" data-id="${id}" title="换到有额度的账号，重启该会话并发送继续">换号继续</button>` : ''}
        ${!s.alive ? `<button class="btn btn-sm btn-danger" data-act="forget-agent" data-id="${id}">清除</button>` : ''}
      </div></td></tr>`;
  }).join('') || `<tr><td colspan="7" class="empty">${d.agents.length ? '没有符合筛选条件的会话' : 'Paseo 用 agy-rotate paseo install 接入；编辑器等 ACP 客户端把启动命令换成 agy-rotate acp。'}</td></tr>`;
}

// ---------------------------------------------------------------- 设置与事件

function updateThresholdPreview() {
  const form = $('#config-form');
  const setPrev = (inp, pre) => {
    if (!inp || !pre) return;
    const v = Number(inp.value);
    pre.textContent = Number.isFinite(v) ? `= ${(v * 100).toFixed(v * 100 % 1 ? 1 : 0)}%` : '';
  };
  setPrev(form?.fiveHourThreshold, $('#five-hour-threshold-preview'));
  setPrev(form?.weeklyThreshold, $('#weekly-threshold-preview'));
}

function renderUpdateStatus() {
  const box = $('#update-status-box');
  const applyBtn = $('#btn-update-apply');
  const u = ui.data?.update;
  if (!box || !u) return;
  const modeLabels = { git: 'Git 仓库', npm: u.global === false ? 'npm 包（非全局）' : 'npm 包', standalone: '独立目录' };
  const regSources = { env: '环境变量', publishConfig: '发布配置', install: '安装来源', 'npm-config': 'npm 配置', default: '默认' };
  const stateBadge = u.restarting
    ? badge('重启生效中…', 'warning')
    : u.updating
      ? badge('更新中…', 'warning')
      : u.checking
        ? badge('检查中…', 'current')
        : u.updateAvailable
          ? badge(u.canAutoApply ? '有新版本可更新' : '有新版本（受限）', u.canAutoApply ? 'current' : 'warning')
          : badge('已是最新', 'good');
  const curText = `v${u.currentVersion || ui.data.version || '—'}${u.mode === 'git' && u.currentCommit ? ` (${u.currentCommit}${u.branch ? ` · ${u.branch}` : ''}${u.dirty ? ' · dirty' : ''})` : ''}`;
  const latestText = u.mode === 'git' && u.latestCommit
    ? `v${u.latestVersion} (${u.latestCommit}${u.behind ? ` · 落后 ${u.behind} 个提交` : ''})`
    : `v${u.latestVersion || u.currentVersion || '—'}`;
  box.innerHTML = `
    <div class="update-status-row">
      <div class="row">${stateBadge}<span class="src">${esc(modeLabels[u.mode] || u.mode)}</span><code class="small">${esc(u.packageName || 'agy-rotate')}</code></div>
      <div class="muted small tnum">${u.checkedAt ? `上次检查 ${ago(u.checkedAt, true)}` : '尚未检查'}${u.lastUpdatedAt ? ` · 上次更新 ${clock(u.lastUpdatedAt)}` : ''}</div>
    </div>
    <div class="update-status-meta small">
      <span>当前 <b>${esc(curText)}</b></span>
      <span>最新 <b>${esc(latestText)}</b></span>
      <span>中间层 <code>v${esc(ui.data.proxyVersion || '—')}</code></span>
      ${u.mode === 'npm' && u.registry ? `<span title="按${esc(regSources[u.registrySource] || u.registrySource || '')}确定">更新源 <code>${esc(u.registry)}</code></span>` : ''}
    </div>
    ${u.latestSubject && u.updateAvailable ? `<div class="muted small">最新提交：${esc(u.latestSubject)}</div>` : ''}
    ${u.blockReason ? `<div class="small" style="color:var(--warning)">${esc(u.blockReason)}</div>` : ''}
    ${u.lastError ? `<div class="small" style="color:var(--critical)">上次错误：${esc(u.lastError)}</div>` : ''}`;
  if (applyBtn) {
    applyBtn.disabled = !u.updateAvailable || !u.canAutoApply || Boolean(u.updating || u.restarting);
    applyBtn.textContent = u.restarting ? '重启中…' : u.updating ? '更新中…' : '立即更新';
  }
}

function renderConfig() {
  renderUpdateStatus();
  if (ui.configDirty) return;
  const cfg = ui.data.config;
  const form = $('#config-form');
  form.autoRotate.checked = cfg.autoRotate;
  if (form.autoWarmup) form.autoWarmup.checked = Boolean(cfg.autoWarmup);
  form.autoResume.checked = cfg.autoResume;
  form.proxyAutoUpgrade.checked = cfg.proxyAutoUpgrade !== false;
  if (form.autoUpdate) form.autoUpdate.checked = cfg.autoUpdate !== false;
  if (form.stickySessions) form.stickySessions.checked = cfg.stickySessions !== false;
  if (form.stickyFailover) form.stickyFailover.checked = cfg.stickyFailover !== false;
  if (form.cooldownEnabled) form.cooldownEnabled.checked = cfg.cooldownEnabled !== false;
  if (form.tosAutoDisable) form.tosAutoDisable.checked = cfg.tosAutoDisable !== false;
  if (form.scheduleStarter) form.scheduleStarter.checked = Boolean(cfg.scheduleStarter);
  if (form.spreadProxyUrl) form.spreadProxyUrl.value = cfg.spreadProxyDisplay || '';
  for (const g of Object.keys(GROUPS)) form[`group-${g}`].checked = cfg.groups.includes(g);
  for (const r of form.assignMode) r.checked = r.value === cfg.assignMode;
  for (const k of SETTING_NUMBERS) if (form[k]) form[k].value = cfg[k];
  form.resumePrompt.value = cfg.resumePrompt;
  form.retryPrompt.value = cfg.retryPrompt;
  const picker = $('#spread-accounts-picker');
  if (picker) {
    const selected = new Set(cfg.spreadAccounts || []);
    picker.innerHTML = (ui.data.accounts || []).map(a => {
      const checked = selected.has(a.email) ? 'checked' : '';
      const short = a.email.split('@')[0];
      const st = a.disabled ? ' · 停用' : a.status.reason === 'invalid' ? ' · 失效' : a.status.reason === 'suspended' ? ' · 封禁' : '';
      return `<label class="check-pill" title="${esc(a.email)}"><input type="checkbox" name="spread-account" value="${esc(a.email)}" ${checked}><span>${esc(short)}${st}</span></label>`;
    }).join('') || '<span class="muted small">暂无账号</span>';
  }
  updateThresholdPreview();
}

function eventItem(e) {
  const [label, tone] = EVENT_KINDS[e.type] || [e.type, ''];
  return `<li><span class="t" title="${esc(fullTime(e.at))}">${clock(e.at)}</span><span class="k ${tone}"><span class="bdot" aria-hidden="true"></span>${esc(label)}</span><span>${esc(e.message)}</span></li>`;
}

function renderEvents() {
  $('#overview-events').innerHTML = ui.data.events.slice(0, 6).map(eventItem).join('') || '<li class="muted">暂无事件</li>';
  $('#event-filters').innerHTML = EVENT_FILTERS.map(([k, label]) => `<button class="chip ${ui.eventFilter === k ? 'on' : ''}" data-act="event-filter" data-k="${k}">${label}</button>`).join('');
  const q = ui.eventSearch.trim().toLowerCase();
  const list = ui.data.events.filter(e =>
    (ui.eventFilter === 'all' || (EVENT_KINDS[e.type] || [])[2] === ui.eventFilter)
    && (!q || `${e.type} ${e.message} ${e.email || ''} ${e.agentId || ''}`.toLowerCase().includes(q)));
  $('#events').innerHTML = list.map(eventItem).join('') || '<li class="muted">没有匹配的事件</li>';
}

function render() {
  const rb = $('#btn-refresh-all');
  if (rb && ui.data?.accounts) {
    const skip = ui.data.accounts.filter(refreshSkipped).length;
    rb.title = `逐个查询 ${ui.data.accounts.length - skip} 个健康账号的额度（串行，间隔 1–3 秒）${skip ? `；跳过 ${skip} 个停用 / 封禁 / 异常账号，右侧下拉可刷新全部` : ''}`;
  }
  renderShellMeta();
  renderNav();
  renderPageHeader();
  renderAlerts();
  renderOverview();
  renderAccounts();
  renderSessions();
  renderConfig();
  renderEvents();
  renderOutdatedNotice();
}

// ---------------------------------------------------------------- 路由与视图切换

function viewFromHash() {
  const m = location.hash.match(/^#\/(\w+)(?:\/([^?#]+))?/);
  const v = m?.[1];
  if (v === 'account' && m[2]) {
    const email = decodeURIComponent(m[2]);
    if (email !== ui.acct.email) Object.assign(ui.acct, { email, data: null, at: 0 });
    return 'account';
  }
  if (v === 'swarm' && m[2]) {
    const sid = decodeURIComponent(m[2]);
    if (sid !== ui.swarm.id) {
      Object.assign(ui.swarm, {
        id: sid, data: null, at: 0, loading: false, boardSig: '',
        boardSender: 'all', boardHideBrief: false, boardOrder: 'desc', boardSearch: '',
        expandedPosts: new Set(), killedOpen: false,
      });
    }
    return 'swarm';
  }
  return VIEWS.some(([k]) => k === v) ? v : 'overview';
}
function go(view) {
  closeSidebar();
  if (location.hash !== `#/${view}`) location.hash = `#/${view}`;
}
function showView() {
  closeDrawer();
  for (const el of document.querySelectorAll('.view')) el.classList.toggle('hidden', el.dataset.view !== ui.view);
  renderNav();
  renderPageHeader();
}

function loadViewData({ entering = false } = {}) {
  if (!ui.token) return;
  if (ui.view === 'overview' && (entering || Date.now() - ui.overview.at > 30_000)) loadOverviewStats();
  if (ui.view === 'requests' && (entering || !ui.req.loaded || ui.req.items.length <= PAGE)) loadRequests({ quiet: !entering && ui.req.loaded });
  if (ui.view === 'analytics' && (entering || Date.now() - ui.stats.at > 30_000)) loadStats();
  if (ui.view === 'account') {
    if (entering || Date.now() - ui.acct.at > 30_000) loadAccount();
    else renderAccountDetail();
  }
  if (ui.view === 'swarms' && (entering || Date.now() - ui.swarmsList.at > 10_000)) loadSwarms({ quiet: !entering && ui.swarmsList.at > 0 });
  if (ui.view === 'swarm') loadSwarmDetail({ quiet: !entering && Boolean(ui.swarm.data) });
}

// ---------------------------------------------------------------- 概览：近 24 小时用量

async function loadOverviewStats() {
  try {
    ui.overview.data = await api('GET', '/api/stats?range=24h');
    ui.overview.at = Date.now();
    renderOverviewUsage();
  } catch { /* 下一轮再试 */ }
}

function kpi(label, value, sub = '', title = '') {
  return `<div class="tile" ${title ? `title="${esc(title)}"` : ''}><div class="tile-label">${label}</div><div class="tile-value">${value}</div><div class="tile-sub">${sub}</div></div>`;
}
function outputSubText(t) {
  return t.thought ? `输出 ${tok(t.output)}（含思考 ${tok(t.thought)}）` : `输出 ${tok(t.output)}`;
}

function renderOverviewUsage() {
  const s = ui.overview.data;
  if (!s) return;
  const t = s.totals;
  const body = t.attempts
    ? `<div class="kpis-inline">
        ${kpi('轮次', int(s.turns.total), `请求 ${int(t.attempts)} 次${s.turns.continued ? ` · 换号继续 ${s.turns.continued}` : ''}`)}
        ${kpi('轮次成功率', pct1(s.turns.successRate), `${int(s.turns.ok)} 成功 · ${int(s.turns.error)} 失败`)}
        ${kpi('Token 总量', tok(t.total), outputSubText(t), `缓存读 ${int(t.cachedRead)} + 未缓存输入 ${int(t.input)} + 输出 ${int(t.output)} = ${int(t.total)}`)}
        ${kpi('缓存命中率', pct1(t.cacheHitRate), `缓存读 ${tok(t.cachedRead)} · 输入 ${tok(t.input)}`)}
      </div>
      <div class="ov-bar-wrap">
        <span class="muted small">Token 构成</span>
        ${tokenBar(t, t.total, false)}
        <span class="legend small"><span><i style="background:var(--tok-cached)"></i>缓存读 ${tok(t.cachedRead)}</span><span><i style="background:var(--tok-input)"></i>未缓存输入 ${tok(t.input)}</span><span><i style="background:var(--tok-output)"></i>${outputSubText(t)}</span>${t.estimated ? `<span><i style="background:var(--meter)"></i>未拆分 ≈${tok(t.estimated)}</span>` : ''}</span>
      </div>`
    : '<div class="muted small">近 24 小时没有已结束的、经 <code>agy-rotate acp</code> 的请求。</div>';
  $('#overview-usage').innerHTML = `<div class="panel-head"><h2>近 24 小时</h2><span class="row"><a class="link-more" href="#/requests">请求记录 →</a><a class="link-more" href="#/analytics">用量分析 →</a></span></div>${liveBanner(s.live, s.sessions)}${body}`;
}

// ---------------------------------------------------------------- 请求记录 + 右侧详情抽屉

async function loadRequests({ more = false, quiet = false } = {}) {
  const r = ui.req;
  if (r.loading) return;
  r.loading = true;
  if (!quiet && !more) renderRequests({ loading: true });
  try {
    const q = new URLSearchParams({ limit: String(PAGE) });
    for (const [k, v] of Object.entries(r.filters)) if (v) q.set(k, v);
    if (more && r.items.length) q.set('before', r.items.at(-1).at);
    const page = await api('GET', `/api/requests?${q}`);
    r.items = more ? [...r.items, ...page.items] : page.items;
    r.total = more ? r.total : page.total;
    r.hasMore = page.hasMore;
    r.summary = page.summary;
    r.live = page.live || [];
    r.sessions = { ...(more ? r.sessions : {}), ...page.sessions };
    r.facets = page.facets;
    r.recordedSince = page.recordedSince;
    r.loaded = true;
  } catch (error) {
    if (!quiet) toast(`请求记录加载失败：${error.message}`, true);
  } finally {
    r.loading = false;
  }
  renderRequests();
}

function renderOutdatedNotice() {
  const list = (ui.data?.agents || []).filter(outdated);
  const el = $('#requests-outdated');
  if (!list.length) { el.innerHTML = ''; return; }
  // 自动升级时按「为什么还没升」分类：一眼看出是在排队还是在等会话空下来
  const auto = ui.data.config.proxyAutoUpgrade !== false;
  const last = s => Math.max(0, ...[s.lastActivityAt, s.lastTurnEndAt, s.lastPromptAt, s.startedAt].map(t => Date.parse(t || '') || 0));
  const why = s => !s.paseo ? 'manual' : s.paseoMissing ? 'missing' : s.busy ? 'busy' : s.waiting ? 'waiting' : s.bgActive ? 'bg' : Date.now() - last(s) < 600_000 ? 'recent' : 'ready';
  const groups = { ready: 0, busy: 0, bg: 0, recent: 0, waiting: 0, manual: 0, missing: 0 };
  for (const s of list) groups[why(s)] += 1;
  const labels = { ready: '空闲，排队升级', busy: '正在运行一轮', bg: '有后台子代理或命令', recent: '10 分钟内用过', waiting: '等额度', manual: '非 Paseo 会话，需手动重启', missing: 'Paseo 里已找不到（遗留进程），需手动结束' };
  const counts = Object.entries(groups).filter(([, n]) => n).map(([k, n]) => `<span class="outdated-count ${k}">${labels[k]} <b>${n}</b></span>`).join('');
  const head = auto
    ? `<b>${list.length} 个会话还在用旧版中间层</b>（最新 v${ui.data.proxyVersion}），空闲后自动升级：Paseo 重新拉起，对话自动恢复，不打断进行中的一轮和后台任务；每分钟最多升级 2 个。`
    : `<b>${list.length} 个在线会话仍在使用旧版中间层</b>（最新 v${ui.data.proxyVersion}）。自动升级已在设置里关闭；确认会话空闲后可手动点「升级」，或等下次重启自然生效。`;
  el.innerHTML = `<div class="alert info" role="status">${ic('info')}<div>
    ${head}
    <div class="outdated-counts">${counts}</div>
    <details class="outdated-details" ${auto ? '' : 'open'}><summary>查看会话${auto ? '（也可以手动立即升级）' : ''}</summary>
    <div class="outdated-list">${list.map(s => `<span class="outdated-item"><span class="src">${esc(sessionSource(s))}</span>${esc(sessionName(s))}${s.busy ? badge('运行中', 'good', 'running') : s.bgActive ? badge('后台运行中', 'bg-run', '', s.bgReason) : ''} ${s.paseo ? `<button class="btn btn-xs" data-act="upgrade-agent" data-id="${esc(encodeURIComponent(s.id))}">升级</button>` : ''}</span>`).join('')}</div>
    </details>
  </div></div>`;
}

function requestSession(key, names = {}) {
  const live = ui.data?.agents.find(s => s.id === key);
  if (live) return { name: sessionName(live), source: sessionSource(live) };
  const n = names[key] || {};
  const s = { id: key, paseo: n.paseo ?? !key.startsWith('proc-'), client: n.client, paseoInfo: n.name ? { name: n.name } : null };
  return { name: sessionName(s), source: sessionSource(s) };
}

function dayLabel(iso) {
  const d = new Date(iso);
  const today = new Date();
  const diff = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400_000);
  const name = diff === 0 ? '今天' : diff === 1 ? '昨天' : `周${WEEKDAYS[d.getDay()]}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 · ${name}`;
}

function tokenBar(rawUsage, max, withNumber = true, estimatedTokens = 0) {
  const u = usageParts(rawUsage, estimatedTokens);
  if (!u) return '<span class="muted">—</span>';
  const total = u.estimatedOnly ? u.total : (u.input + u.cachedRead + u.output + (u.estimated || 0));
  const w = max ? Math.max(2, (total / max) * 100) : 0;
  const seg = (v, color) => (v > 0 ? `<i style="flex:${v};background:${color}"></i>` : '');
  const tip = u.estimatedOnly
    ? `取消或中断轮次（无缓存拆分）\n按实时模型调用汇总 ≈ ${int(u.total)} token`
    : `缓存读 ${int(u.cachedRead)}\n未缓存输入 ${int(u.input)}\n输出（正文） ${int(u.visibleOutput)}\n思考 ${int(u.thought)}${u.estimated ? `\n未拆分（取消/中断） ≈ ${int(u.estimated)}` : ''}\n合计 ${int(u.total)}`;
  const fill = u.estimatedOnly
    ? seg(u.total, 'var(--meter)')
    : `${seg(u.cachedRead, 'var(--tok-cached)')}${seg(u.input, 'var(--tok-input)')}${seg(u.output, 'var(--tok-output)')}${seg(u.estimated, 'var(--meter)')}`;
  return `<div class="tokbar" title="${esc(tip)}"><span class="tokbar-track"><span class="tokbar-fill" style="width:${w.toFixed(1)}%">${fill}</span></span>${withNumber ? `<span class="num">${u.estimatedOnly ? `≈${tok(u.total)}` : tok(u.total)}</span>` : ''}</div>`;
}

function liveTokensText(l) {
  if (l.tokens === null || l.tokens === undefined) return '<span class="muted small">结束后统计</span>';
  return `<span class="tnum" title="agy 每次模型调用后报告的 token 之和；结束后以 agy 最终 usage 为准">≈ ${tok(l.tokens)}</span>`;
}
function liveCallsText(l) {
  return l.modelCalls === null || l.modelCalls === undefined ? '' : `${int(l.modelCalls)} 次模型 · ${int(l.toolCalls)} 次工具`;
}
function liveRows(list, names, cols = 8) {
  if (!list?.length) return '';
  return `<tr class="day-row live-head"><td colspan="${cols}">${badge(`进行中 ${list.length}`, 'good', 'running')} <span class="muted small">轮次结束后自动写入完整记录与缓存拆分</span></td></tr>` + list.map(l => {
    const s = requestSession(l.key, names);
    return `<tr class="req live">
      <td class="nowrap"><span class="tnum" title="开始于 ${esc(fullTime(l.startedAt))}">${hms(l.startedAt)}</span></td>
      <td><div class="sess-name" title="${esc(s.name)}">${esc(s.name)}</div><div class="sess-sub"><span class="src">${esc(s.source)}</span>${l.attempt > 1 ? '<span class="cont">↳ 换号继续</span>' : ''}</div></td>
      <td>${acct(l.account, '', true)}</td>
      <td class="nowrap"><span class="model-pill">${esc(l.model || '默认')}</span></td>
      <td>${badge('进行中', 'good', 'running')}<div class="err">${liveCallsText(l)}</div></td>
      <td class="num nowrap tnum">已 ${msText(Date.now() - Date.parse(l.startedAt))}</td>
      <td class="num">${liveTokensText(l)}</td>
      <td class="num">—</td>
    </tr>`;
  }).join('');
}
function liveBanner(list, names = {}) {
  if (!list?.length) return '';
  const known = list.filter(l => l.tokens !== null && l.tokens !== undefined);
  const sum = known.reduce((n, l) => n + l.tokens, 0);
  const items = list.map(l => `<span class="live-item">${mark(l.account)}<span class="sname">${esc(requestSession(l.key, names).name)}</span><span class="muted">已 ${dur(Date.now() - Date.parse(l.startedAt), true)}</span>${liveTokensText(l)}</span>`).join('');
  return `<div class="live-banner">${badge(`进行中 ${list.length} 轮`, 'good', 'running')}${known.length ? `<span>已消耗 <b>≈ ${tok(sum)}</b> token，结束后计入统计</span>` : '<span class="muted">结束后计入统计</span>'}<div class="live-items">${items}</div></div>`;
}

function openRequestDrawer(id) {
  const idx = ui.req.items.findIndex(x => `${x.turnId}:${x.attempt}` === id);
  if (idx < 0) return;
  ui.drawer = { type: 'request', id };
  const x = ui.req.items[idx];
  const s = requestSession(x.key, ui.req.sessions);
  const u = usageParts(x.usage, x.estimatedTokens);
  const prompt = u && !u.estimatedOnly ? u.input + u.cachedRead : 0;
  const [label, tone] = x.outcome === 'error' ? [ERROR_KINDS[x.errorKind] || '失败', 'critical'] : OUTCOMES[x.outcome] || [x.outcome, ''];
  $('#drawer-title').textContent = s.name;
  $('#drawer-sub').textContent = `${fullTime(x.at)} · 第 ${x.attempt} 次尝试`;
  $('#drawer-nav').innerHTML = `
    <button type="button" class="icon-btn" data-act="drawer-step" data-dir="-1" ${idx <= 0 ? 'disabled' : ''} title="上一条 (↑)">${ic('chevU')}</button>
    <button type="button" class="icon-btn" data-act="drawer-step" data-dir="1" ${idx >= ui.req.items.length - 1 ? 'disabled' : ''} title="下一条 (↓)">${ic('chevD')}</button>`;
  const related = ui.req.items.filter(o => o.turnId === x.turnId && o.attempt !== x.attempt);
  const tokCardBody = !u
    ? '<div class="muted small">这一次没有 usage（失败或取消时 agy 常常不返回）</div>'
    : u.estimatedOnly
      ? `<div style="margin-bottom:10px">${tokenBar(x.usage, u.total, false, x.estimatedTokens)}</div>
        <div class="muted small" style="line-height:1.5">取消或中断时 agy 未返回最终 usage，以下为本轮 ${int(x.modelCalls || (x.steps || []).length)} 次模型调用的实时 Token 汇总（无缓存拆分）：</div>
        <table class="mini" style="margin-top:6px"><tbody>
          <tr class="total"><td><i class="sw" style="background:var(--meter)"></i>实时调用汇总</td><td class="num tnum">≈ ${int(u.total)}</td></tr>
        </tbody></table>`
      : `<div style="margin-bottom:10px">${tokenBar(u, u.total, false)}</div>
      <table class="mini"><tbody>
        <tr><td><i class="sw" style="background:var(--tok-cached)"></i>缓存读</td><td class="num tnum">${int(u.cachedRead)}</td></tr>
        <tr><td><i class="sw" style="background:var(--tok-input)"></i>未缓存输入</td><td class="num tnum">${int(u.input)}</td></tr>
        <tr><td><i class="sw" style="background:var(--tok-output)"></i>输出（正文）</td><td class="num tnum">${int(u.visibleOutput)}</td></tr>
        <tr><td><i class="sw" style="background:var(--tok-thought)"></i>思考</td><td class="num tnum">${int(u.thought)}</td></tr>
        <tr class="total"><td>合计</td><td class="num tnum">${int(u.total)}</td></tr>
      </tbody></table>`;
  $('#drawer-body').innerHTML = `
    <div class="row" style="justify-content:space-between">
      <div class="row">${badge(label, tone)}${x.stopReason ? `<code class="muted">${esc(x.stopReason)}</code>` : ''}${x.attempt > 1 ? `<span class="cont">${x.resumeReason === 'retry' ? '↳ 自动重试' : x.resumeReason === 'respawn' ? '↳ 进程恢复' : '↳ 换号继续'}</span>` : ''}</div>
      <span class="tnum" style="font-weight:600">${msText(x.durationMs)}</span>
    </div>
    ${x.outcome === 'error' ? `<div class="err-box">
      <div class="row" style="justify-content:space-between">
        <b>${esc(ERROR_KINDS[x.errorKind] || '失败')}${/^[A-Z][A-Z_]{3,}$/.test(x.errorCode || '') ? ` · ${esc(x.errorCode)}` : ''}</b>
        ${copyBtn(x.error, '复制报错全文')}
      </div>
      <pre>${esc(x.error)}</pre>
    </div>` : ''}
    <div class="drawer-card">
      <h3>Token 构成${prompt ? ` · 缓存命中 ${pct1(u.cachedRead / prompt)}` : u?.estimatedOnly ? ' · 实时汇总' : ''}</h3>
      ${tokCardBody}
    </div>
    <div class="drawer-card">
      <h3>执行信息</h3>
      <dl class="kv-list">
        <div class="kv-row"><dt>账号</dt><dd><a href="#/account/${encodeURIComponent(x.account)}" onclick="closeDrawer()">${acct(x.account)}</a></dd></div>
        <div class="kv-row"><dt>模型</dt><dd><span class="model-pill">${esc(x.model || '默认')}</span></dd></div>
        <div class="kv-row"><dt>开始时间</dt><dd class="tnum">${esc(fullTime(x.startedAt))}</dd></div>
        <div class="kv-row"><dt>结束时间</dt><dd class="tnum">${esc(fullTime(x.at))}</dd></div>
        <div class="kv-row"><dt>耗时</dt><dd class="tnum">${msText(x.durationMs)} <span class="muted small">含工具与等待</span></dd></div>
        <div class="kv-row"><dt>调用次数</dt><dd class="tnum">${x.modelCalls ? `${int(x.modelCalls)} 次模型 · ${int(x.toolCalls || 0)} 次工具` : '—'}</dd></div>
        <div class="kv-row"><dt>提示词长度</dt><dd class="tnum">${int(x.promptChars)} 字符 <span class="muted small">不记内容</span></dd></div>
      </dl>
    </div>
    <div class="drawer-card">
      <h3>上下文标识</h3>
      <dl class="kv-list">
        <div class="kv-row"><dt>来源</dt><dd><span class="src">${esc(s.source)}</span></dd></div>
        <div class="kv-row"><dt>轮次 ID</dt><dd><code>${esc(x.turnId)}</code>${copyBtn(x.turnId, '复制轮次 ID')}</dd></div>
        <div class="kv-row"><dt>会话标识</dt><dd><code>${esc(x.key.slice(0, 18))}${x.key.length > 18 ? '…' : ''}</code>${copyBtn(x.key, '复制会话标识')}</dd></div>
        ${x.acpSession ? `<div class="kv-row"><dt>ACP 会话</dt><dd><code>${esc(x.acpSession.slice(0, 18))}…</code>${copyBtn(x.acpSession, '复制 ACP 会话 ID')}</dd></div>` : ''}
      </dl>
      <div class="row" style="margin-top:10px">
        <button class="btn btn-sm" data-act="requests-session" data-id="${encodeURIComponent(x.key)}">只看此会话的请求</button>
        <button class="btn btn-sm" data-act="requests-account" data-email="${encodeURIComponent(x.account)}">只看此账号的请求</button>
      </div>
    </div>
    ${related.length ? `<div class="drawer-card"><h3>同轮其他尝试</h3>${related.map(o => `<button type="button" class="cmdk-item" data-act="request-open" data-id="${esc(`${o.turnId}:${o.attempt}`)}"><span>第 ${o.attempt} 次 · ${esc(o.account.split('@')[0])}</span><span class="cmdk-item-r">${esc((OUTCOMES[o.outcome] || [o.outcome])[0])} · ${msText(o.durationMs)}</span></button>`).join('')}</div>` : ''}`;
  $('#drawer-backdrop').classList.remove('hidden');
  $('#drawer').classList.remove('hidden');
  for (const tr of document.querySelectorAll('#requests tr.req')) tr.classList.toggle('selected', tr.dataset.id === id);
}

function closeDrawer() {
  ui.drawer = { type: '', id: '' };
  $('#drawer').classList.add('hidden');
  $('#drawer').classList.remove('drawer-wide');
  $('#drawer-backdrop').classList.add('hidden');
  for (const tr of document.querySelectorAll('#requests tr.req.selected')) tr.classList.remove('selected');
  for (const card of document.querySelectorAll('.member-card.selected')) card.classList.remove('selected');
}
window.closeDrawer = closeDrawer;

function requestSummaryHtml(sum) {
  if (!sum || !sum.attempts) return '';
  const d = sum.duration;
  return `<div class="req-summary">
    <div><span class="k">请求</span><b>${int(sum.attempts)}</b><span class="muted small">${int(sum.ok)} 成功 · ${int(sum.error)} 失败${sum.cancelled ? ` · ${int(sum.cancelled)} 取消` : ''}</span></div>
    <div><span class="k">成功率</span><b>${pct1(sum.successRate)}</b><span class="muted small">不计取消</span></div>
    <div class="grow2"><span class="k">Token</span><b>${tok(sum.total)}</b>${tokenBar(sum, sum.total, false)}<span class="legend small"><span><i style="background:var(--tok-cached)"></i>缓存读 ${tok(sum.cachedRead)}</span><span><i style="background:var(--tok-input)"></i>未缓存输入 ${tok(sum.input)}</span><span><i style="background:var(--tok-output)"></i>${outputSubText(sum)}</span>${sum.estimated ? `<span><i style="background:var(--meter)"></i>未拆分 ≈${tok(sum.estimated)}</span>` : ''}</span></div>
    <div><span class="k">缓存命中率</span><b>${pct1(sum.cacheHitRate)}</b></div>
    <div><span class="k">耗时 p50</span><b>${d ? msText(d.p50) : '—'}</b><span class="muted small">${d ? `p90 ${msText(d.p90)} · n=${d.n}` : ''}</span></div>
  </div>`;
}

function renderRequests({ loading = false } = {}) {
  const r = ui.req;
  const f = r.filters;
  const accounts = [...new Set([...(ui.data?.accounts || []).map(a => a.email), ...r.facets.accounts])];
  const select = (k, label, options) => `<label class="toggle small">${label}<select class="input compact" data-act="requests-filter" data-k="${k}"><option value="">全部</option>${options.map(([v, t]) => `<option value="${esc(v)}" ${f[k] === v ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></label>`;
  const keyChip = f.key ? `<span class="chip on">会话：${esc(requestSession(f.key, r.sessions).name)}<button class="chip-x" data-act="requests-clear-key" aria-label="取消会话筛选">✕</button></span>` : '';
  const hasFilter = Object.values(f).some(Boolean);
  $('#request-filters').innerHTML = `
    <div class="segmented" role="radiogroup" aria-label="时间范围">${REQ_RANGES.map(([k, label]) => `<button role="radio" aria-checked="${f.range === k}" class="${f.range === k ? 'on' : ''}" data-act="requests-range" data-k="${k}">${label}</button>`).join('')}</div>
    ${[['', '全部'], ['ok', '成功'], ['error', '失败'], ['cancelled', '已取消']].map(([k, label]) => `<button class="chip ${f.outcome === k && !f.kind ? 'on' : ''}" data-act="requests-outcome" data-k="${k}">${label}</button>`).join('')}
    ${select('kind', '失败原因', Object.entries(ERROR_KINDS))}
    ${select('account', '账号', accounts.map(e => [e, `${accountIndex(e) || '·'}. ${e.split('@')[0]}`]))}
    ${select('model', '模型', r.facets.models.map(m => [m, m]))}
    ${keyChip}
    ${hasFilter ? '<button class="btn btn-sm btn-ghost" data-act="requests-reset">重置筛选</button>' : ''}`;
  $('#requests-count').textContent = r.loaded ? `${int(r.total)} 条` : '';
  $('#requests-summary').innerHTML = requestSummaryHtml(r.summary);
  renderOutdatedNotice();
  const tbody = $('#requests tbody');
  if (loading && !r.items.length) { tbody.innerHTML = '<tr><td colspan="8" class="empty">加载中…</td></tr>'; return; }
  const live = !f.outcome && !f.kind ? liveRows(r.live, r.sessions) : '';
  const max = Math.max(0, ...r.items.map(x => usageParts(x.usage, x.estimatedTokens)?.total || 0));
  let lastDay = '';
  tbody.innerHTML = live + r.items.map(x => {
    const s = requestSession(x.key, r.sessions);
    const day = new Date(x.at).toDateString();
    const head = day !== lastDay ? `<tr class="day-row"><td colspan="8">${dayLabel(x.at)}</td></tr>` : '';
    lastDay = day;
    const [label, tone] = x.outcome === 'error' ? [ERROR_KINDS[x.errorKind] || '失败', 'critical'] : OUTCOMES[x.outcome] || [x.outcome, ''];
    const u = usageParts(x.usage, x.estimatedTokens);
    const prompt = u && !u.estimatedOnly ? u.input + u.cachedRead : 0;
    const id = `${x.turnId}:${x.attempt}`;
    const selected = ui.drawer.type === 'request' && ui.drawer.id === id;
    const cont = x.attempt > 1 ? (x.resumeReason === 'retry' ? '<span class="cont">↳ 自动重试</span>' : x.resumeReason === 'respawn' ? '<span class="cont">↳ 进程恢复</span>' : '<span class="cont">↳ 换号继续</span>') : '';
    return `${head}<tr class="req ${x.outcome} ${selected ? 'selected' : ''}" data-act="request-open" data-id="${esc(id)}" tabindex="0">
      <td class="nowrap"><span class="tnum" title="${esc(fullTime(x.at))}">${hms(x.at)}</span></td>
      <td><div class="sess-name" title="${esc(s.name)}">${esc(s.name)}</div><div class="sess-sub"><span class="src">${esc(s.source)}</span>${cont}</div></td>
      <td>${acct(x.account, '', true)}</td>
      <td class="nowrap"><span class="model-pill">${esc(x.model || '默认')}</span></td>
      <td>${badge(label, tone)}${x.outcome === 'error' ? `<div class="err" title="${esc(x.error)}">${esc(summarizeError(x.error))}</div>` : ''}</td>
      <td class="num tnum nowrap">${msText(x.durationMs)}</td>
      <td>${tokenBar(x.usage, max, true, x.estimatedTokens)}</td>
      <td class="num tnum">${prompt ? pct(u.cachedRead / prompt) : '—'}</td>
    </tr>`;
  }).join('') || (live ? '' : `<tr><td colspan="8" class="empty">${r.loaded && !Object.entries(f).some(([k, v]) => v && k !== 'range') ? '这段时间没有请求记录：经 agy-rotate acp 的会话每一轮都会记一条。' : '没有符合筛选条件的请求'}</td></tr>`);
  $('#requests-more').innerHTML = r.hasMore ? `<button class="btn" data-act="requests-more" ${r.loading ? 'disabled' : ''}>加载更多（已显示 ${r.items.length} / ${int(r.total)}）</button>` : (r.items.length ? `<span class="muted small">已显示全部 ${r.items.length} 条${r.recordedSince ? `，记录开始于 ${clock(r.recordedSince)}` : ''}</span>` : '');
}

// ---------------------------------------------------------------- 用量分析

async function loadStats() {
  renderRangeSwitch();
  try {
    ui.stats.data = await api('GET', `/api/stats?range=${ui.stats.range}`);
    ui.stats.at = Date.now();
    renderAnalytics();
  } catch (error) {
    toast(`统计加载失败：${error.message}`, true);
  }
}

function renderRangeSwitch(sel = '#range', current = ui.stats.range, act = 'range') {
  const el = $(sel);
  if (el) el.innerHTML = RANGES.map(([k, label]) => `<button role="radio" aria-checked="${current === k}" class="${current === k ? 'on' : ''}" data-act="${act}" data-k="${k}">${label}</button>`).join('');
}

const REQ_SERIES = [
  { key: 'ok', label: '成功', color: 'var(--good)', value: b => b.ok },
  { key: 'error', label: '失败', color: 'var(--critical)', value: b => b.error },
  { key: 'cancelled', label: '已取消', color: 'var(--muted)', value: b => b.cancelled },
];
const TOKEN_SERIES = [
  { key: 'cachedRead', label: '缓存读', color: 'var(--tok-cached)', value: b => b.cachedRead },
  { key: 'input', label: '未缓存输入', color: 'var(--tok-input)', value: b => b.input },
  { key: 'output', label: '输出（含思考）', color: 'var(--tok-output)', value: b => b.output },
  { key: 'estimated', label: '未拆分（取消/中断）', color: 'var(--meter)', value: b => b.estimated || 0 },
];
const tokenSeriesFor = totals => (totals?.estimated > 0 ? TOKEN_SERIES : TOKEN_SERIES.slice(0, 3));
const HIT_SERIES = [{ key: 'hit', label: '缓存命中率', color: 'var(--tok-cached)', value: b => b.cacheHitRate }];

function renderAnalytics() {
  renderRangeSwitch();
  const s = ui.stats.data;
  if (!s) return;
  const t = s.totals;
  $('#analytics-since').textContent = s.recordedSince ? `记录开始于 ${clock(s.recordedSince)}` : '';
  const d = s.duration;
  $('#analytics-live').innerHTML = liveBanner(s.live, s.sessions);
  $('#analytics-kpis').innerHTML = [
    kpi('轮次', int(s.turns.total), `请求 ${int(t.attempts)} 次 · 换号继续 ${int(s.turns.continued)} 轮`, '一轮 = 客户端发出的一次 session/prompt'),
    kpi('轮次成功率', pct1(s.turns.successRate), `${int(s.turns.ok)} 成功 · ${int(s.turns.error)} 失败 · ${int(s.turns.cancelled)} 取消`, '以一轮最后一次请求的结果为准'),
    kpi('请求成功率', pct1(t.successRate), `${int(t.ok)} / ${int(t.ok + t.error)} 次请求`, '每一次发给 agy 的请求单独计，不含取消'),
    kpi('Token 总量', tok(t.total), `缓存读 ${tok(t.cachedRead)} · 输入 ${tok(t.input)} · ${outputSubText(t)}`, `${int(t.total)} tokens`),
    kpi('缓存命中率', pct1(t.cacheHitRate), '缓存读 ÷（未缓存输入 + 缓存读）', '按 token 计；agy 的 inputTokens 不含缓存读'),
    kpi('耗时（成功请求）', d ? `${msText(d.p50)} <span class="muted small">p50</span>` : '—', d ? `p90 ${msText(d.p90)} · mean ${msText(d.mean)} · n=${d.n}` : '没有成功请求', d ? `min ${msText(d.min)} / p50 ${msText(d.p50)} / p90 ${msText(d.p90)} / max ${msText(d.max)}` : ''),
  ].join('');
  if (!t.attempts) {
    $('#analytics-charts').innerHTML = '<div class="empty" style="grid-column:1/-1">这段时间没有请求记录。经 <code>agy-rotate acp</code> 的会话每一轮都会记一条。</div>';
    $('#analytics-tables').innerHTML = '';
    return;
  }
  $('#analytics-charts').innerHTML = [
    chartShell('tok', 'Token 用量', tokenSeriesFor(t), '缓存读 + 未缓存输入 + 输出（含思考，已去重）', 'full'),
    chartShell('req', '请求数', REQ_SERIES),
    chartShell('hit', '缓存命中率', HIT_SERIES, '每个时间段内：缓存读 ÷（未缓存输入 + 缓存读）'),
  ].join('') + bucketTable(s);
  drawCharts();
  renderBreakdowns(s);
}

function chartShell(id, title, series, sub = '', span = '') {
  const legend = series.length > 1 ? `<div class="legend">${series.map(x => `<span><i style="background:${x.color}"></i>${esc(x.label)}</span>`).join('')}</div>` : '';
  return `<figure class="chart" ${span ? `data-span="${span}"` : ''}><figcaption><div><div class="chart-title">${title}</div>${sub ? `<div class="muted small">${esc(sub)}</div>` : ''}</div>${legend}</figcaption><div class="chart-body" data-chart="${id}"></div></figure>`;
}

function bucketLabel(iso, bucketMs, withDate = false) {
  const d = new Date(iso);
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (bucketMs >= 86400_000) return md;
  if (bucketMs >= 6 * 3600_000 || withDate) return `${md} ${hm}`;
  return hm;
}

function niceMax(v, integer = false) {
  if (!(v > 0)) return integer ? 4 : 1;
  const raw = v / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  let step = 10 * p;
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= raw) { step = m * p; break; }
  if (integer) step = Math.max(1, Math.ceil(step));
  return step * 4;
}

function drawCharts() {
  if (ui.view === 'account') {
    const s = ui.acct.data;
    if (!s) return;
    for (const body of document.querySelectorAll('[data-view="account"] [data-chart]')) {
      if (body.dataset.chart === 'acct-tok') drawBars(body, s, tokenSeriesFor(s.totals), tok, int);
      if (body.dataset.chart === 'acct-quota') drawLines(body, { series: s.quotaSeries[ui.acct.group], bucketMs: s.bucketMs }, QUOTA_SERIES, pct1);
    }
    return;
  }
  const s = ui.stats.data;
  if (!s || ui.view !== 'analytics') return;
  for (const body of document.querySelectorAll('[data-view="analytics"] [data-chart]')) {
    const id = body.dataset.chart;
    if (id === 'req') drawBars(body, s, REQ_SERIES, int, int);
    if (id === 'tok') drawBars(body, s, tokenSeriesFor(s.totals), tok, int);
    if (id === 'hit') drawLine(body, s, HIT_SERIES[0]);
  }
}

const M = { l: 48, r: 12, t: 10, b: 24 };

function frame(body, s, yMax, fmtAxis) {
  const W = Math.max(280, body.clientWidth);
  const H = 195;
  const iw = W - M.l - M.r;
  const ih = H - M.t - M.b;
  const n = s.series.length;
  const step = iw / n;
  const y = v => M.t + ih - (v / yMax) * ih;
  let svg = '';
  for (let i = 0; i <= 4; i += 1) {
    const v = (yMax * i) / 4;
    svg += `<line x1="${M.l}" x2="${W - M.r}" y1="${y(v)}" y2="${y(v)}" class="${i ? 'grid' : 'baseline'}"/><text x="${M.l - 6}" y="${y(v) + 4}" class="tick" text-anchor="end">${fmtAxis(v)}</text>`;
  }
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 68))));
  for (let i = 0; i < n; i += every) svg += `<text x="${M.l + i * step + step / 2}" y="${H - 6}" class="tick" text-anchor="middle">${bucketLabel(s.series[i].t, s.bucketMs)}</text>`;
  return { W, H, iw, ih, n, step, y, svg };
}

function drawBars(body, s, series, fmtAxis, fmtTip) {
  const totals = s.series.map(b => series.reduce((n, x) => n + (x.value(b) || 0), 0));
  const yMax = niceMax(Math.max(...totals), true);
  const f = frame(body, s, yMax, fmtAxis);
  const bw = Math.max(3, Math.min(26, f.step * 0.56));
  let marks = '';
  s.series.forEach((b, i) => {
    const x = M.l + i * f.step + (f.step - bw) / 2;
    const parts = series.map(ser => ({ ser, v: ser.value(b) || 0 })).filter(p => p.v > 0);
    let base = 0;
    parts.forEach((p, j) => {
      const top = f.y(base + p.v);
      const bottom = f.y(base) - (j ? 1.5 : 0);
      const h = bottom - top;
      base += p.v;
      if (h <= 0.5) return;
      const r = j === parts.length - 1 ? Math.min(4, h, bw / 2) : 0;
      marks += `<path d="M${x},${bottom}V${top + r}${r ? `Q${x},${top} ${x + r},${top}H${x + bw - r}Q${x + bw},${top} ${x + bw},${top + r}` : `H${x + bw}`}V${bottom}Z" fill="${p.ser.color}"/>`;
    });
  });
  mountChart(body, f, marks, i => {
    const b = s.series[i];
    const rows = series.map(ser => `<div class="tip-row"><i style="background:${ser.color}"></i>${esc(ser.label)}<b>${fmtTip(ser.value(b) || 0)}</b></div>`).join('');
    return `<div class="tip-head">${bucketRange(b.t, s.bucketMs)}</div>${rows}<div class="tip-row total">合计<b>${fmtTip(totals[i])}</b></div>`;
  }, 'band');
}

function drawLine(body, s, ser) {
  const f = frame(body, s, 1, v => `${Math.round(v * 100)}%`);
  const pts = s.series.map((b, i) => (ser.value(b) === null ? null : [M.l + i * f.step + f.step / 2, f.y(ser.value(b))]));
  const baseY = f.y(0);
  let d = '';
  let area = '';
  let segStart = null;
  let lastPt = null;
  let dots = '';
  pts.forEach((p, i) => {
    if (!p) {
      if (segStart && lastPt && segStart !== lastPt) area += `L${lastPt[0].toFixed(1)},${baseY}L${segStart[0].toFixed(1)},${baseY}Z`;
      segStart = null;
      lastPt = null;
      return;
    }
    const prev = pts[i - 1];
    const next = pts[i + 1];
    d += `${prev ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`;
    if (!prev) { segStart = p; area += `M${p[0].toFixed(1)},${p[1].toFixed(1)}`; }
    else area += `L${p[0].toFixed(1)},${p[1].toFixed(1)}`;
    lastPt = p;
    if (!prev && !next) dots += `<circle cx="${p[0]}" cy="${p[1]}" r="4" fill="${ser.color}" stroke="var(--surface)" stroke-width="2"/>`;
  });
  if (segStart && lastPt && segStart !== lastPt) area += `L${lastPt[0].toFixed(1)},${baseY}L${segStart[0].toFixed(1)},${baseY}Z`;
  const gid = `g-${Math.random().toString(36).slice(2, 8)}`;
  const marks = `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${ser.color}" stop-opacity="0.22"/><stop offset="100%" stop-color="${ser.color}" stop-opacity="0.01"/></linearGradient></defs>${area ? `<path d="${area}" fill="url(#${gid})"/>` : ''}<path d="${d}" fill="none" stroke="${ser.color}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>${dots}<circle class="hover-dot hidden" r="4" fill="${ser.color}" stroke="var(--surface)" stroke-width="2"/>`;
  mountChart(body, f, marks, i => {
    const b = s.series[i];
    const prompt = b.input + b.cachedRead;
    return `<div class="tip-head">${bucketRange(b.t, s.bucketMs)}</div><div class="tip-row"><i style="background:${ser.color}"></i>${esc(ser.label)}<b>${pct1(b.cacheHitRate)}</b></div><div class="tip-row muted">缓存读 ${int(b.cachedRead)} / ${int(prompt)}</div>`;
  }, 'line', i => pts[i]);
}

function bucketRange(t, bucketMs) {
  const end = new Date(Date.parse(t) + bucketMs).toISOString();
  return `${bucketLabel(t, bucketMs, true)} – ${bucketLabel(end, bucketMs, bucketMs >= 86400_000)}`;
}

function mountChart(body, f, marks, tipHtml, mode, pointAt) {
  body.innerHTML = `<svg width="${f.W}" height="${f.H}" viewBox="0 0 ${f.W} ${f.H}" role="img">${f.svg}<rect class="hover-band hidden" y="${M.t}" height="${f.ih}" width="${f.step}"/><line class="hover-line hidden" y1="${M.t}" y2="${M.t + f.ih}"/>${marks}</svg><div class="viz-tip hidden"></div>`;
  const svg = body.querySelector('svg');
  const tip = body.querySelector('.viz-tip');
  const band = svg.querySelector('.hover-band');
  const line = svg.querySelector('.hover-line');
  const dots = [...svg.querySelectorAll('.hover-dot')];
  const hide = () => { tip.classList.add('hidden'); band.classList.add('hidden'); line.classList.add('hidden'); dots.forEach(d => d.classList.add('hidden')); };
  body.onmouseleave = hide;
  body.onmousemove = e => {
    const rect = svg.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (x < M.l || x > f.W - M.r) return hide();
    const i = Math.min(f.n - 1, Math.max(0, Math.floor((x - M.l) / f.step)));
    const cx = M.l + i * f.step;
    if (mode === 'band') { band.setAttribute('x', cx); band.classList.remove('hidden'); }
    if (mode === 'line') {
      line.setAttribute('x1', cx + f.step / 2); line.setAttribute('x2', cx + f.step / 2); line.classList.remove('hidden');
      const got = pointAt(i);
      const pts = dots.length > 1 ? got || [] : [got];
      dots.forEach((dot, j) => {
        const p = pts[j];
        if (p) { dot.setAttribute('cx', p[0]); dot.setAttribute('cy', p[1]); dot.classList.remove('hidden'); } else dot.classList.add('hidden');
      });
    }
    tip.innerHTML = tipHtml(i);
    tip.classList.remove('hidden');
    const tw = tip.offsetWidth;
    const left = x + 14 + tw > f.W ? x - 14 - tw : x + 14;
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = `${Math.max(0, e.clientY - rect.top - tip.offsetHeight / 2)}px`;
  };
}

function bucketTable(s) {
  const rows = s.series.filter(b => b.attempts).reverse();
  return `<details class="chart-table"><summary>以表格查看（${rows.length} 个有请求的时间段）</summary><div class="table-wrap"><table class="table"><thead><tr><th>时间段</th><th class="num">请求</th><th class="num">成功</th><th class="num">失败</th><th class="num">取消</th><th class="num">未缓存输入</th><th class="num">缓存读</th><th class="num">输出（含思考）</th><th class="num">缓存命中</th></tr></thead><tbody>${rows.map(b => `<tr><td class="small nowrap">${bucketRange(b.t, s.bucketMs)}</td><td class="num">${int(b.attempts)}</td><td class="num">${int(b.ok)}</td><td class="num">${int(b.error)}</td><td class="num">${int(b.cancelled)}</td><td class="num">${int(b.input)}</td><td class="num">${int(b.cachedRead)}</td><td class="num">${int(b.output)}</td><td class="num">${pct1(b.cacheHitRate)}</td></tr>`).join('')}</tbody></table></div></details>`;
}

function breakdownTable(title, rows, nameOf, colorOf, total, linkAct) {
  return `<section class="panel"><div class="panel-head"><h2>${title}</h2></div><div class="table-wrap"><table class="table"><thead><tr><th>名称</th><th class="num">请求</th><th class="num">成功率</th><th>Token</th><th class="num" title="缓存命中率">缓存</th></tr></thead><tbody>${rows.map(g => `<tr>
    <td>${linkAct ? `<a href="#/requests" class="sess-link" data-act="${linkAct}" ${linkAct === 'requests-account' ? `data-email="${esc(g.key)}"` : `data-id="${esc(encodeURIComponent(g.key))}"`}>${nameOf(g)}</a>` : nameOf(g)}</td>
    <td class="num">${int(g.attempts)}</td>
    <td class="num nowrap">${pct1(g.successRate)}${g.error ? ` <span class="muted small">✕${g.error}</span>` : ''}</td>
    <td><div class="share"><span class="share-bar"><i style="width:${total ? ((g.total / total) * 100).toFixed(1) : 0}%;background:${colorOf(g)}"></i></span><span class="num">${tok(g.total)}</span></div></td>
    <td class="num">${pct1(g.cacheHitRate)}</td></tr>`).join('')}</tbody></table></div></section>`;
}

function renderBreakdowns(s) {
  const total = s.totals.total;
  const accountColor = g => { const i = accountIndex(g.key); return i >= 1 && i <= 3 ? `var(--acct-${i})` : 'var(--acct-other)'; };
  const neutral = () => 'var(--meter-key)';
  const errors = s.errors.length
    ? `<section class="panel"><div class="panel-head"><h2>失败原因</h2><a href="#/requests" class="link-more" data-act="requests-outcome" data-k="error">查看全部失败 →</a></div><table class="table"><thead><tr><th>分类</th><th class="num">次数</th></tr></thead><tbody>${s.errors.map(e => `<tr><td><a href="#/requests" data-act="requests-kind" data-k="${esc(e.code)}" style="text-decoration:none;display:inline-flex;align-items:center;gap:6px">${badge(e.label || ERROR_KINDS[e.code] || e.code, 'critical')}<code class="muted">${esc(e.code)}</code></a></td><td class="num tnum">${int(e.count)}</td></tr>`).join('')}</tbody></table></section>`
    : '';
  $('#analytics-tables').innerHTML = `<div class="stack">${breakdownTable('按账号', s.byAccount, g => acct(g.key), accountColor, total, 'requests-account')}${breakdownTable('按模型', s.byModel, g => `<span class="model-pill">${esc(g.key)}</span>`, neutral, total)}${errors}</div>
    <div class="stack">${breakdownTable(`按会话 <span class="count">Token 前 ${s.bySession.length}</span>`, s.bySession, g => { const x = requestSession(g.key, s.sessions); return `<span class="src">${esc(x.source)}</span><span class="sess-link-text" title="${esc(x.name)}">${esc(x.name)}</span>`; }, neutral, total, 'requests-session')}</div>`;
}

// ---------------------------------------------------------------- 账号详情

const CONFIDENCE = { high: ['高', 'good'], medium: ['中', 'warning'], low: ['低', 'serious'] };
const QUOTA_SERIES = [
  { key: 'fiveHour', label: '5 小时窗口', color: 'var(--tok-cached)', value: b => b.fiveHour },
  { key: 'weekly', label: '每周窗口', color: 'var(--text-2)', dash: '5 4', value: b => b.weekly },
];

async function loadAccount() {
  const st = ui.acct;
  if (!st.email) return;
  renderRangeSwitch('#acct-range', st.range, 'acct-range');
  try {
    const data = await api('GET', `/api/stats?range=${st.range}&account=${encodeURIComponent(st.email)}`);
    if (data.account !== st.email) return;
    st.data = data;
    st.at = Date.now();
    renderAccountDetail();
  } catch (error) {
    toast(`账号数据加载失败：${error.message}`, true);
  }
}

function windowCard(win, label, e, threshold, isKey = false) {
  if (!e) return '';
  const fitted = e.fit === 'ok' && e.tokens;
  const derived = e.fit === 'derived' && e.tokens;
  const cap = e.tokens || e.borrowedTokens;
  const left = cap ? cap * e.remaining : null;
  const level = e.remaining <= threshold ? 'out' : e.remaining < 0.25 ? 'low' : '';
  const [cl, ctone] = CONFIDENCE[e.confidence] || [];
  const ev = e.evidence || {};
  let basis;
  if (fitted) {
    basis = `80% 区间 ${tok(e.tokensLo)} – ${tok(e.tokensHi)} · 依据 ${ev.intervals} 段 / ${ev.windows} 窗口、有效下降 ${(100 * ev.keptRise).toFixed(1)} 个百分点${ev.outliers ? `（已稳健剔除 ${ev.outliers} 段异常）` : ''} · 按${e.mix.basis === '24h' ? '近 24 小时' : '全部记录'}用量结构（缓存命中 ${pct(e.mix.cacheHitRate)}）换算`;
    if (ev.externalShare >= 0.1) basis += ` · <span class="warn-text">${pct(ev.externalShare)} 下降来自未经过中间层或后台子代理消耗</span>`;
  } else if (derived) {
    const fromLabel = e.derivedFrom === 'fiveHour' ? '5 小时' : '每周';
    basis = `由同账号${fromLabel}拟合容量按同步比例（${e.windowRatio?.toFixed(2)}×，依据 ${e.ratioPairs} 次连续读数）推算 · 80% 区间 ${tok(e.tokensLo)} – ${tok(e.tokensHi)}；本窗口自身下降达 3 个百分点后自动切为独立拟合`;
  } else if (e.borrowedTokens) {
    basis = '本账号数据尚不足，暂按同套餐账号的中位数估算';
  } else if (e.fit === 'ok') {
    basis = '该额度组暂无带 token 用量的请求，暂无法换算成 token';
  } else if (e.unused && !e.windowTokens) {
    basis = '该窗口尚未使用；产生用量并有连续读数后自动估算';
  } else {
    basis = `估算中：已有读数 ${e.readings} 次、有效下降 ${(100 * (ev.keptRise || 0)).toFixed(1)} 个百分点（需 ≥ 3）${e.deferredIntervals ? `；另有 ${e.deferredIntervals} 段因进行中的长轮次暂缓计入` : ''}`;
  }
  const capBadge = fitted
    ? badge(`置信度 ${cl}`, ctone)
    : derived
      ? badge(`按 ${e.windowRatio?.toFixed(1)}× 推算`, ctone || 'warning')
      : cap
        ? '<span class="muted">同套餐估算</span>'
        : '<span class="muted">估算中</span>';
  return `<div class="wcard">
    <div class="wcard-head"><span class="wcard-title">${label}</span><span class="muted small">${e.resetAt && (!e.unused || e.remaining < 1 - 1e-7) ? `${dur(e.resetAt - Date.now())}后重置（${clock(new Date(e.resetAt).toISOString())}）` : '未开始使用，首次调用后开始计时'}</span></div>
    <div class="meter ${isKey ? 'key' : ''} ${level}"><div class="meter-track" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(e.remaining * 100)}" aria-label="${esc(label)} 剩余"><div class="meter-fill" style="width:${(e.remaining * 100).toFixed(1)}%"></div></div></div>
    <div class="wcard-stats">
      <div><span class="k">剩余</span><b>${pct(e.remaining)}</b><span class="muted small">${left ? `约 ${tok(left)} token` : '&nbsp;'}</span></div>
      <div><span class="k">整个窗口约</span><b>${cap ? `${fitted ? '' : '≈'}${tok(cap)}` : '—'}</b><span class="small">${capBadge}</span></div>
      <div><span class="k">本窗口经中间层</span><b>${tok(e.windowTokens)}</b><span class="muted small">${e.liveTokens ? `另进行中 ≈ ${tok(e.liveTokens)}` : e.liveTurns ? `另 ${e.liveTurns} 轮进行中` : 'token'}</span></div>
    </div>
    <div class="muted small" style="line-height:1.5">${basis}</div>
    ${burnText(e) ? `<div class="burn small">${burnText(e)}</div>` : ''}
  </div>`;
}

function burnText(e) {
  if (e.reset) return '<span class="muted">窗口已重置，下次使用时开始计时</span>';
  if (e.unused || e.remaining >= 0.999) return '';
  if (e.burnPerHour === undefined) return '<span class="muted">消耗速度：读数时间跨度还不够</span>';
  if (!(e.burnPerHour > 0)) return `消耗速度：最近 ${dur(e.burnSpanMs)} 没有消耗`;
  const speed = `消耗速度：最近 ${dur(e.burnSpanMs)} 每小时 ${pct1(e.burnPerHour)}`;
  if (e.exhaustBeforeReset) return `${speed} → <b class="warn-text">约 ${clock(new Date(e.exhaustAt).toISOString())} 用尽</b>（比重置早 ${dur(e.resetAt - e.exhaustAt)}）`;
  return `${speed} → 按当前速度重置前不会用尽`;
}

function renderAccountDetail() {
  const st = ui.acct;
  const d = ui.data;
  if (!d) return;
  const a = d.accounts.find(x => x.email === st.email);
  const el = $('#account-detail');
  if (!a) { el.innerHTML = `<section class="panel"><div class="empty">账号池里没有 ${esc(st.email)}。<a href="#/accounts">返回账号列表</a></div></section>`; return; }
  const [label, tone] = ACCOUNT_STATUS[a.status.reason] || [a.status.reason, ''];
  const e = encodeURIComponent(a.email);
  const s = st.data && st.data.account === st.email ? st.data : null;
  const est = s?.estimate || d.capacity?.accounts?.[a.email] || {};
  const groups = Object.keys(GROUPS).filter(g => est[g] || a.quota?.groups?.[g]);
  if (!groups.includes(st.group)) st.group = groups[0] || 'gemini';
  const switcher = d.accounts.map(x => `<a class="chip ${x.email === st.email ? 'on' : ''}" href="#/account/${encodeURIComponent(x.email)}">${mark(x.email)}${esc(x.email.split('@')[0])}</a>`).join('');
  const quotaBody = groups.length ? groups.map(g => {
    const key = d.config.groups.includes(g);
    const ge = est[g] || {};
    const snap = a.quota?.groups?.[g] || {};
    const cardOf = w => ge[w] || (snap[w] ? { remaining: snap[w].remaining, resetAt: Date.parse(snap[w].resetAt) || null, readings: 0, windowTokens: 0, fit: 'insufficient', evidence: {}, unused: snap[w].remaining >= 1 - 1e-7 } : null);
    return `<div class="qgroup"><div class="qgroup-name ${key ? 'key' : ''}">${GROUPS[g]}${key ? ' *' : ''}</div><div class="wcards">${Object.entries(WINDOWS).map(([w, wl]) => windowCard(w, wl, cardOf(w), d.config.threshold, key)).join('')}</div></div>`;
  }).join('') : '<div class="empty">还没查过额度，点击右上角「查额度」。</div>';
  const t = s?.totals;
  const kpis = s ? [
    kpi('轮次', int(s.turns.total), `请求 ${int(t.attempts)} 次${s.turns.continued ? ` · 换号继续 ${s.turns.continued}` : ''}`),
    kpi('请求成功率', pct1(t.successRate), `${int(t.ok)} 成功 · ${int(t.error)} 失败`),
    kpi('Token 总量', tok(t.total), `缓存读 ${tok(t.cachedRead)} · 输入 ${tok(t.input)} · ${outputSubText(t)}`),
    kpi('缓存命中率', pct1(t.cacheHitRate), '缓存读 ÷（未缓存输入 + 缓存读）'),
  ].join('') : '';
  const series = s?.quotaSeries?.[st.group];
  const methodOpen = el.querySelector('details.method')?.open;
  const sessions = liveSessions(a.email);
  const blockedUse = a.status.reason === 'invalid' || a.status.reason === 'verify' || a.disabled;
  el.innerHTML = `
    <section class="panel">
      <div class="crumbs"><a href="#/accounts">← 全部账号</a><div class="filters">${switcher}</div></div>
      <div class="detail-head">
        <div style="min-width:0">
          <div class="detail-title">${acct(a.email)}${tierPill(a.meta)}${!blockedUse && a.status.reason !== 'starter' ? `<button type="button" class="pool-pill-btn ${a.effectiveWarmup ? 'on' : ''}" data-act="toggle-warmup" data-email="${e}" title="${esc(`重置自动预热：${a.effectiveWarmup ? '已开启' : '未开启'}；点击切换`)}">${a.effectiveWarmup ? '✓ 自动预热' : '+ 自动预热'}</button>` : ''}${copyBtn(a.email, '复制邮箱')}</div>
          <div class="acard-meta"><span>${esc(a.meta.project || '项目未知')}</span> · <span>额度查询于 ${ago(a.quota?.checkedAt)}</span>${a.meta?.warmup?.lastAt ? ` · <span>上次预热 ${clock(a.meta.warmup.lastAt)}</span>` : ''}${a.note ? ` · <span>${esc(a.note)}</span>` : ''}</div>
        </div>
        <div class="row">${activeBadge(a)}${badge(label, tone)}
          ${a.active ? '' : `<button class="btn btn-sm ${isSpread() ? '' : 'btn-primary'}" data-act="use" data-email="${e}" ${blockedUse ? 'disabled' : ''}>${isSpread() ? '设为 CLI 默认' : '设为当前'}</button>`}
          ${!blockedUse && a.status.reason !== 'starter' ? warmupNowBtn(a, 'btn btn-sm', '预热窗口') : ''}
          ${checkQuotaBtn(a.email)}
          <a class="btn btn-sm" href="#/requests" data-act="requests-account" data-email="${e}">请求记录</a></div>
      </div>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>额度与预测</h2><span class="muted small">${s?.quotaSince ? `额度历史从 ${clock(s.quotaSince)} 开始记录` : '每次查额度自动记录一条历史读数'}</span></div>
      ${quotaBody}
      <details class="method small" ${methodOpen ? 'open' : ''}><summary>预测是怎么算的</summary>
        <p>Google 只返回每个窗口的剩余比例。两次读数之间剩余比例的下降与这段时间经 <code>agy-rotate acp</code> 消耗的等效 token 之比，就是该窗口的预估容量（参照 AsterGate increments 稳健回归）。</p>
        <ul>
          <li><b>Token 去重与折算</b>：agy 的 <code>outputTokens</code> 已包含思考 token，不重复统计；按缓存读 0.1、输出（含思考）6 倍未缓存输入折算后拟合，最后按近期缓存命中率换回总 token。</li>
          <li><b>稳健剔除异常区间</b>：采用 Tukey bisquare 多起点非对称稳健回归，异常偏大的未记录消耗跌幅会自动降权并计入外部占比，不拉低容量。</li>
          <li><b>跨窗口比例推算</b>：同账号 5 小时与每周窗口在连续读数中比例稳定时（如 Ultra 4.0×、Pro 3.5×），自动由已拟合窗口推算另一窗口。</li>
        </ul>
      </details>
    </section>
    ${sessions.length ? `<section class="panel"><div class="panel-head"><h2>关联会话 <span class="count">${sessions.length}</span></h2><a class="link-more" href="#/sessions" data-act="filter-account" data-email="${esc(a.email)}">在会话表中管理 →</a></div>
      <div class="asessions">${sessions.map(x => { const [sl, stn, sc, , stip] = sessionState(x); return `<div class="srow" data-act="goto-session" data-id="${esc(x.id)}"><span class="src">${esc(sessionSource(x))}</span><span class="sname">${esc(sessionName(x))}</span><span class="muted small">${esc(sessionModel(x))}</span>${badge(sl, stn, sc, stip)}</div>`; }).join('')}</div></section>` : ''}
    <section class="panel">
      <div class="panel-head"><h2>额度与用量走势</h2><div class="row">${groups.length > 1 ? `<div class="segmented" role="radiogroup" aria-label="额度组">${groups.map(g => `<button role="radio" aria-checked="${st.group === g}" class="${st.group === g ? 'on' : ''}" data-act="acct-group" data-k="${g}">${GROUPS[g]}</button>`).join('')}</div>` : ''}<div class="segmented" id="acct-range" role="radiogroup" aria-label="时间范围"></div></div></div>
      ${s ? `${liveBanner(s.live, s.sessions)}<div class="tiles kpis">${kpis}</div>
      <div class="charts">
        ${series ? chartShell('acct-quota', `额度剩余（${GROUPS[st.group]}）`, QUOTA_SERIES, '每个时间段末的剩余比例；过了重置时间按 100%') : `<figure class="chart"><figcaption><div class="chart-title">额度剩余（${GROUPS[st.group]}）</div></figcaption><div class="empty">这段时间还没有额度读数</div></figure>`}
        ${t.attempts ? chartShell('acct-tok', 'Token 用量', tokenSeriesFor(t)) : `<figure class="chart"><figcaption><div class="chart-title">Token 用量</div></figcaption><div class="empty">这段时间该账号没有经中间层的请求</div></figure>`}
      </div>` : '<div class="empty">加载中…</div>'}
    </section>
    ${s && t.attempts ? `<div class="two-col">${breakdownTable('按模型', s.byModel, g => `<span class="model-pill">${esc(g.key)}</span>`, () => 'var(--meter-key)', t.total)}${breakdownTable(`按会话 <span class="count">Token 前 ${s.bySession.length}</span>`, s.bySession, g => { const x = requestSession(g.key, s.sessions); return `<span class="src">${esc(x.source)}</span><span class="sess-link-text" title="${esc(x.name)}">${esc(x.name)}</span>`; }, () => 'var(--meter-key)', t.total, 'requests-session')}</div>` : ''}`;
  renderRangeSwitch('#acct-range', st.range, 'acct-range');
  drawCharts();
}

function drawLines(body, s, sers, fmtTip) {
  const f = frame(body, s, 1, v => `${Math.round(v * 100)}%`);
  const ptsOf = ser => s.series.map((b, i) => (ser.value(b) === null || ser.value(b) === undefined ? null : [M.l + i * f.step + f.step / 2, f.y(ser.value(b))]));
  const all = sers.map(ptsOf);
  let marks = '';
  sers.forEach((ser, j) => {
    let d = '';
    let dots = '';
    all[j].forEach((p, i) => {
      if (!p) return;
      d += `${all[j][i - 1] ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`;
      if (!all[j][i - 1] && !all[j][i + 1]) dots += `<circle cx="${p[0]}" cy="${p[1]}" r="3.5" fill="${ser.color}" stroke="var(--surface)" stroke-width="1.5"/>`;
    });
    marks += dots;
    marks += `<path d="${d}" fill="none" stroke="${ser.color}" stroke-width="2.2" ${ser.dash ? `stroke-dasharray="${ser.dash}"` : ''} stroke-linejoin="round" stroke-linecap="round"/>`;
  });
  marks += sers.map(ser => `<circle class="hover-dot hidden" r="4" fill="${ser.color}" stroke="var(--surface)" stroke-width="2"/>`).join('');
  mountChart(body, f, marks, i => {
    const b = s.series[i];
    return `<div class="tip-head">${bucketRange(b.t, s.bucketMs)} 末</div>${sers.map(ser => `<div class="tip-row"><i style="background:${ser.color}"></i>${esc(ser.label)}<b>${fmtTip(ser.value(b))}</b></div>`).join('')}`;
  }, 'line', i => all.map(pts => pts[i]));
}

// ---------------------------------------------------------------- 蜂群看板（Swarm）

const SWARM_STATUS = {
  running: ['执行中', 'good', 'running'],
  idle: ['待命中', 'current', ''],
  ended: ['已结束', '', ''],
};
const MEMBER_STATE = {
  working: ['执行中', 'good', 'running'],
  waiting: ['等待唤醒', 'current', ''],
  stopped: ['已停止', '', ''],
  killed: ['已结束', '', ''],
};
const TRACE_TYPE_META = {
  PLANNER_RESPONSE: ['模型思考 / 调用', 't-planner'],
  GENERIC: ['工具输出', 't-tool'],
  ERROR_MESSAGE: ['错误', 't-error'],
  USER_INPUT: ['用户输入', 't-user'],
  SYSTEM_MESSAGE: ['系统消息', 't-system'],
  CHECKPOINT: ['上下文压缩', 't-system'],
};

function swarmTokenCachePct(t) {
  if (!t) return null;
  const denom = (t.input || 0) + (t.cachedRead || 0);
  return denom > 0 ? t.cachedRead / denom : null;
}

function renderInlineMd(escapedLine, rosterSet) {
  const codeSpans = [];
  let s = escapedLine.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSpans.push(`<code>${code}</code>`) - 1;
    return `\x00CODE${idx}\x00`;
  });
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/(^|[^\w.-])@([a-z0-9][a-z0-9_-]{0,23})(?=$|[^\w-])/gi, (full, pre, handle) => {
    const key = handle.toLowerCase();
    if (key === 'all') return `${pre}<span class="mention-pill all">@all</span>`;
    if (rosterSet.has(key)) return `${pre}<button type="button" class="mention-pill" data-act="swarm-mention" data-member="${esc(key)}" title="查看 ${esc(key)} 执行轨迹">@${esc(handle)}</button>`;
    return full;
  });
  return s.replace(/\x00CODE(\d+)\x00/g, (_, i) => codeSpans[Number(i)] || '');
}

function renderBoardText(rawText, rosterNames = []) {
  const rosterSet = new Set(rosterNames.map(n => String(n).toLowerCase()));
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const blocks = [];
  const fenceRe = /```([^\n`]*)\n([\s\S]*?)```/g;
  let last = 0;
  let m;
  const pushText = segment => {
    if (!segment) return;
    const lines = segment.split('\n');
    let listType = '';
    let listItems = [];
    let para = [];
    const flushPara = () => {
      if (!para.length) return;
      blocks.push(`<p>${para.join('<br>')}</p>`);
      para = [];
    };
    const flushList = () => {
      if (!listItems.length) return;
      const tag = listType === 'ol' ? 'ol' : 'ul';
      blocks.push(`<${tag} class="md-${tag}">${listItems.map(li => `<li>${li}</li>`).join('')}</${tag}>`);
      listItems = [];
      listType = '';
    };
    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      if (!line.trim()) { flushPara(); flushList(); continue; }
      if (/^-{3,}$/.test(line.trim())) { flushPara(); flushList(); blocks.push('<hr class="md-hr">'); continue; }
      const hm = line.match(/^#{1,4}\s+(.+)$/);
      if (hm) { flushPara(); flushList(); blocks.push(`<div class="md-h">${renderInlineMd(esc(hm[1]), rosterSet)}</div>`); continue; }
      const ulm = line.match(/^\s*[-*]\s+(.+)$/);
      if (ulm) {
        flushPara();
        if (listType && listType !== 'ul') flushList();
        listType = 'ul';
        listItems.push(renderInlineMd(esc(ulm[1]), rosterSet));
        continue;
      }
      const olm = line.match(/^\s*\d+[.)]\s+(.+)$/);
      if (olm) {
        flushPara();
        if (listType && listType !== 'ol') flushList();
        listType = 'ol';
        listItems.push(renderInlineMd(esc(olm[1]), rosterSet));
        continue;
      }
      flushList();
      para.push(renderInlineMd(esc(line), rosterSet));
    }
    flushPara();
    flushList();
  };
  while ((m = fenceRe.exec(text)) !== null) {
    pushText(text.slice(last, m.index));
    blocks.push(`<pre class="md-pre"><code>${esc(m[2].replace(/\n$/, ''))}</code></pre>`);
    last = m.index + m[0].length;
  }
  pushText(text.slice(last));
  return blocks.join('');
}

function postFlagsHtml(text) {
  const flags = [];
  if (/\[done\]/i.test(text)) flags.push('<span class="post-flag done">done</span>');
  if (/\[blocked\]/i.test(text)) flags.push('<span class="post-flag blocked">blocked</span>');
  if (/\[stall\]/i.test(text)) flags.push('<span class="post-flag stall">stall</span>');
  return flags.join('');
}

async function loadSwarms({ quiet = false } = {}) {
  const st = ui.swarmsList;
  if (st.loading) return;
  st.loading = true;
  if (!st.at) renderSwarmsList({ loading: true });
  try {
    const res = await api('GET', '/api/swarms');
    st.items = res.items || [];
    st.at = Date.now();
  } catch (error) {
    if (!quiet) toast(`蜂群列表加载失败：${error.message}`, true);
  } finally {
    st.loading = false;
  }
  renderSwarmsList();
}

function renderSwarmsList({ loading = false } = {}) {
  const el = $('#swarms-view');
  if (!el) return;
  const items = ui.swarmsList.items || [];
  const shellReady = Boolean(el.querySelector('#swarm-list-grid'));
  if (!shellReady) {
    el.innerHTML = `
      <section class="tiles" id="swarms-tiles" aria-label="蜂群概览"></section>
      <section class="panel">
        <div class="panel-head">
          <div class="row">
            <h2>蜂群会话 <span class="count" id="swarms-count"></span></h2>
            <div class="filters" id="swarms-filters"></div>
          </div>
          <div class="row">
            <input id="swarm-list-search" class="input search-input" type="search" placeholder="搜索标题、目标、会话名或目录…" value="${esc(ui.swarmSearch)}" autocomplete="off">
          </div>
        </div>
        <div id="swarm-list-grid"></div>
      </section>`;
  }

  const counts = { all: items.length, running: 0, idle: 0, ended: 0 };
  let workingMembers = 0;
  let waitingMembers = 0;
  let totalBoard = 0;
  for (const s of items) {
    if (counts[s.status] !== undefined) counts[s.status] += 1;
    if (s.active) {
      workingMembers += s.counts?.working || 0;
      waitingMembers += s.counts?.waiting || 0;
    }
    totalBoard += s.boardCount || 0;
  }

  $('#swarms-tiles').innerHTML = [
    `<div class="tile"><div class="tile-label">活跃蜂群</div><div class="tile-val">${counts.running + counts.idle}</div><div class="tile-sub">${counts.running} 执行中 · ${counts.idle} 待命 · 共 ${counts.all} 个</div></div>`,
    `<div class="tile"><div class="tile-label">活跃工作节点</div><div class="tile-val">${workingMembers}</div><div class="tile-sub">${waitingMembers} 个等待唤醒</div></div>`,
    `<div class="tile"><div class="tile-label">累计消息板</div><div class="tile-val">${int(totalBoard)}</div><div class="tile-sub">跨全部蜂群 board.jsonl</div></div>`,
  ].join('');

  $('#swarms-filters').innerHTML = [
    ['all', '全部'],
    ['running', '执行中'],
    ['idle', '待命中'],
    ['ended', '已结束'],
  ].filter(([k]) => k === 'all' || counts[k] > 0)
    .map(([k, lbl]) => `<button class="chip ${ui.swarmFilter === k ? 'on' : ''}" data-act="swarm-list-filter" data-k="${k}">${lbl} ${counts[k]}</button>`).join('');

  const q = ui.swarmSearch.trim().toLowerCase();
  const filtered = items
    .filter(s => ui.swarmFilter === 'all' || s.status === ui.swarmFilter)
    .filter(s => !q || `${s.title} ${s.id} ${s.goal?.title || ''} ${s.goal?.line || ''} ${s.session?.name || ''} ${s.session?.cwd || ''}`.toLowerCase().includes(q));

  $('#swarms-count').textContent = filtered.length;
  const grid = $('#swarm-list-grid');
  if (loading && !items.length) { grid.innerHTML = '<div class="empty">正在扫描本地蜂群…</div>'; return; }
  if (!filtered.length) {
    grid.innerHTML = `<div class="empty">${items.length ? '没有符合筛选条件的蜂群' : '当前未检测到 Antigravity /swarm 蜂群记录（启动 /swarm 后自动出现在这里）'}</div>`;
    return;
  }
  grid.innerHTML = `<div class="swarm-list-grid">${filtered.map(s => {
    const [slbl, stone, scls] = SWARM_STATUS[s.status] || [s.status, '', ''];
    const liveRoster = (s.roster || []).filter(r => r.state !== 'killed');
    const killedCount = s.counts?.killed || 0;
    const sess = s.session;
    const pills = [
      ...liveRoster.slice(0, 8).map(r => `<span class="roster-pill ${r.stalled ? 'stalled' : r.state}" title="${esc(`${r.name} · ${r.role === 'coordinator' ? '协调者' : '工作节点'}${r.lastTool ? ` · 最近 ${r.lastTool}` : ''}`)}"><span class="bdot"></span>${esc(r.name)}</span>`),
      liveRoster.length > 8 ? `<span class="roster-pill muted-pill">+${liveRoster.length - 8}</span>` : '',
      killedCount ? `<span class="roster-pill muted-pill">${killedCount} 已结束</span>` : '',
    ].join('');
    return `<article class="swarm-card ${s.status === 'running' ? 'is-running' : ''}" data-act="goto-swarm" data-id="${esc(encodeURIComponent(s.id))}" tabindex="0">
      <div class="swarm-card-head">
        <div class="swarm-card-title">${esc(s.title)}</div>
        ${badge(slbl, stone, scls)}
      </div>
      ${s.goal?.line ? `<div class="swarm-card-goal">${esc(s.goal.line)}</div>` : ''}
      <div class="swarm-card-meta">
        ${sess ? `<span class="src">${esc(sess.paseo ? 'Paseo' : (sess.client || 'ACP'))}</span><span>${esc(sess.name || sess.key.slice(0, 8))}</span>${sess.account ? acct(sess.account, '', true) : ''}${sess.cwd ? `<span title="${esc(sess.cwd)}">${esc(shortPath(sess.cwd))}</span>` : ''}` : `<code>${esc(s.id.slice(0, 8))}</code><span class="muted">独立会话</span>`}
      </div>
      ${pills ? `<div class="swarm-roster-pills">${pills}</div>` : ''}
      <div class="swarm-card-foot">
        <span>${s.counts.working} 执行 · ${s.counts.waiting} 等待 · ${int(s.boardCount)} 条消息</span>
        <span>${s.totalTokens?.total ? `≈ ${tok(s.totalTokens.total)} tok · ` : ''}更新于 ${ago(s.updatedAt, true)}</span>
      </div>
    </article>`;
  }).join('')}</div>`;
}

async function loadSwarmDetail({ quiet = false } = {}) {
  const st = ui.swarm;
  if (!st.id || st.loading) return;
  const reqId = st.id;
  st.loading = true;
  if (!st.data) renderSwarmDetail({ loading: true });
  try {
    const detail = await api('GET', `/api/swarms/${encodeURIComponent(reqId)}`);
    if (ui.swarm.id !== reqId) return;
    st.data = detail;
    st.at = Date.now();
    renderPageHeader();
    renderSwarmDetail();
    // 如果右侧抽屉正打开当前蜂群的某个成员，且步数有更新，自动静默同步轨迹
    if (ui.drawer.type === 'swarm-member' && ui.swarmTrace.swarmId === reqId && ui.swarmTrace.member) {
      const m = detail.members.find(x => x.name === ui.swarmTrace.member);
      if (m && m.stats.steps !== ui.swarmTrace.stepsSeen) {
        openSwarmMemberDrawer(reqId, ui.swarmTrace.member, { quiet: true });
      }
    }
  } catch (error) {
    if (!quiet) toast(`蜂群详情加载失败：${error.message}`, true);
    if (!st.data) renderSwarmDetail({ error: error.message });
  } finally {
    st.loading = false;
  }
}

function renderMemberCard(m, swarmId) {
  const isStalled = m.stalledMs > 0;
  const [slbl, stone, scls] = isStalled ? [`疑似卡住 ${dur(m.stalledMs, true)}`, 'warning', ''] : (MEMBER_STATE[m.state] || [m.state, '', '']);
  const stateCls = isStalled ? 'state-stalled' : `state-${m.state}`;
  const selected = ui.drawer.type === 'swarm-member' && ui.drawer.id === `${swarmId}:${m.name}`;
  const wsShort = m.workspace ? shortPath(m.workspace) : '';
  const hit = swarmTokenCachePct(m.stats.tokens);
  const recentTrail = (m.stats.recentTools || []).slice(0, -1).slice(-4);
  const lastErrRecent = m.stats.lastError && (!m.stats.lastStepAt || (Date.parse(m.stats.lastStepAt) - Date.parse(m.stats.lastError.at || 0)) < 120_000);
  const thoughtOrContent = m.stats.lastThinking || m.stats.lastContent;

  return `<div class="member-card ${stateCls} ${selected ? 'selected' : ''}" data-act="swarm-member-open" data-member="${esc(m.name)}" tabindex="0">
    <div class="member-head">
      <div class="member-name-row">
        <span class="member-name">${esc(m.name)}</span>
        <span class="role-tag ${m.role === 'coordinator' ? 'coord' : ''}">${m.role === 'coordinator' ? '协调者' : '工作节点'}</span>
        ${m.unreadCount > 0 ? `<span class="unread-pill" title="已读到 #${m.lastReadSeq}，消息板最新 #${ui.swarm.data?.latestSeq || 0}">未读 ${m.unreadCount}</span>` : ''}
      </div>
      ${badge(slbl, stone, scls)}
    </div>
    <div class="member-meta">
      ${m.model ? `<span class="model-pill">${esc(m.model)}</span>` : ''}
      <span class="ws-pill" title="${esc(m.workspace || m.workspaceMode)}">${esc(m.workspaceMode)}${wsShort ? ` · ${esc(wsShort)}` : ''}</span>
      ${m.boardPosts ? `<span>发帖 ${m.boardPosts}</span>` : ''}
      ${m.stats.lastStepAt ? `<span title="最后轨迹 ${esc(fullTime(m.stats.lastStepAt))}">活跃于 ${ago(m.stats.lastStepAt, true)}</span>` : ''}
    </div>
    ${m.task ? `<div class="member-task">${esc(m.task)}</div>` : ''}
    ${(m.stats.lastTool || thoughtOrContent || m.stats.lastError) ? `<div class="member-activity ${lastErrRecent ? 'has-err' : ''}">
      ${m.stats.lastTool ? `<div class="member-tool-line"><span class="tool-name">${esc(m.stats.lastTool.name)}</span><span class="tool-preview" title="${esc(m.stats.lastTool.preview)}">${esc(m.stats.lastTool.preview || '—')}</span>${m.stats.lastTool.at ? `<span class="tool-time">${ago(m.stats.lastTool.at, true)}</span>` : ''}</div>` : ''}
      ${recentTrail.length ? `<div class="tool-trail">${recentTrail.map(t => `<span class="tool-trail-item" title="${esc(`${t.name}: ${t.preview}`)}">${esc(t.name)}</span>`).join('')}</div>` : ''}
      ${lastErrRecent ? `<div class="member-err-line" title="${esc(m.stats.lastError.message)}">⚠ ${esc(summarizeError(m.stats.lastError.message))}</div>` : ''}
      ${thoughtOrContent ? `<div class="member-thought">${esc(thoughtOrContent)}</div>` : ''}
    </div>` : ''}
    <div class="member-foot">
      <span>${int(m.stats.modelCalls)} 模型 · ${int(m.stats.toolCalls)} 工具 · ${tok(m.stats.tokens.total)} tok${hit !== null ? ` (${pct(hit)} 缓存)` : ''}${m.stats.errors ? ` · ${m.stats.errors} 错误` : ''}</span>
      <span class="member-foot-actions">
        ${m.boardPosts ? `<button type="button" class="btn btn-xs btn-ghost" data-act="swarm-board-sender" data-k="${esc(m.name)}" title="在右侧消息板只看该成员发言">只看发言</button>` : ''}
        <span style="color:var(--accent);font-weight:550">轨迹 →</span>
      </span>
    </div>
  </div>`;
}

function renderSwarmBoard(s) {
  const st = ui.swarm;
  const senderCounts = {};
  let briefCount = 0;
  for (const p of s.board || []) {
    senderCounts[p.agent] = (senderCounts[p.agent] || 0) + 1;
    if (p.kind === 'brief') briefCount += 1;
  }
  const senders = Object.entries(senderCounts).sort((a, b) => (a[0] === 'coordinator' ? -1 : b[0] === 'coordinator' ? 1 : b[1] - a[1]));

  const chipsEl = $('#swarm-board-senders');
  if (chipsEl) {
    chipsEl.innerHTML = [
      `<button type="button" class="chip ${st.boardSender === 'all' ? 'on' : ''}" data-act="swarm-board-sender" data-k="all">全部 ${s.board.length}</button>`,
      ...senders.map(([agent, cnt]) => `<button type="button" class="chip ${st.boardSender === agent ? 'on' : ''}" data-act="swarm-board-sender" data-k="${esc(agent)}">${esc(agent)} ${cnt}</button>`),
    ].join('');
  }
  const optsEl = $('#swarm-board-opts');
  if (optsEl) {
    optsEl.innerHTML = `
      ${briefCount ? `<button type="button" class="chip ${st.boardHideBrief ? 'on' : ''}" data-act="swarm-toggle-brief" title="隐藏开场任务派发（brief）贴">隐藏 Brief (${briefCount})</button>` : ''}
      <button type="button" class="btn btn-xs" data-act="swarm-board-order" title="切换消息排序">${st.boardOrder === 'desc' ? '最新在前 ↓' : '时间正序 ↑'}</button>`;
  }

  const q = st.boardSearch.trim().toLowerCase();
  let posts = (s.board || [])
    .filter(p => st.boardSender === 'all' || p.agent === st.boardSender)
    .filter(p => !st.boardHideBrief || p.kind !== 'brief')
    .filter(p => !q || `${p.agent} ${p.text} #${p.seq}`.toLowerCase().includes(q));
  if (st.boardOrder === 'desc') posts = [...posts].reverse();

  const countEl = $('#swarm-board-count');
  if (countEl) countEl.textContent = posts.length === s.board.length ? `${s.board.length} 条` : `${posts.length} / ${s.board.length} 条`;

  const sig = `${s.id}|${s.latestSeq}|${s.board.length}|${st.boardSender}|${st.boardHideBrief}|${st.boardOrder}|${q}|${[...st.expandedPosts].sort().join(',')}`;
  const feed = $('#swarm-board-feed');
  if (!feed || sig === st.boardSig) return;
  st.boardSig = sig;

  const rosterNames = (s.members || []).map(m => m.name);
  const rosterSet = new Set(rosterNames);
  if (!posts.length) {
    feed.innerHTML = `<div class="empty">${s.board.length ? '没有匹配筛选条件的消息' : '消息板暂无内容'}</div>`;
    return;
  }
  feed.innerHTML = posts.map(p => {
    const isLong = p.text.length > 900 || p.text.split('\n').length > 14;
    const expanded = st.expandedPosts.has(p.seq);
    const isCoord = p.agent === 'coordinator';
    const clickableMember = rosterSet.has(p.agent);
    return `<article class="board-post ${p.kind === 'brief' ? 'is-brief' : ''} ${isCoord ? 'is-coord' : ''}" data-seq="${p.seq}">
      <div class="board-post-head">
        <div class="board-post-left">
          <span class="seq-tag">#${p.seq}</span>
          <button type="button" class="agent-pill ${isCoord ? 'coord' : ''}" data-act="${clickableMember ? 'swarm-member-open' : 'swarm-board-sender'}" data-member="${esc(p.agent)}" data-k="${esc(p.agent)}" title="${clickableMember ? `点击查看 ${p.agent} 执行轨迹` : ''}">${esc(p.agent)}</button>
          ${p.kind ? `<span class="kind-tag">${esc(p.kind)}</span>` : ''}
          ${postFlagsHtml(p.text)}
        </div>
        <span class="board-post-time" title="${p.time ? esc(fullTime(p.time)) : esc(p.rawTime)}">${p.time ? `${hms(p.time)} · ${ago(p.time, true)}` : esc(p.rawTime || '—')}</span>
      </div>
      <div class="board-post-body ${isLong && !expanded ? 'collapsed' : ''}">${renderBoardText(p.text, rosterNames)}</div>
      ${isLong ? `<button type="button" class="btn btn-xs btn-ghost board-expand-btn" data-act="swarm-post-expand" data-seq="${p.seq}">${expanded ? '收起内容' : '展开全文'}</button>` : ''}
    </article>`;
  }).join('');
}

function renderSwarmDetail({ loading = false, error = '' } = {}) {
  const el = $('#swarm-detail');
  if (!el) return;
  const st = ui.swarm;
  const s = st.data;
  if (error && !s) {
    el.innerHTML = `<section class="panel"><div class="empty">加载失败：${esc(error)}。<a href="#/swarms">返回蜂群列表</a></div></section>`;
    return;
  }
  if (loading || !s) {
    el.innerHTML = '<section class="panel"><div class="empty">正在加载蜂群实时状态…</div></section>';
    return;
  }

  // 持久外壳：仅在切换不同 swarm 时重建，确保 3s 刷新不打断消息板搜索框输入焦点
  if (el.dataset.swarmId !== s.id) {
    el.dataset.swarmId = s.id;
    st.boardSig = '';
    el.innerHTML = `
      <section class="panel" id="swarm-head-panel"></section>
      <div id="swarm-plan-slot"></div>
      <div class="swarm-workspace">
        <section class="panel" id="swarm-members-panel">
          <div class="panel-head">
            <h2>成员花名册 <span class="count" id="swarm-members-count"></span></h2>
            <span class="muted small">点击任意成员查看实时轨迹</span>
          </div>
          <div id="swarm-members-slot"></div>
        </section>
        <section class="panel board-panel">
          <div class="panel-head">
            <h2>共享消息板 <span class="count" id="swarm-board-count"></span></h2>
            <div class="row" id="swarm-board-opts"></div>
          </div>
          <div class="board-toolbar">
            <div class="board-toolbar-top">
              <div class="filters" id="swarm-board-senders"></div>
              <input id="swarm-board-search" class="input search-input" type="search" placeholder="搜索消息内容、@提及或 #序号…" value="${esc(st.boardSearch)}" autocomplete="off">
            </div>
          </div>
          <div class="board-feed" id="swarm-board-feed"></div>
        </section>
      </div>`;
  }

  const [slbl, stone, scls] = SWARM_STATUS[s.status] || [s.status, '', ''];
  const switcherList = ui.data?.swarms?.items || ui.swarmsList.items || [];
  const switcher = switcherList.length > 1
    ? switcherList.slice(0, 8).map(x => `<a class="chip ${x.id === s.id ? 'on' : ''}" href="#/swarm/${encodeURIComponent(x.id)}" title="${esc(x.title)}">${esc(x.title.length > 18 ? `${x.title.slice(0, 17)}…` : x.title)}</a>`).join('')
    : '';
  const sess = s.session;
  const hit = swarmTokenCachePct(s.totalTokens);
  const elapsed = s.createdAt ? dur(Date.now() - Date.parse(s.createdAt), true) : '—';

  $('#swarm-head-panel').innerHTML = `
    <div class="crumbs"><a href="#/swarms">← 全部蜂群</a>${switcher ? `<div class="filters">${switcher}</div>` : ''}</div>
    <div class="detail-head">
      <div style="min-width:0;flex:1">
        <div class="detail-title">${esc(s.title)}${badge(slbl, stone, scls)}</div>
        ${s.goal?.title || s.goal?.line ? `<div class="muted small" style="margin-top:4px">${s.goal.title ? `<b>${esc(s.goal.title)}</b>` : ''}${s.goal.title && s.goal.line ? ' · ' : ''}${esc(s.goal.line || '')}</div>` : ''}
        <div class="acard-meta" style="margin-top:6px">
          ${sess ? `<span class="src">${esc(sess.paseo ? 'Paseo' : (sess.client || 'ACP'))}</span><span>${esc(sess.name || sess.key.slice(0, 8))}</span>${sess.account ? ` · <a href="#/account/${encodeURIComponent(sess.account)}" style="text-decoration:none">${acct(sess.account, '', true)}</a>` : ''}${sess.cwd ? ` · <span title="${esc(sess.cwd)}">${esc(shortPath(sess.cwd))}</span>` : ''}` : ''}
          <span> · <code>${esc(s.id.slice(0, 8))}</code>${copyBtn(s.id, '复制蜂群 ID')}</span>
          ${s.updatedAt ? ` · <span title="${esc(fullTime(s.updatedAt))}">同步于 ${hms(new Date(st.at || Date.now()).toISOString())}</span>` : ''}
        </div>
      </div>
      <div class="row nowrap">
        <button type="button" class="swarm-live-toggle ${st.autoRefresh ? 'on' : ''}" data-act="swarm-auto-refresh" title="切换 3 秒自动刷新">
          <span class="bdot"></span><span>${st.autoRefresh ? '实时 3s' : '已暂停'}</span>
        </button>
        <button type="button" class="btn btn-sm" data-act="swarm-refresh-now" title="立即重新读取磁盘状态">${ic('refresh', 'ic-sm')}刷新</button>
        ${sess?.key ? `<button type="button" class="btn btn-sm" data-act="requests-session" data-id="${esc(encodeURIComponent(sess.key))}">会话请求</button>` : ''}
      </div>
    </div>
    <div class="swarm-kpis">
      <div class="tile"><div class="tile-label">执行中成员</div><div class="tile-val">${s.counts.working}</div><div class="tile-sub">${s.counts.waiting} 等待 · ${s.counts.killed} 已结束</div></div>
      <div class="tile"><div class="tile-label">消息板</div><div class="tile-val">${int(s.boardCount)}</div><div class="tile-sub">最新 #${s.latestSeq}${s.lastBoardAt ? ` · ${ago(s.lastBoardAt, true)}` : ''}</div></div>
      <div class="tile"><div class="tile-label">累计 Token</div><div class="tile-val">${tok(s.totalTokens?.total || 0)}</div><div class="tile-sub">${hit !== null ? `缓存命中 ${pct1(hit)} · ` : ''}输出 ${tok(s.totalTokens?.output || 0)}</div></div>
      <div class="tile"><div class="tile-label">模型 / 工具调用</div><div class="tile-val">${int(s.totalModelCalls)}</div><div class="tile-sub">${int(s.totalToolCalls)} 次工具${s.totalErrors ? ` · ${s.totalErrors} 错误` : ''}</div></div>
      <div class="tile"><div class="tile-label">已运行时长</div><div class="tile-val">${elapsed}</div><div class="tile-sub">${s.createdAt ? `始于 ${clock(s.createdAt)}` : '—'}</div></div>
    </div>`;

  const planSlot = $('#swarm-plan-slot');
  const threads = s.plan?.threads || [];
  if (threads.length) {
    const memberByName = new Map((s.members || []).map(m => [m.name, m]));
    planSlot.innerHTML = `<section class="panel">
      <div class="panel-head"><h2>并行工作流（Threads）<span class="count">${threads.length}</span></h2><span class="muted small">来自 plan.json</span></div>
      <div class="swarm-threads">${threads.map(th => `<div class="thread-card">
        <div class="thread-title">${esc(th.title || th.id)}</div>
        ${th.goal ? `<div class="thread-goal">${esc(th.goal)}</div>` : ''}
        ${Array.isArray(th.tasks) && th.tasks.length ? `<div class="thread-members">${th.tasks.map(name => {
          const mm = memberByName.get(name);
          const cls = mm ? (mm.stalledMs > 0 ? 'stalled' : mm.state) : 'muted-pill';
          return `<button type="button" class="roster-pill thread-member-btn ${cls}" data-act="swarm-member-open" data-member="${esc(name)}"><span class="bdot"></span>${esc(name)}</button>`;
        }).join('')}</div>` : ''}
      </div>`).join('')}</div>
    </section>`;
  } else {
    planSlot.innerHTML = '';
  }

  const activeMembers = (s.members || []).filter(m => m.state !== 'killed');
  const killedMembers = (s.members || []).filter(m => m.state === 'killed');
  $('#swarm-members-count').textContent = `${activeMembers.length} 活跃 / ${s.members.length} 总计`;
  $('#swarm-members-slot').innerHTML = `
    <div class="member-list">${activeMembers.map(m => renderMemberCard(m, s.id)).join('') || '<div class="empty">当前没有运行中或等待中的成员</div>'}</div>
    ${killedMembers.length ? `<details class="killed-members" ${st.killedOpen ? 'open' : ''}>
      <summary>已结束成员（${killedMembers.length}）</summary>
      <div class="member-list">${killedMembers.map(m => renderMemberCard(m, s.id)).join('')}</div>
    </details>` : ''}`;

  renderSwarmBoard(s);
}

async function openSwarmMemberDrawer(swarmId, memberName, { quiet = false } = {}) {
  const tr = ui.swarmTrace;
  const switched = tr.swarmId !== swarmId || tr.member !== memberName;
  if (switched) {
    Object.assign(tr, { swarmId, member: memberName, data: null, limit: 80, filter: 'all', order: 'desc', stepsSeen: 0 });
  }
  ui.drawer = { type: 'swarm-member', id: `${swarmId}:${memberName}` };
  $('#drawer').classList.add('drawer-wide');
  $('#drawer-backdrop').classList.remove('hidden');
  $('#drawer').classList.remove('hidden');
  for (const card of document.querySelectorAll('.member-card')) {
    card.classList.toggle('selected', card.dataset.member === memberName);
  }
  if (!quiet || !tr.data) renderSwarmMemberDrawer({ loading: true });

  tr.loading = true;
  try {
    const res = await api('GET', `/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(memberName)}/transcript?limit=${tr.limit}`);
    if (ui.drawer.type !== 'swarm-member' || ui.swarmTrace.swarmId !== swarmId || ui.swarmTrace.member !== memberName) return;
    tr.data = res;
    tr.stepsSeen = res.totalSteps || 0;
  } catch (error) {
    if (!quiet) toast(`轨迹加载失败：${error.message}`, true);
  } finally {
    tr.loading = false;
  }
  renderSwarmMemberDrawer();
}

function renderSwarmMemberDrawer({ loading = false } = {}) {
  const tr = ui.swarmTrace;
  const members = ui.swarm.data?.members || [];
  const idx = members.findIndex(m => m.name === tr.member);
  const memberSummary = idx >= 0 ? members[idx] : null;
  const data = tr.data;
  const state = memberSummary?.state || data?.state || 'working';
  const [slbl, stone, scls] = memberSummary?.stalledMs > 0
    ? [`疑似卡住 ${dur(memberSummary.stalledMs, true)}`, 'warning', '']
    : (MEMBER_STATE[state] || [state, '', '']);

  $('#drawer-title').textContent = `${tr.member}`;
  $('#drawer-sub').textContent = `${(memberSummary?.role || data?.role) === 'coordinator' ? '协调者' : '工作节点'} · ${data?.model || memberSummary?.model || '—'}${data ? ` · 共 ${int(data.totalSteps)} 步` : ''}`;
  $('#drawer-nav').innerHTML = `
    <button type="button" class="icon-btn" data-act="swarm-trace-refresh" title="刷新轨迹">${ic('refresh', 'ic-sm')}</button>
    <button type="button" class="icon-btn" data-act="drawer-step" data-dir="-1" ${idx <= 0 ? 'disabled' : ''} title="上一成员 (↑)">${ic('chevU')}</button>
    <button type="button" class="icon-btn" data-act="drawer-step" data-dir="1" ${idx < 0 || idx >= members.length - 1 ? 'disabled' : ''} title="下一成员 (↓)">${ic('chevD')}</button>`;

  const body = $('#drawer-body');
  const prevScroll = (!loading && body.dataset.traceMember === `${tr.swarmId}:${tr.member}`) ? body.scrollTop : 0;
  body.dataset.traceMember = `${tr.swarmId}:${tr.member}`;
  if (loading && !data) {
    body.innerHTML = '<div class="empty">正在加载成员执行轨迹…</div>';
    return;
  }
  if (!data) {
    body.innerHTML = '<div class="empty">未找到该成员的 transcript.jsonl</div>';
    return;
  }

  const stats = memberSummary?.stats;
  const hit = swarmTokenCachePct(stats?.tokens);
  const rawSteps = data.steps || [];
  const filtered = rawSteps.filter(step => {
    if (tr.filter === 'planner') return step.type === 'PLANNER_RESPONSE';
    if (tr.filter === 'tool') return step.type === 'GENERIC';
    if (tr.filter === 'other') return !['PLANNER_RESPONSE', 'GENERIC'].includes(step.type);
    return true;
  });
  const ordered = tr.order === 'desc' ? [...filtered].reverse() : filtered;

  const stepHtml = step => {
    const [tlbl, tcls] = TRACE_TYPE_META[step.type] || [step.type, 't-system'];
    const tokText = step.tokens ? `in ${tok(step.tokens.input)} · cache ${tok(step.tokens.cachedRead)} · out ${tok(step.tokens.output)}` : '';
    const toolsHtml = step.toolCalls?.length
      ? `<div class="trace-tools">${step.toolCalls.map(tc => {
          const argKeys = Object.keys(tc.args || {});
          const argsJson = argKeys.length ? JSON.stringify(tc.args, null, 2) : '';
          return `<div class="trace-tool-call">
            <div class="trace-tool-head"><span class="tool-name">${esc(tc.name)}</span><span class="tool-preview" title="${esc(tc.preview)}">${esc(tc.preview || '—')}</span></div>
            ${argsJson ? `<details class="trace-args"><summary>查看参数（${argKeys.length} 项）</summary><pre class="trace-pre">${esc(argsJson)}</pre></details>` : ''}
          </div>`;
        }).join('')}</div>`
      : '';
    let contentHtml = '';
    if (step.type === 'GENERIC') {
      const preview = (step.content || '').split('\n').slice(0, 2).join(' ').slice(0, 120);
      contentHtml = `<details class="trace-output"><summary>展开输出${step.truncated ? '（已截断）' : ''}：${esc(preview || '（空）')}</summary><pre class="trace-pre">${esc(step.content || '')}</pre></details>`;
    } else if (step.content) {
      contentHtml = step.type === 'SYSTEM_MESSAGE' || step.type === 'CHECKPOINT'
        ? `<details class="trace-output"><summary>查看内容（${step.content.length} 字符）</summary><pre class="trace-pre">${esc(step.content)}</pre></details>`
        : `<div class="trace-content">${esc(step.content)}</div>`;
    }
    return `<div class="trace-step ${tcls}">
      <div class="trace-step-head">
        <div class="row"><span class="seq-tag">#${step.index}</span><span class="trace-type">${esc(tlbl)}</span>${step.model ? `<span class="model-pill">${esc(step.model)}</span>` : ''}</div>
        <div class="row">${tokText ? `<span>${esc(tokText)}</span>` : ''}${step.at ? `<span title="${esc(fullTime(step.at))}">${hms(step.at)}</span>` : ''}</div>
      </div>
      ${step.error ? `<div class="err-box"><pre>${esc(step.error)}</pre></div>` : ''}
      ${step.thinking ? `<details class="trace-thinking"><summary>思考过程：${esc(step.thinking.replace(/\s+/g, ' ').slice(0, 96))}${step.thinking.length > 96 ? '…' : ''}</summary><pre class="trace-pre">${esc(step.thinking)}</pre></details>` : ''}
      ${toolsHtml}
      ${contentHtml}
    </div>`;
  };

  body.innerHTML = `
    <div class="row" style="justify-content:space-between;flex-wrap:wrap">
      <div class="row">${badge(slbl, stone, scls)}<span class="ws-pill" title="${esc(data.workspace || data.workspaceMode)}">${esc(data.workspaceMode)}${data.workspace ? ` · ${esc(shortPath(data.workspace))}` : ''}</span></div>
      <div class="row"><code class="small muted">${esc(data.conversationId.slice(0, 12))}…</code>${copyBtn(data.conversationId, '复制会话 ID')}${data.workspace ? copyBtn(data.workspace, '复制工作区路径') : ''}</div>
    </div>
    ${stats ? `<div class="drawer-card">
      <h3>执行统计</h3>
      <dl class="kv-list">
        <div class="kv-row"><dt>模型 / 工具调用</dt><dd class="tnum">${int(stats.modelCalls)} 次模型 · ${int(stats.toolCalls)} 次工具${stats.errors ? ` · ${stats.errors} 次错误` : ''}</dd></div>
        <div class="kv-row"><dt>累计 Token</dt><dd class="tnum">${tok(stats.tokens.total)}（缓存读 ${tok(stats.tokens.cachedRead)} · 输入 ${tok(stats.tokens.input)} · 输出 ${tok(stats.tokens.output)}${hit !== null ? ` · 命中 ${pct1(hit)}` : ''}）</dd></div>
        ${memberSummary?.task ? `<div class="kv-row"><dt>分配任务</dt><dd>${esc(memberSummary.task)}</dd></div>` : ''}
      </dl>
    </div>` : ''}
    <div class="trace-toolbar">
      <div class="filters">
        ${[['all', '全部'], ['planner', '思考与调用'], ['tool', '工具输出'], ['other', '系统/错误']].map(([k, lbl]) => `<button type="button" class="chip ${tr.filter === k ? 'on' : ''}" data-act="swarm-trace-filter" data-k="${k}">${lbl}</button>`).join('')}
      </div>
      <button type="button" class="btn btn-xs" data-act="swarm-trace-order">${tr.order === 'desc' ? '最新在前 ↓' : '时间正序 ↑'}</button>
    </div>
    <div class="trace-list">${ordered.map(stepHtml).join('') || '<div class="empty">当前筛选条件下无轨迹步骤</div>'}</div>
    ${data.totalSteps > rawSteps.length && tr.limit < 300 ? `<div class="row center"><button type="button" class="btn btn-sm" data-act="swarm-trace-more">加载更早步骤（当前最近 ${rawSteps.length} / 共 ${int(data.totalSteps)} 步）</button></div>` : `<div class="row center muted small">已显示最近 ${rawSteps.length} / 共 ${int(data.totalSteps)} 步</div>`}`;
  if (prevScroll > 0) body.scrollTop = prevScroll;
}

// ---------------------------------------------------------------- ⌘K 命令面板

function openCmdk() {
  const dlg = $('#cmdk-dialog');
  $('#cmdk-input').value = '';
  ui.cmdkIndex = 0;
  renderCmdk('');
  dlg.showModal();
  $('#cmdk-input').focus();
}

function renderCmdk(query) {
  const q = query.trim().toLowerCase();
  const d = ui.data;
  const groups = [];
  const push = (group, list) => {
    const m = list.filter(x => !q || x.search.includes(q));
    if (m.length) groups.push({ group, items: m });
  };
  push('页面导航', NAV_GROUPS.flatMap(g => g.items.map(([k, label, icon]) => ({
    label, icon, right: `#/${k}`, search: `${label} ${k}`.toLowerCase(),
    run: () => go(k),
  }))));
  if (d) {
    push('账号', d.accounts.map(a => ({
      label: a.email, html: acct(a.email), right: a.active ? '当前' : (ACCOUNT_STATUS[a.status.reason] || [''])[0],
      search: `${a.email} ${a.meta?.paidTier || ''} ${a.note || ''}`.toLowerCase(),
      run: () => { location.hash = `#/account/${encodeURIComponent(a.email)}`; },
    })));
    push('在线会话', d.agents.filter(s => s.alive || s.waiting).slice(0, 12).map(s => ({
      label: sessionName(s), icon: 'layers', right: `${s.email.split('@')[0]} · ${sessionState(s)[0]}`,
      search: `${sessionName(s)} ${s.id} ${s.email} ${s.cwd || ''}`.toLowerCase(),
      run: () => {
        ui.sessionAccount = 'all'; ui.sessionState = 'all'; ui.flash = s.id;
        go('sessions'); renderSessions();
        setTimeout(() => document.querySelector(`tr[data-session="${CSS.escape(s.id)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
      },
    })));
    if (d.swarms?.items?.length) {
      push('蜂群', d.swarms.items.map(s => ({
        label: s.title, icon: 'swarm', right: `${(SWARM_STATUS[s.status] || [s.status])[0]} · ${s.working} 执行 · ${s.boardCount} 贴`,
        search: `${s.title} ${s.id} ${s.sessionName || ''} swarm 蜂群`.toLowerCase(),
        run: () => { location.hash = `#/swarm/${encodeURIComponent(s.id)}`; },
      })));
    }
  }
  push('快捷操作', [
    { label: '添加 / 重新登录账号', icon: 'plus', right: 'OAuth', search: 'add login 添加 账号 登录', run: () => openLogin() },
    { label: '立即巡检当前账号', icon: 'zap', right: 'POST /api/check', search: 'check 巡检 切换', run: () => $('#btn-check').click() },
    { label: '刷新健康账号额度', icon: 'refresh', right: '串行', search: 'refresh 刷新 额度', run: () => refreshQuota('healthy') },
    { label: '刷新全部账号额度（含停用 / 封禁 / 异常）', icon: 'refresh', right: '串行', search: 'refresh all 刷新 全部 额度', run: () => refreshQuota('all') },
    { label: '检查软件更新', icon: 'refresh', right: d?.version ? `v${d.version}` : 'update', search: 'update check 检查 更新 版本 git', run: () => { go('settings'); document.querySelector('[data-act="update-check"]')?.click(); } },
    ...(d?.update?.updateAvailable && d?.update?.canAutoApply ? [{ label: `立即更新到 v${d.update.latestVersion}`, icon: 'zap', right: '重启守护进程', search: 'update apply 立即更新 升级', run: () => document.querySelector('[data-act="update-apply"]')?.click() }] : []),
    { label: '切换浅色外观', icon: 'sun', right: '主题', search: 'light theme 浅色 亮色 主题', run: () => applyTheme('light') },
    { label: '切换深色外观', icon: 'moon', right: '主题', search: 'dark theme 深色 暗色 主题', run: () => applyTheme('dark') },
  ]);
  const flat = groups.flatMap(g => g.items);
  ui.cmdkItems = flat;
  if (ui.cmdkIndex >= flat.length) ui.cmdkIndex = 0;
  let idx = 0;
  $('#cmdk-list').innerHTML = groups.length
    ? groups.map(g => `<div class="cmdk-group">${g.group}</div>${g.items.map(it => {
      const i = idx++;
      return `<button type="button" class="cmdk-item ${i === ui.cmdkIndex ? 'active' : ''}" data-cmdk-idx="${i}"><span class="cmdk-item-l">${it.html || `${ic(it.icon || 'chevR', 'ic-sm')}<span>${esc(it.label)}</span>`}</span><span class="cmdk-item-r">${esc(it.right || '')}</span></button>`;
    }).join('')}`).join('')
    : '<div class="empty">没有匹配结果</div>';
}

// ---------------------------------------------------------------- 数据加载

async function load({ force = false } = {}) {
  if (!force && (document.querySelector('details.more[open]') || document.activeElement?.matches?.('select, input[type=number], input[type=search]'))) return;
  const refreshIcon = $('#btn-refresh-ui .ic');
  if (force && refreshIcon) refreshIcon.classList.add('spin');
  try {
    ui.data = await api('GET', '/api/status?events=100');
    ui.loadedAt = Date.now();
    ui.online = true;
    $('#shell').classList.remove('hidden');
    $('#auth').classList.add('hidden');
    render();
    ui.flash = null;
    loadViewData();
  } catch (error) {
    ui.online = false;
    renderShellMeta();
    if ($('#auth').classList.contains('hidden') && !ui.data) toast(`加载失败：${error.message}`, true);
  } finally {
    if (refreshIcon) refreshIcon.classList.remove('spin');
  }
}

function readToken() {
  const m = location.hash.match(/token=([^&]+)/);
  if (m) {
    localStorage.setItem('agy-rotate-token', decodeURIComponent(m[1]));
    const dest = ui.view === 'swarm' && ui.swarm.id ? `#/swarm/${encodeURIComponent(ui.swarm.id)}` : `#/${ui.view}`;
    history.replaceState(null, '', `${location.pathname}${dest}`);
  }
  return localStorage.getItem('agy-rotate-token') || '';
}

function showAuth() {
  $('#auth').classList.remove('hidden');
  $('#shell').classList.add('hidden');
}

function openSidebar() { $('#sidebar').classList.add('open'); $('#sidebar-backdrop').classList.remove('hidden'); }
function closeSidebar() { $('#sidebar').classList.remove('open'); $('#sidebar-backdrop').classList.add('hidden'); }

// ---------------------------------------------------------------- 交互

async function saveConfig(patch, message) {
  await api('PUT', '/api/config', patch);
  toast(message || '设置已保存');
}

function closeAllMenus(except = null) {
  let closed = false;
  for (const d of document.querySelectorAll('details.more[open]')) {
    if (d === except) continue;
    d.removeAttribute('open');
    closed = true;
  }
  return closed;
}

// 弹出菜单（details.more）智能 fixed 定位：避免在 .table-wrap 或视口边缘被裁切
document.addEventListener('toggle', event => {
  const details = event.target;
  if (!(details instanceof HTMLDetailsElement) || !details.classList.contains('more')) return;
  const menu = details.querySelector('.menu');
  if (!menu) return;
  if (!details.open) {
    menu.classList.remove('menu-fixed');
    menu.style.left = '';
    menu.style.top = '';
    menu.style.visibility = '';
    return;
  }
  closeAllMenus(details);
  // 顶栏里的菜单（如「刷新额度」下拉）：顶栏会成为 fixed 元素的定位参照，按视口算会偏移；用 CSS 绝对定位向下展开
  if (details.closest('header')) return;
  const sum = details.querySelector('summary');
  if (!sum) return;
  const sr = sum.getBoundingClientRect();
  menu.style.visibility = 'hidden';
  menu.style.left = '0px';
  menu.style.top = '0px';
  menu.classList.add('menu-fixed');
  const mw = menu.offsetWidth || 176;
  const mh = menu.offsetHeight || 200;
  const left = Math.max(8, Math.min(window.innerWidth - mw - 8, sr.right - mw));
  const spaceBelow = window.innerHeight - sr.bottom - 12;
  const spaceAbove = sr.top - 12;
  const preferDown = spaceBelow >= mh || spaceBelow >= spaceAbove;
  const rawTop = preferDown ? sr.bottom + 4 : sr.top - mh - 4;
  const top = Math.max(8, Math.min(window.innerHeight - mh - 8, rawTop));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.style.visibility = '';
}, true);

window.addEventListener('resize', () => closeAllMenus());
document.addEventListener('scroll', event => {
  if (event.target instanceof Element && event.target.closest('details.more .menu')) return;
  closeAllMenus();
}, true);

document.addEventListener('click', async event => {
  if (!event.target.closest('details.more')) {
    closeAllMenus();
  }
  const cmdBtn = event.target.closest('[data-cmdk-idx]');
  if (cmdBtn) {
    const item = ui.cmdkItems[Number(cmdBtn.dataset.cmdkIdx)];
    $('#cmdk-dialog').close();
    item?.run();
    return;
  }
  const el = event.target.closest('[data-act]');
  if (!el || el.tagName === 'SELECT' || el.type === 'checkbox') return;
  // 若点的是表格行里的按钮/链接/下拉框/更多菜单，不触发行跳转
  const interactive = event.target.closest('button, a, select, input, label, details, summary');
  if (['goto-account', 'request-open', 'goto-swarm', 'swarm-member-open'].includes(el.dataset.act) && interactive && interactive !== el) return;
  const act = el.dataset.act;
  const email = el.dataset.email ? decodeURIComponent(el.dataset.email) : '';
  const id = el.dataset.id ? decodeURIComponent(el.dataset.id) : '';
  const enc = encodeURIComponent;
  el.closest('details.more')?.removeAttribute('open');

  switch (act) {
    case 'theme':
      applyTheme(el.dataset.k);
      break;
    case 'copy':
      event.stopPropagation();
      copyText(el.dataset.text || '');
      break;
    case 'dismiss-alert': {
      const k = el.dataset.key;
      if (k) {
        ui.dismissedAlerts.add(k);
        saveDismissedAlerts();
        renderAlerts();
      }
      break;
    }
    case 'update-check':
      busy(el, async () => {
        const r = await api('POST', '/api/update/check');
        if (r.updateAvailable) toast(`发现新版本：${r.mode === 'git' && r.latestCommit ? `${r.latestCommit} (v${r.latestVersion})` : `v${r.latestVersion}`}${r.blockReason ? `（${r.blockReason}）` : ''}`);
        else toast(`已是最新版本（v${r.currentVersion}）`);
      });
      break;
    case 'update-apply':
      busy(el, async () => {
        const r = await api('POST', '/api/update/apply');
        if (r.action === 'updated') {
          toast(`已更新到 v${r.toVersion}${r.toCommit ? ` (${r.toCommit})` : ''}，守护进程正在重启…`);
          setTimeout(() => load({ force: true }), 1800);
          setTimeout(() => load({ force: true }), 4000);
        } else if (r.action === 'blocked') {
          toast(r.reason || '当前状态不允许自动更新', true);
        } else {
          toast(`已是最新版本（v${r.currentVersion || ui.data?.version || ''}）`);
        }
      });
      break;
    case 'goto-account':
      location.hash = `#/account/${enc(email)}`;
      break;
    case 'use':
      event.stopPropagation();
      busy(el, async () => {
        const r = await api('POST', `/api/accounts/${enc(email)}/use`);
        const mig = r.migrated ? `，已同步改绑 ${r.migrated} 个既有会话（下一轮开始前自动生效）` : '';
        if (isSpread()) toast(r.changed ? `命令行默认账号已切到 ${email}（Paseo 会话仍按均衡池分配）${mig}` : `${email} 已是命令行默认账号${mig}`);
        else toast(r.changed ? `当前账号已切到 ${email}${mig}` : `${email} 已是当前账号${mig}`);
      });
      break;
    case 'rebalance': {
      event.stopPropagation();
      const from = decodeURIComponent(el.dataset.from || '');
      busy(el, async () => {
        const r = await api('POST', '/api/agents/rebalance', { from });
        toast(r.migrated ? `已把 ${r.migrated} 个会话分到 ${r.targets.map(t => t.split('@')[0]).join('、')}${r.migratedLive ? `（${r.migratedLive} 个在线会话下一轮开始前切换）` : ''}` : '没有可迁移的会话（手动固定的会话不动，或池里暂无可用账号）', !r.migrated);
      });
      break;
    }
    case 'migrate-agents': {
      event.stopPropagation();
      const to = el.dataset.to ? decodeURIComponent(el.dataset.to) : (ui.data?.active || '');
      const from = el.dataset.from ? decodeURIComponent(el.dataset.from) : '';
      busy(el, async () => {
        const r = await api('POST', '/api/agents/migrate', { to, from });
        toast(r.migrated
          ? `已将 ${r.migrated} 个会话改绑到 ${r.to}${r.migratedLive ? `（${r.migratedLive} 个在线会话将在下一轮开始前自动生效）` : ''}`
          : `所有会话均已绑定到 ${r.to}`);
      });
      break;
    }
    case 'refresh-quota':
      el.closest('details')?.removeAttribute('open');
      refreshQuota(el.dataset.scope === 'all' ? 'all' : 'healthy');
      break;
    case 'check':
      event.stopPropagation();
      if (!email || ui.checkingAccounts.has(email)) break;
      ui.checkingAccounts.add(email);
      if (ui.data) {
        renderAccounts();
        if (ui.view === 'account' && ui.acct.email === email) renderAccountDetail();
      }
      (async () => {
        try {
          const q = await api('POST', `/api/accounts/${enc(email)}/check`);
          const brief = formatQuotaBrief(q);
          toast(`已刷新 ${email}${brief ? `：${brief}` : ' 的额度'}`);
        } catch (error) {
          const hint = /invalid_grant/i.test(error.message) ? '（凭证已失效，请点「重新登录」修复）' : '';
          toast(`查询 ${email} 失败：${error.message}${hint}`, true);
        } finally {
          ui.checkingAccounts.delete(email);
          await load({ force: true });
          if (ui.view === 'account' && ui.acct.email === email) loadAccount();
        }
      })();
      break;
    case 'enable':
    case 'disable':
      event.stopPropagation();
      busy(null, () => api('POST', `/api/accounts/${enc(email)}/${act}`));
      break;
    case 'toggle-pool': {
      event.stopPropagation();
      const a = ui.data?.accounts.find(x => x.email === email);
      if (!a) break;
      const want = !a.inSpreadPool;
      busy(el, async () => {
        await api('PUT', `/api/accounts/${enc(email)}/settings`, { inSpreadPool: want });
        toast(want ? `已将 ${email} 加入负载均衡池` : `已将 ${email} 移出负载均衡池`);
      });
      break;
    }
    case 'toggle-warmup': {
      event.stopPropagation();
      el.closest('details')?.removeAttribute('open');
      const a = ui.data?.accounts.find(x => x.email === email);
      if (!a) break;
      const want = !a.effectiveWarmup;
      busy(el, async () => {
        await api('PUT', `/api/accounts/${enc(email)}/settings`, { autoWarmup: want });
        toast(want ? `已为 ${email} 开启重置自动预热` : `已为 ${email} 关闭重置自动预热`);
      });
      break;
    }
    case 'warmup-now': {
      event.stopPropagation();
      el.closest('details')?.removeAttribute('open');
      if (!email || ui.warmingAccounts.has(email)) break;
      ui.warmingAccounts.add(email);
      if (ui.data) {
        renderAccounts();
        if (ui.view === 'account' && ui.acct.email === email) renderAccountDetail();
      }
      toast(`正在向 ${email} 发起极轻预热请求…`);
      (async () => {
        try {
          const r = await api('POST', `/api/accounts/${enc(email)}/warmup`, { force: true });
          const rst = r.after?.fiveHour?.resetAt || r.after?.weekly?.resetAt;
          const rstTxt = rst ? ` · 窗口已启动（${clock(rst)} 重置）` : '';
          const tokTxt = r.totalTokens ? ` · 消耗 ${r.totalTokens} token` : '';
          toast(`预热成功 ${email}（${r.model}${tokTxt}${rstTxt}）`);
        } catch (error) {
          toast(`预热 ${email} 失败：${error.message}`, true);
        } finally {
          ui.warmingAccounts.delete(email);
          await load({ force: true });
          if (ui.view === 'account' && ui.acct.email === email) loadAccount();
        }
      })();
      break;
    }
    case 'warmup-all': {
      event.stopPropagation();
      if (ui.warmingAll) break;
      ui.warmingAll = true;
      if (ui.data) {
        renderMode();
        renderSchedule();
      }
      toast('正在扫描并预热所有满额未计时的健康账号…');
      (async () => {
        try {
          const r = await api('POST', '/api/warmup-all', {});
          const parts = [];
          if (r.warmed) parts.push(`已预热 ${r.warmed} 个`);
          if (r.alreadyActive) parts.push(`跳过 ${r.alreadyActive} 个已计时账号`);
          if (r.failed) parts.push(`${r.failed} 个失败`);
          toast(parts.length ? `批量预热完成：${parts.join('，')}` : '当前没有满额未计时的健康账号', r.failed > 0 && !r.warmed);
        } catch (error) {
          toast(`批量预热失败：${error.message}`, true);
        } finally {
          ui.warmingAll = false;
          await load({ force: true });
        }
      })();
      break;
    }
    case 'clear-cooldown':
      event.stopPropagation();
      busy(el, async () => {
        const r = await api('POST', `/api/accounts/${enc(email)}/cooldown/clear`, {});
        toast(r.cleared ? `已清除 ${email} 的冷却状态` : `${email} 当前无冷却`);
      });
      break;
    case 'acct-settings': {
      event.stopPropagation();
      const a = ui.data?.accounts.find(x => x.email === email);
      if (a) openAccountSettingsModal(a);
      break;
    }
    case 'delete': {
      event.stopPropagation();
      const ok = await openModal({
        title: `删除账号 ${email}`,
        html: `确定要将 <b>${esc(email)}</b> 从账号池移除吗？`,
        warn: '仅删除本工具保存的凭证文件；Google 侧的 OAuth 授权不会被吊销，如需彻底撤销请到该 Google 账号的安全设置里移除 Antigravity。',
        okText: '删除账号', okDanger: true,
      });
      if (ok) busy(null, async () => { await api('DELETE', `/api/accounts/${enc(email)}`); toast(`已删除 ${email}`); });
      break;
    }
    case 'note': {
      event.stopPropagation();
      const note = await openModal({
        title: `编辑备注 · ${email.split('@')[0]}`,
        html: `为 <code>${esc(email)}</code> 设置简短备注（留空可清除）：`,
        inputValue: el.dataset.note || '',
        inputPlaceholder: '例如：主力 Ultra / 备用号',
        okText: '保存备注',
      });
      if (note !== null) busy(null, async () => { await api('POST', `/api/accounts/${enc(email)}/note`, { note }); toast('备注已更新'); });
      break;
    }
    case 'relogin':
      event.stopPropagation();
      openLogin(email);
      break;
    case 'acct-filter':
      ui.accountFilter = el.dataset.k;
      renderAccounts();
      break;
    case 'acct-view':
      ui.accountView = el.dataset.k;
      localStorage.setItem('agy-rotate-acct-view', ui.accountView);
      renderAccounts();
      break;
    case 'mode': {
      const mode = el.dataset.mode;
      if (mode === ui.data.config.assignMode) break;
      if (mode === 'spread') {
        const ok = await openModal({
          title: '开启负载均衡模式？',
          html: '新会话将分给手上会话最少的账号，多个账号会同时工作。已在运行的会话不受影响。',
          warn: '多个账号同时从同一台机器、同一个出口 IP 发请求，更像共享账号池，被 Google 风控识别的风险更高，且不会减少总额度消耗。',
          okText: '开启负载均衡',
        });
        if (!ok) break;
      }
      busy(null, () => saveConfig({ assignMode: mode }, `账号使用方式已改为「${MODES[mode].title}」`));
      break;
    }
    case 'session-state':
      ui.sessionState = el.dataset.k;
      renderSessions();
      break;
    case 'filter-account':
      event.preventDefault();
      ui.sessionAccount = email || 'all';
      renderSessions();
      if (ui.view !== 'sessions') go('sessions');
      break;
    case 'goto-session': {
      ui.sessionAccount = 'all';
      ui.sessionState = 'all';
      ui.flash = id;
      go('sessions');
      renderSessions();
      document.querySelector(`tr[data-session="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => { ui.flash = null; }, 1600);
      break;
    }
    case 'resume-agent': {
      const ok = await openModal({
        title: '换号并发送继续？',
        html: '将为该会话切换到有额度的账号，重启其 <code>agy</code> 进程并发送「继续」提示词。',
        warn: '如果该会话当前有异步运行的后台子代理或定时任务，重启会中止它们。',
        okText: '换号继续',
      });
      if (ok) {
        busy(el, async () => {
          const r = await api('POST', `/api/agents/${enc(id)}/resume`);
          toast({ resumed: `已继续：${r.from} → ${r.to}`, waiting: '没有可用账号，已记为等额度', 'still-running': '会话仍在运行（或有后台子代理活动），未处理', closed: '会话已关闭', 'proxy-handles': '由中间层在下一次额度失败时处理' }[r.action] || `${r.action}${r.error ? `：${r.error}` : ''}`);
        });
      }
      break;
    }
    case 'upgrade-agent':
      busy(el, async () => {
        let r = await api('POST', `/api/agents/${enc(id)}/upgrade`, {});
        if (r.action === 'bg-active') {
          const ok = await openModal({
            title: '检测到后台子代理或任务仍在运行',
            html: `升级保护已拦截本次重启：<b>${esc(r.detail || 'agy 进程仍有后台活动')}</b>`,
            danger: '强制执行 paseo agent reload 会触发 agy 的 ForceStopCascadeTree，立即中止所有运行中的子代理、后台命令与定时任务。建议等待任务完成后再升级。',
            okText: '仍要强制重启升级', okDanger: true,
          });
          if (ok) r = await api('POST', `/api/agents/${enc(id)}/upgrade`, { force: true });
          else { toast('已取消升级，后台子任务不受影响'); return; }
        }
        toast({ reloaded: '已让 Paseo 重新拉起该会话并升级到最新中间层', upgrading: '刚刚已触发重新拉起，稍等启动完成', busy: '会话正在运行，暂不升级', closed: '会话已关闭', current: '已是最新中间层', manual: '不是 Paseo 会话：请在客户端里手动重启', archived: '会话已归档' }[r.action] || `${r.action}${r.error ? `：${r.error}` : ''}`, r.action === 'failed');
      });
      break;
    case 'forget-agent':
      busy(el, () => api('DELETE', `/api/agents/${enc(id)}`));
      break;
    case 'event-filter':
      ui.eventFilter = el.dataset.k;
      renderEvents();
      break;
    case 'requests-account':
    case 'requests-session':
    case 'requests-outcome':
    case 'requests-kind':
      event.preventDefault();
      closeDrawer();
      if (act === 'requests-account') ui.req.filters = { ...ui.req.filters, account: email, outcome: '', kind: '', model: '', key: '' };
      if (act === 'requests-session') ui.req.filters = { ...ui.req.filters, account: '', outcome: '', kind: '', model: '', key: id };
      if (act === 'requests-outcome') Object.assign(ui.req.filters, { outcome: el.dataset.k, kind: '' });
      if (act === 'requests-kind') Object.assign(ui.req.filters, { outcome: '', kind: el.dataset.k });
      ui.req.loaded = false;
      if (ui.view !== 'requests') go('requests');
      else loadRequests();
      break;
    case 'requests-reset':
      ui.req.filters = { range: '', account: '', outcome: '', kind: '', model: '', key: '' };
      loadRequests();
      break;
    case 'requests-range':
      ui.req.filters.range = el.dataset.k;
      loadRequests();
      break;
    case 'request-open':
      openRequestDrawer(id);
      break;
    case 'drawer-step': {
      if (ui.drawer.type === 'swarm-member') {
        const members = ui.swarm.data?.members || [];
        const idx = members.findIndex(m => m.name === ui.swarmTrace.member);
        const next = members[idx + Number(el.dataset.dir)];
        if (next) openSwarmMemberDrawer(ui.swarm.id, next.name);
        break;
      }
      const idx = ui.req.items.findIndex(x => `${x.turnId}:${x.attempt}` === ui.drawer.id);
      const next = ui.req.items[idx + Number(el.dataset.dir)];
      if (next) openRequestDrawer(`${next.turnId}:${next.attempt}`);
      break;
    }
    case 'goto-swarm':
      location.hash = `#/swarm/${enc(id)}`;
      break;
    case 'swarm-list-filter':
      ui.swarmFilter = el.dataset.k;
      renderSwarmsList();
      break;
    case 'swarm-auto-refresh':
      ui.swarm.autoRefresh = !ui.swarm.autoRefresh;
      renderSwarmDetail();
      if (ui.swarm.autoRefresh) loadSwarmDetail({ quiet: true });
      break;
    case 'swarm-refresh-now':
      loadSwarmDetail({ quiet: false });
      break;
    case 'swarm-member-open':
    case 'swarm-mention': {
      const mName = el.dataset.member;
      if (ui.swarm.id && mName) openSwarmMemberDrawer(ui.swarm.id, mName);
      break;
    }
    case 'swarm-board-sender':
      event.stopPropagation();
      ui.swarm.boardSender = ui.swarm.boardSender === el.dataset.k && el.dataset.k !== 'all' ? 'all' : el.dataset.k;
      ui.swarm.boardSig = '';
      if (ui.swarm.data) renderSwarmBoard(ui.swarm.data);
      break;
    case 'swarm-toggle-brief':
      ui.swarm.boardHideBrief = !ui.swarm.boardHideBrief;
      ui.swarm.boardSig = '';
      if (ui.swarm.data) renderSwarmBoard(ui.swarm.data);
      break;
    case 'swarm-board-order':
      ui.swarm.boardOrder = ui.swarm.boardOrder === 'desc' ? 'asc' : 'desc';
      ui.swarm.boardSig = '';
      if (ui.swarm.data) renderSwarmBoard(ui.swarm.data);
      break;
    case 'swarm-post-expand': {
      const seq = Number(el.dataset.seq);
      if (ui.swarm.expandedPosts.has(seq)) ui.swarm.expandedPosts.delete(seq);
      else ui.swarm.expandedPosts.add(seq);
      ui.swarm.boardSig = '';
      if (ui.swarm.data) renderSwarmBoard(ui.swarm.data);
      break;
    }
    case 'swarm-trace-refresh':
      if (ui.swarmTrace.swarmId && ui.swarmTrace.member) openSwarmMemberDrawer(ui.swarmTrace.swarmId, ui.swarmTrace.member, { quiet: false });
      break;
    case 'swarm-trace-filter':
      ui.swarmTrace.filter = el.dataset.k;
      renderSwarmMemberDrawer();
      break;
    case 'swarm-trace-order':
      ui.swarmTrace.order = ui.swarmTrace.order === 'desc' ? 'asc' : 'desc';
      renderSwarmMemberDrawer();
      break;
    case 'swarm-trace-more':
      ui.swarmTrace.limit = Math.min(300, ui.swarmTrace.limit + 120);
      openSwarmMemberDrawer(ui.swarmTrace.swarmId, ui.swarmTrace.member, { quiet: false });
      break;
    case 'requests-clear-key':
      ui.req.filters.key = '';
      loadRequests();
      break;
    case 'requests-more':
      loadRequests({ more: true });
      break;
    case 'acct-range':
      ui.acct.range = el.dataset.k;
      loadAccount();
      break;
    case 'acct-group':
      ui.acct.group = el.dataset.k;
      renderAccountDetail();
      break;
    case 'range':
      ui.stats.range = el.dataset.k;
      ui.stats.data = null;
      loadStats();
      break;
    default:
  }
});

document.addEventListener('change', async event => {
  const el = event.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'move') {
    const id = decodeURIComponent(el.dataset.id);
    const s = ui.data.agents.find(x => x.id === id);
    const to = el.value;
    const ok = await openModal({
      title: '改绑会话账号',
      html: `确定把 <b>${esc(sessionName(s))}</b> 从 <code>${esc(s.email)}</code> 改绑到 <code>${esc(to)}</code>？`,
      warn: '经 agy-rotate acp 的会话会在下一轮开始前自动换号（会话历史保留）；正在进行的轮次不受影响。',
      okText: '确认改绑',
    });
    if (!ok) { el.value = s.email; return; }
    el.blur();
    busy(null, async () => {
      const r = await api('POST', `/api/agents/${encodeURIComponent(id)}/move`, { email: to });
      toast({ 'next-turn': `已改绑到 ${to}，下一轮开始前生效`, reloaded: `已改绑到 ${to} 并重启会话`, rebound: `已改绑到 ${to}，下次启动时生效`, unchanged: '账号没有变化' }[r.action] || r.action);
    });
  }
  if (act === 'spread-max') {
    const n = Math.max(1, Math.round(Number(el.value) || 1));
    busy(null, () => saveConfig({ spreadMaxAccounts: n }, `负载均衡最多同时使用 ${n} 个账号`));
  }
  if (act === 'sticky-sessions') busy(null, () => saveConfig({ stickySessions: el.checked }, `负载均衡会话粘性已${el.checked ? '打开' : '关闭'}`));
  if (act === 'sticky-failover') busy(null, () => saveConfig({ stickyFailover: el.checked }, el.checked ? '粘性账号不可用时允许自动切号' : '已开启强粘性锁：禁止自动切号，仅允许手动改绑'));
  if (act === 'auto-rotate') busy(null, () => saveConfig({ autoRotate: el.checked }, `自动轮换已${el.checked ? '打开' : '关闭'}`));
  if (act === 'auto-resume') busy(null, () => saveConfig({ autoResume: el.checked }, `自动继续已${el.checked ? '打开' : '关闭'}`));
  if (act === 'auto-warmup') busy(null, () => saveConfig({ autoWarmup: el.checked }, `额度重置自动预热（全局）已${el.checked ? '打开' : '关闭'}`));
  if (act === 'show-exited') { ui.showExited = el.checked; renderSessions(); }
  if (act === 'requests-filter') {
    ui.req.filters[el.dataset.k] = el.value;
    if (el.dataset.k === 'kind' && el.value) ui.req.filters.outcome = '';
    el.blur();
    loadRequests();
  }
});

$('#account-sort').addEventListener('change', e => {
  ui.accountSort = e.target.value;
  localStorage.setItem('agy-rotate-acct-sort', ui.accountSort);
  renderAccounts();
});
$('#session-search').addEventListener('input', e => { ui.sessionSearch = e.target.value; renderSessions(); });
$('#event-search').addEventListener('input', e => { ui.eventSearch = e.target.value; renderEvents(); });
document.addEventListener('input', e => {
  if (e.target.id === 'swarm-list-search') { ui.swarmSearch = e.target.value; renderSwarmsList(); }
  if (e.target.id === 'swarm-board-search') { ui.swarm.boardSearch = e.target.value; ui.swarm.boardSig = ''; if (ui.swarm.data) renderSwarmBoard(ui.swarm.data); }
});
document.addEventListener('toggle', e => {
  if (e.target instanceof HTMLDetailsElement && e.target.classList.contains('killed-members')) {
    ui.swarm.killedOpen = e.target.open;
  }
}, true);
$('#btn-menu').addEventListener('click', openSidebar);
$('#btn-sidebar-close').addEventListener('click', closeSidebar);
$('#sidebar-backdrop').addEventListener('click', closeSidebar);
$('#btn-drawer-close').addEventListener('click', closeDrawer);
$('#drawer-backdrop').addEventListener('click', closeDrawer);
$('#btn-cmdk').addEventListener('click', openCmdk);
$('#cmdk-input').addEventListener('input', e => { ui.cmdkIndex = 0; renderCmdk(e.target.value); });
$('#cmdk-dialog').addEventListener('keydown', e => {
  if (!ui.cmdkItems.length) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); ui.cmdkIndex = (ui.cmdkIndex + 1) % ui.cmdkItems.length; renderCmdk($('#cmdk-input').value); }
  if (e.key === 'ArrowUp') { e.preventDefault(); ui.cmdkIndex = (ui.cmdkIndex - 1 + ui.cmdkItems.length) % ui.cmdkItems.length; renderCmdk($('#cmdk-input').value); }
  if (e.key === 'Enter') { e.preventDefault(); const it = ui.cmdkItems[ui.cmdkIndex]; $('#cmdk-dialog').close(); it?.run(); }
});
$('#btn-refresh-ui').addEventListener('click', async () => {
  await load({ force: true });
  loadViewData({ entering: true });
  toast('已刷新数据');
});
$('#btn-check').addEventListener('click', e => busy(e.currentTarget, async () => {
  const r = await api('POST', '/api/check');
  toast({ stay: '当前账号额度充足，不需要切换', switch: `已切换 ${r.from} → ${r.to}`, blocked: `需要切换但未执行：${r.reason}`, 'none-available': '当前账号不可用，也没有可切换的账号', 'check-failed': `查询失败：${r.error}`, error: `出错：${r.error}` }[r.action] || r.action, ['check-failed', 'error'].includes(r.action));
}));
// 默认只刷新健康账号（与后端 refreshSkipReason 同一口径）；scope=all 刷新全部
const refreshSkipped = a => a.disabled || a.meta?.suspended || a.meta?.invalid || a.meta?.verification || a.status?.reason === 'starter';
function refreshQuota(scope = 'healthy') {
  const btn = $('#btn-refresh-all');
  const icon = btn.querySelector('.ic');
  const lbl = btn.querySelector('.btn-label');
  const orig = '刷新额度';
  if (icon) icon.classList.add('spin');
  if (lbl) lbl.textContent = '刷新中…';
  const n = scope === 'all' ? (ui.data?.accounts?.length ?? 0) : (ui.data?.accounts || []).filter(a => !refreshSkipped(a)).length;
  toast(`正在逐个查询${scope === 'all' ? '全部' : '健康的'} ${n} 个账号的额度…`);
  busy(btn, async () => {
    try {
      const r = await api('POST', '/api/refresh-all', { scope });
      const failed = r.filter(x => x.ok === false);
      const done = r.filter(x => x.ok !== undefined).length;
      const skipped = r.filter(x => x.skipped).length;
      const skipText = skipped ? `，跳过 ${skipped} 个停用 / 封禁 / 异常账号` : '';
      toast(failed.length ? `${failed.length} 个账号查询失败：${failed.map(x => x.email).join('、')}${skipText}` : `已刷新 ${done} 个账号的额度${skipText}`, failed.length > 0);
    } finally {
      if (icon) icon.classList.remove('spin');
      if (lbl) lbl.textContent = orig;
    }
  });
}
$('#btn-refresh-all').addEventListener('click', () => refreshQuota('healthy'));

// 设置保存
const configForm = $('#config-form');
configForm.addEventListener('input', () => {
  ui.configDirty = true;
  updateThresholdPreview();
  $('#savebar').classList.remove('hidden');
});
$('#btn-discard').addEventListener('click', () => { ui.configDirty = false; $('#savebar').classList.add('hidden'); renderConfig(); });
function triggerSaveConfig(button = $('#btn-save')) {
  const f = configForm;
  const groups = Object.keys(GROUPS).filter(g => f[`group-${g}`].checked);
  if (!groups.length) { toast('至少勾选一个判定用的额度组', true); return; }
  const spreadAccounts = [...f.querySelectorAll('input[name="spread-account"]:checked')].map(el => el.value);
  const body = {
    autoRotate: f.autoRotate.checked,
    autoWarmup: f.autoWarmup ? f.autoWarmup.checked : false,
    autoResume: f.autoResume.checked,
    proxyAutoUpgrade: f.proxyAutoUpgrade.checked,
    autoUpdate: f.autoUpdate.checked,
    stickySessions: f.stickySessions ? f.stickySessions.checked : true,
    stickyFailover: f.stickyFailover ? f.stickyFailover.checked : true,
    cooldownEnabled: f.cooldownEnabled ? f.cooldownEnabled.checked : true,
    tosAutoDisable: f.tosAutoDisable ? f.tosAutoDisable.checked : true,
    scheduleStarter: f.scheduleStarter ? f.scheduleStarter.checked : false,
    spreadAccounts,
    spreadProxyUrl: f.spreadProxyUrl ? f.spreadProxyUrl.value.trim() : '',
    groups,
    assignMode: [...f.assignMode].find(r => r.checked)?.value || 'fill',
    resumePrompt: f.resumePrompt.value,
    retryPrompt: f.retryPrompt.value,
    ...Object.fromEntries(SETTING_NUMBERS.map(k => [k, Number(f[k].value)])),
  };
  busy(button, async () => {
    await saveConfig(body);
    ui.configDirty = false;
    $('#savebar').classList.add('hidden');
  });
}
$('#btn-save').addEventListener('click', e => triggerSaveConfig(e.currentTarget));

// ---------------------------------------------------------------- 账号代理与均衡配置弹窗

const acctSettingsDlg = $('#acct-settings-dialog');
let acctSettingsEmail = '';

function openAccountSettingsModal(a) {
  acctSettingsEmail = a.email;
  $('#acct-settings-title').textContent = `代理与均衡配置 · ${a.email.split('@')[0]}`;
  const srcLabel = { account: '账号独立代理', pool: '均衡池默认代理', env: '全局环境变量' }[a.effectiveProxySource] || a.effectiveProxySource;
  $('#acct-settings-effective').textContent = `当前生效出口：${a.effectiveProxyDisplay || '直连 / 系统默认'}（来源：${srcLabel}）`;
  $('#as-in-pool').checked = Boolean(a.inSpreadPool);
  const wmSel = $('#as-auto-warmup');
  if (wmSel) {
    const globalOn = Boolean(ui.data?.config?.autoWarmup);
    if (wmSel.options[0]) wmSel.options[0].textContent = `跟随全局（当前${globalOn ? '开启' : '关闭'}）`;
    wmSel.value = a.autoWarmup === true ? 'on' : a.autoWarmup === false ? 'off' : 'inherit';
  }
  $('#as-proxy').value = a.proxyDisplay || '';
  $('#as-max-sessions').value = String(a.maxSessions || 0);
  $('#as-weight').value = String(a.weight || 1);
  $('#as-note').value = a.note || '';
  acctSettingsDlg.showModal();
  $('#as-proxy').focus();
}

$('#acct-settings-close')?.addEventListener('click', () => acctSettingsDlg.close());
$('#acct-settings-cancel')?.addEventListener('click', () => acctSettingsDlg.close());
$('#acct-settings-save')?.addEventListener('click', e => {
  if (!acctSettingsEmail) return;
  const email = acctSettingsEmail;
  const wmVal = $('#as-auto-warmup')?.value;
  const payload = {
    inSpreadPool: $('#as-in-pool').checked,
    autoWarmup: wmVal === 'on' ? true : wmVal === 'off' ? false : null,
    proxyUrl: $('#as-proxy').value.trim(),
    maxSessions: Math.max(0, Math.round(Number($('#as-max-sessions').value) || 0)),
    weight: Number($('#as-weight').value) || 1,
    note: $('#as-note').value,
  };
  busy(e.currentTarget, async () => {
    await api('PUT', `/api/accounts/${encodeURIComponent(email)}/settings`, payload);
    acctSettingsDlg.close();
    toast(`已保存 ${email} 的代理与均衡配置`);
  });
});

// ---------------------------------------------------------------- 添加账号弹窗

const dialog = $('#login-dialog');

function openLogin(email = '') {
  ui.loginSession = null;
  $('#login-hint').value = email;
  $('#login-link').classList.add('hidden');
  $('#login-url-text').value = '';
  $('#btn-copy-url').textContent = '复制链接';
  $('#login-callback').value = '';
  $('#login-parse').textContent = '';
  $('#login-parse').className = 'small';
  $('#login-result').className = 'login-result hidden';
  $('#login-activate').checked = false;
  $('#btn-login-complete').disabled = true;
  dialog.showModal();
  $('#login-hint').focus();
}

function parseCallback(text) {
  const t = text.replace(/\s+/g, '');
  if (!t) return null;
  const query = t.includes('?') ? t.slice(t.indexOf('?') + 1) : t;
  const params = new URLSearchParams(query.split('#')[0]);
  if (params.get('error')) return { error: params.get('error') };
  if (params.get('code')) return { code: params.get('code'), state: params.get('state') || '' };
  return /^[\w/.-]{20,}$/.test(t) ? { code: t, state: '' } : null;
}

function checkCallback() {
  const el = $('#login-parse');
  const parsed = parseCallback($('#login-callback').value);
  const wantState = ui.loginSession ? new URL(ui.loginSession.authorizationUrl).searchParams.get('state') : '';
  let ok = false;
  if (!$('#login-callback').value.trim()) { el.textContent = ''; el.className = 'small'; }
  else if (!ui.loginSession) { el.textContent = '先在第 1 步生成登录链接'; el.className = 'small bad'; }
  else if (!parsed) { el.textContent = '没识别出授权码：请粘贴以 http://127.0.0.1:51121/oauth-callback 开头的完整地址'; el.className = 'small bad'; }
  else if (parsed.error) { el.textContent = `Google 返回错误：${parsed.error}${parsed.error === 'access_denied' ? '（授权页点了取消）' : ''}`; el.className = 'small bad'; }
  else if (parsed.state && parsed.state !== wantState) { el.textContent = '这个地址不是本次生成的链接登录后跳转的（state 不一致）。请重新生成链接后再登录。'; el.className = 'small bad'; }
  else { el.textContent = '✓ 已识别授权码，可以完成添加'; el.className = 'small ok'; ok = true; }
  $('#btn-login-complete').disabled = !ok;
  return ok;
}

$('#btn-add').addEventListener('click', () => openLogin());
$('#btn-login-start').addEventListener('click', e => busy(e.currentTarget, async () => {
  ui.loginSession = await api('POST', '/api/login/start', { loginHint: $('#login-hint').value.trim() });
  $('#login-url').href = ui.loginSession.authorizationUrl;
  $('#login-url-text').value = ui.loginSession.authorizationUrl;
  $('#btn-copy-url').textContent = '复制链接';
  $('#login-expire').textContent = `${clock(ui.loginSession.expiresAt).slice(-5)} 前有效，只能用一次`;
  $('#login-link').classList.remove('hidden');
  checkCallback();
}));
$('#btn-copy-url').addEventListener('click', async e => {
  const url = ui.loginSession?.authorizationUrl;
  if (!url) return;
  const btn = e.currentTarget;
  const ok = await copyText(url, '登录链接已复制');
  if (ok) {
    btn.textContent = '✓ 已复制';
    clearTimeout(btn._t);
    btn._t = setTimeout(() => { btn.textContent = '复制链接'; }, 2000);
  } else {
    const inp = $('#login-url-text');
    inp.focus();
    inp.select();
  }
});
$('#login-url-text').addEventListener('click', e => e.currentTarget.select());
$('#login-callback').addEventListener('input', checkCallback);
$('#login-callback').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (checkCallback()) $('#btn-login-complete').click(); } });
$('#btn-login-complete').addEventListener('click', e => busy(e.currentTarget, async () => {
  const box = $('#login-result');
  try {
    const r = await api('POST', '/api/login/complete', { id: ui.loginSession.id, callback: $('#login-callback').value.replace(/\s+/g, ''), activate: $('#login-activate').checked });
    const groups = r.quota?.groups || {};
    const quotaText = Object.entries(GROUPS).filter(([g]) => groups[g]).map(([g, n]) => `${n} ${Object.entries(WINDOWS).filter(([w]) => groups[g][w]).map(([w, l]) => `${l} ${pct(groups[g][w].remaining)}`).join(' / ')}`).join('；');
    box.className = `login-result${r.quotaError ? ' bad' : ''}`;
    box.innerHTML = `<b>${r.kind === 'relogin' ? '已更新凭证' : '已加入账号池'}：${esc(r.email)}</b>${r.active === r.email ? '（当前账号）' : ''}<br>${r.quotaError ? `额度查询失败：${esc(r.quotaError)}${/verify/i.test(r.quotaError) ? '。这个号需要先完成 Google 账号验证，账号卡片上会给出验证链接。' : ''}` : esc(quotaText || '额度稍后显示')}`;
    ui.loginSession = null;
    $('#btn-login-complete').disabled = true;
    toast(`${r.kind === 'relogin' ? '已更新' : '已添加'} ${r.email}`);
  } catch (error) {
    box.className = 'login-result bad';
    box.textContent = error.message;
    throw error;
  }
}));

$('#auth-form').addEventListener('submit', event => {
  event.preventDefault();
  localStorage.setItem('agy-rotate-token', $('#auth-token').value.trim());
  ui.token = readToken();
  load({ force: true });
});

// ---------------------------------------------------------------- 全局键盘快捷键

let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(drawCharts, 150); });

document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if ($('#cmdk-dialog').open) $('#cmdk-dialog').close();
    else openCmdk();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && ui.view === 'settings' && ui.configDirty) {
    e.preventDefault();
    triggerSaveConfig();
    return;
  }
  if (e.key === 'Escape' && closeAllMenus()) return;
  if (e.key === 'Escape' && ui.drawer.type) { closeDrawer(); return; }
  if (ui.drawer.type === 'request' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    const idx = ui.req.items.findIndex(x => `${x.turnId}:${x.attempt}` === ui.drawer.id);
    const next = ui.req.items[idx + (e.key === 'ArrowDown' ? 1 : -1)];
    if (next) openRequestDrawer(`${next.turnId}:${next.attempt}`);
    return;
  }
  if (ui.drawer.type === 'swarm-member' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    const members = ui.swarm.data?.members || [];
    const idx = members.findIndex(m => m.name === ui.swarmTrace.member);
    const next = members[idx + (e.key === 'ArrowDown' ? 1 : -1)];
    if (next) openSwarmMemberDrawer(ui.swarm.id, next.name);
    return;
  }
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('tr[data-act="request-open"], article[data-act="goto-swarm"], .member-card[data-act="swarm-member-open"]')) {
    e.preventDefault();
    e.target.click();
  }
});

applyTheme(localStorage.getItem('agy-rotate-theme') || 'auto');
ui.view = viewFromHash();
ui.token = readToken();
showView();
if (!ui.token) showAuth();
else load({ force: true });
window.addEventListener('hashchange', () => { if (!/token=/.test(location.hash)) { ui.view = viewFromHash(); showView(); loadViewData({ entering: true }); } });
setInterval(() => { if (ui.token && document.visibilityState === 'visible' && !dialog.open && !$('#modal-dialog').open && !$('#cmdk-dialog').open && !$('#acct-settings-dialog')?.open) load(); }, 10_000);
setInterval(() => {
  if (ui.token && ui.view === 'swarm' && ui.swarm.id && ui.swarm.autoRefresh && document.visibilityState === 'visible' && !dialog.open && !$('#modal-dialog').open && !$('#cmdk-dialog').open) {
    loadSwarmDetail({ quiet: true });
  }
}, 3_000);
setInterval(renderShellMeta, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    load();
    if (ui.view === 'swarm' && ui.swarm.id && ui.swarm.autoRefresh) loadSwarmDetail({ quiet: true });
  }
});
