// agy-rotate 看板前端：无构建步骤、无外部依赖。所有数据都用 textContent 渲染。
'use strict';

const POLL_MS = 10000;
const LOGIN_POLL_MS = 2000;

const GROUPS = [
  { id: 'gemini', name: 'Gemini 组', short: 'Gemini' },
  { id: '3p', name: 'Claude/GPT 组', short: 'Claude/GPT' },
];
const STATUS = {
  active: { text: '可用', tone: 'ok' },
  validation_required: { text: '需验证', tone: 'warn' },
  tos_suspended: { text: '已停用', tone: 'bad' },
  reauth_required: { text: '需重新授权', tone: 'bad' },
  error: { text: '检查失败', tone: 'bad' },
};
const statusOf = (s) => STATUS[s] || { text: s || '未知', tone: 'neutral' };
const EVENT_KINDS = { switch: '换号', cooldown: '冷却', status: '状态变化', account: '账号', error: '错误' };
const WINDOWS = { '5h': '5 小时', weekly: '周' };
const LEVEL_TEXT = { ok: '充足', low: '偏低', empty: '耗尽' };

let state = null;
let clockSkew = 0; // 服务器时间减本机时间，用于计算相对时间
let loading = false;
let reloadAgain = false; // 加载进行中又有人要求刷新时，结束后再加载一次
let loginTimer = 0;
const busy = new Set(); // 进行中的操作，key 为 "<email>|<动作>"，重绘时保持按钮禁用

const $ = (id) => document.getElementById(id);

// el 创建元素：props 里 text 写 textContent，class 写 className，on* 绑定事件，其余写 attribute。
// children 里的字符串作为文本节点追加，不会被当成 HTML 解析。
function el(tag, props, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'text') e.textContent = v;
    else if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c !== undefined && c !== null && c !== false && c !== '') e.append(c);
  }
  return e;
}

// api 是唯一发请求的地方，统一带上 X-Agy-Rotate 头（改状态的接口要求它，查询接口忽略它）。
async function api(method, path, body) {
  const csrf = document.cookie.split(';').map((x) => x.trim()).find((x) => x.startsWith('agy_rotate_csrf='))?.slice('agy_rotate_csrf='.length) || '';
  const csrfHeader = csrf ? { 'X-Agy-CSRF': decodeURIComponent(csrf) } : {};
  const res = await fetch(path, {
    method,
    headers: { 'X-Agy-Rotate': '1', 'Content-Type': 'application/json', ...csrfHeader },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // 非 JSON 响应，下面按状态码报错
  }
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

// ---------- 时间与格式 ----------

const serverNow = () => Date.now() + clockSkew;
const parseTime = (s) => (s ? Date.parse(s) : NaN);
const pad = (n) => String(n).padStart(2, '0');

// span 把毫秒数写成“x 天 y 小时”“x 小时 y 分”“y 分”。
function span(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return '不到 1 分钟';
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (d > 0) return h > 0 ? `${d} 天 ${h} 小时` : `${d} 天`;
  if (h > 0) return `${h} 小时 ${m % 60} 分`;
  return `${m} 分`;
}

function ago(t, now) {
  if (Number.isNaN(t)) return '—';
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

// clock 显示时刻：今天只显示时分，其他日子带上月日。
function clock(t, now) {
  const d = new Date(t);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === new Date(now).toDateString() ? hm : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

const fullTime = (t) => (Number.isNaN(t) ? '' : new Date(t).toLocaleString('zh-CN', { hour12: false }));

function pct(r) {
  const p = Math.floor(r * 100);
  return r > 0 && p === 0 ? '<1%' : `${p}%`;
}

// level 按剩余比例分档：耗尽、偏低（低于 30% 或低于换号阈值）、充足。
function level(r) {
  if (r <= 0) return 'empty';
  if (r < Math.max(0.3, state.threshold || 0)) return 'low';
  return 'ok';
}

// safeURL 只放行 http(s) 链接，防止 javascript: 之类的地址进 href。
function safeURL(u) {
  try {
    const p = new URL(u, location.href);
    return p.protocol === 'https:' || p.protocol === 'http:' ? p.href : '';
  } catch {
    return '';
  }
}

const groupName = (g) => (GROUPS.find((x) => x.id === g) || { name: g }).name;
const accountLabel = (a) => (a.note ? `${a.note}（${a.email}）` : a.email);
const isUsable = (a) => a.enabled && a.status === 'active';

// ---------- 数据加载 ----------

async function loadState() {
  if (loading) {
    reloadAgain = true;
    return;
  }
  loading = true;
  try {
    const s = await api('GET', '/api/state');
    clockSkew = parseTime(s.now) - Date.now() || 0;
    s.accounts = s.accounts || [];
    s.events = s.events || [];
    s.current = s.current || {};
    state = s;
    setConn(true);
    render();
  } catch (err) {
    setConn(false, err.message);
  } finally {
    loading = false;
    if (reloadAgain) {
      reloadAgain = false;
      loadState();
    }
  }
}

function setConn(ok, msg) {
  $('conn').className = ok ? 'conn ok' : 'conn bad';
  $('conn-text').textContent = ok ? '服务正常' : `连接失败：${msg}`;
  if (ok) $('updated').textContent = `更新于 ${clock(Date.now(), Date.now())}`;
}

// ---------- 渲染 ----------

function render() {
  const now = serverNow();
  renderSummary(now);
  renderAccounts(now);
  renderEvents(now);
}

function renderSummary(now) {
  const accounts = state.accounts;
  for (const g of GROUPS) {
    const email = state.current[g.id] || '';
    const acc = accounts.find((a) => a.email === email);
    $(`cur-${g.id}`).textContent = acc ? acc.note || acc.email : email || '未选定';
    const sub = $(`cur-${g.id}-sub`);
    sub.replaceChildren();
    if (acc) {
      if (acc.note) sub.append(acc.email, ' · ');
      const r = groupRemaining(acc, g.id, now);
      sub.append(r === null ? '额度未知' : `剩余 ${pct(r)}`);
    }
  }
  const usable = accounts.filter(isUsable).length;
  const needValidation = accounts.filter((a) => a.status === 'validation_required').length;
  $('usable').textContent = `${usable} / ${accounts.length}`;
  $('usable-sub').textContent = needValidation ? `需验证 ${needValidation} 个` : '';

  const input = $('threshold');
  if (document.activeElement !== input) input.value = String(Math.round(state.threshold * 100));

  const alert = $('alert');
  if (accounts.length > 0 && usable === 0) {
    alert.textContent = '没有可用账号：代理会对所有请求返回 503。请验证或重新授权账号。';
    alert.hidden = false;
  } else {
    alert.hidden = true;
  }
}

// groupRemaining 返回分组各窗口剩余的最小值（过了重置时间的窗口按 100% 算）；没有数据时返回 null。
function groupRemaining(a, gid, now) {
  const gq = a.quota && (a.quota.groups || []).find((x) => x.group === gid);
  if (!gq) return null;
  let r = 1;
  for (const b of gq.buckets || []) r = Math.min(r, windowRemaining(b, now));
  return Math.max(0, r);
}

function windowRemaining(b, now) {
  const reset = parseTime(b.resetTime);
  return !Number.isNaN(reset) && reset <= now ? 1 : b.remaining || 0;
}

// 账号分两段：可用且启用的照常显示；其余放进默认折叠的“不可用账号”区域，展开状态记在 localStorage。
function renderAccounts(now) {
  const accounts = state.accounts;
  const usable = accounts.filter(isUsable);
  const unusable = accounts.filter((a) => !isUsable(a));
  $('acc-count').textContent = accounts.length ? `可用 ${usable.length} 个，共 ${accounts.length} 个` : '';
  $('empty').hidden = accounts.length > 0;
  $('accounts').replaceChildren(...usable.map((a) => accountRow(a, now)));
  $('unusable').replaceChildren(...unusable.map((a) => accountRow(a, now)));
  $('unusable-head').hidden = unusable.length === 0;
  $('unusable-title').textContent = `不可用账号（${unusable.length}）`;
  const counts = new Map();
  for (const a of unusable) {
    const label = a.enabled ? statusOf(a.status).text : '已禁用';
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  $('unusable-summary').textContent = [...counts].map(([label, n]) => `${label} ${n}`).join(' · ');
  applyUnusableOpen();
}

const UNUSABLE_OPEN_KEY = 'agy-rotate.unusable-open';

function unusableOpen() {
  try {
    return localStorage.getItem(UNUSABLE_OPEN_KEY) === '1';
  } catch {
    return false; // 存储不可用时按默认折叠
  }
}

function applyUnusableOpen() {
  const open = unusableOpen();
  $('unusable').hidden = !open || $('unusable-head').hidden;
  $('unusable-toggle').setAttribute('aria-expanded', String(open));
}

function toggleUnusable() {
  try {
    localStorage.setItem(UNUSABLE_OPEN_KEY, unusableOpen() ? '0' : '1');
  } catch {
    // 存储不可用时本次不改变
  }
  applyUnusableOpen();
}

function accountRow(a, now) {
  const cls = [!a.enabled && 'disabled', (a.currentFor || []).length > 0 && 'current'].filter(Boolean).join(' ');
  return el('tr', { class: cls || null },
    cell('账号', accountCell(a)),
    cell('状态', statusCell(a)),
    GROUPS.map((g) => cell(g.name, quotaCell(a, g.id, now), 'quota-cell')),
    cell('24 小时请求', requestsCell(a), 'num'),
    cell('上次检查', el('span', { title: fullTime(parseTime(a.checkedAt)) }, ago(parseTime(a.checkedAt), now)), 'num'),
    cell('操作', actionsCell(a), 'actions-cell'),
  );
}

const cell = (label, content, cls) => el('td', { 'data-label': label, class: cls || null }, content);

function accountCell(a) {
  const tier = a.paidTier || a.tierName;
  return el('div', { class: 'acct' },
    el('div', { class: 'acct-name', title: a.email }, a.note || a.email),
    a.note ? el('div', { class: 'muted small mono' }, a.email) : null,
    el('div', { class: 'tags' },
      (a.currentFor || []).map((g) => el('span', { class: 'tag current-tag' }, `${GROUPS.find((x) => x.id === g)?.short || g} 当前`)),
      tier ? el('span', { class: 'tag' }, tier) : null,
    ),
  );
}

function statusCell(a) {
  const st = statusOf(a.status);
  const link = a.status === 'validation_required' ? safeURL(a.validationUrl) : '';
  return el('div', { class: 'status' },
    el('div', { class: 'badges' },
      el('span', { class: `badge ${st.tone}` }, st.text),
      a.enabled ? null : el('span', { class: 'badge neutral' }, '已禁用'),
    ),
    link ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer', class: 'verify-link' }, '去验证 ↗') : null,
    a.statusDetail ? el('div', { class: 'detail muted small', title: a.statusDetail }, a.statusDetail) : null,
  );
}

function quotaCell(a, gid, now) {
  const cooldowns = (a.cooldowns || []).filter((c) => c.group === gid && parseTime(c.until) > now);
  const cool = cooldowns.map((c) => {
    const until = parseTime(c.until);
    return el('div', { class: 'cooldown', title: c.reason || '' },
      `冷却中 · 至 ${clock(until, now)}（还剩 ${span(until - now)}）`);
  });
  if (!a.quota) return el('div', null, el('span', { class: 'muted small' }, '暂无额度数据'), cool);
  const gq = (a.quota.groups || []).find((x) => x.group === gid);
  if (!gq) return el('div', null, el('span', { class: 'muted small' }, '无此分组'), cool);
  const buckets = [...(gq.buckets || [])].sort((x, y) => windowOrder(x.window) - windowOrder(y.window));
  return el('div', { class: 'quota' }, buckets.map((b) => quotaBar(b, now)), cool);
}

const windowOrder = (w) => (w === '5h' ? 0 : w === 'weekly' ? 1 : 2);

function quotaBar(b, now) {
  const r = Math.min(1, Math.max(0, windowRemaining(b, now)));
  const lv = level(r);
  const reset = parseTime(b.resetTime);
  let resetText = '';
  if (!Number.isNaN(reset)) resetText = reset <= now ? '已重置，待刷新' : `${span(reset - now)}后重置`;
  const name = WINDOWS[b.window] || b.window || b.bucketId;
  const fill = el('div', { class: 'fill' });
  fill.style.width = `${(r * 100).toFixed(1)}%`;
  return el('div', {
    class: `q lv-${lv}`,
    title: `${name}窗口剩余 ${(r * 100).toFixed(1)}%（${LEVEL_TEXT[lv]}）${Number.isNaN(reset) ? '' : `，${fullTime(reset)} 重置`}`,
  },
    el('span', { class: 'q-win' }, name),
    el('div', { class: 'bar', role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(r * 100), 'aria-label': `${name}窗口剩余` }, fill),
    el('span', { class: 'q-pct' }, pct(r)),
    el('span', { class: 'q-level' }, lv === 'ok' ? '' : LEVEL_TEXT[lv]),
    el('span', { class: 'q-reset muted' }, resetText),
  );
}

function requestsCell(a) {
  const rc = a.requests24h || { total: 0, errors: 0 };
  return el('span', null, String(rc.total), rc.errors > 0 ? el('span', { class: 'bad-text' }, ` · 错误 ${rc.errors}`) : null);
}

function actionsCell(a) {
  const isCurrentAll = GROUPS.every((g) => (a.currentFor || []).includes(g.id));
  const path = `/api/accounts/${encodeURIComponent(a.email)}`;
  return el('div', { class: 'row-actions' },
    actionButton(a, '设为当前', 'POST', `${path}/current`, undefined, { disabled: !isUsable(a) || isCurrentAll }),
    actionButton(a, '刷新额度', 'POST', `${path}/refresh`),
    actionButton(a, '重新检查', 'POST', `${path}/recheck`),
    actionButton(a, a.enabled ? '禁用' : '启用', 'POST', `${path}/enabled`, { enabled: !a.enabled }),
    actionButton(a, '删除', 'DELETE', path, undefined, {
      danger: true,
      confirm: `确定删除账号 ${a.email}？\n删除后令牌一并清除，需要重新授权才能加回来。`,
    }),
  );
}

function actionButton(a, label, method, path, body, opts = {}) {
  const key = `${a.email}|${label}`;
  return el('button', {
    type: 'button',
    class: opts.danger ? 'small danger' : 'small',
    disabled: opts.disabled || busy.has(key),
    onclick: async (ev) => {
      if (opts.confirm && !window.confirm(opts.confirm)) return;
      ev.currentTarget.disabled = true;
      busy.add(key);
      try {
        await api(method, path, body);
        toast(`${label}：${a.email} 完成`);
      } catch (err) {
        toast(`${label}失败：${err.message}`, true);
      } finally {
        busy.delete(key);
        await loadState();
      }
    },
  }, label);
}

function renderEvents(now) {
  const list = $('events');
  if (state.events.length === 0) {
    list.replaceChildren(el('li', { class: 'muted' }, '暂无事件'));
    return;
  }
  list.replaceChildren(...state.events.map((e) => {
    const t = parseTime(e.time);
    const kind = EVENT_KINDS[e.kind] ? e.kind : 'other';
    const meta = [e.group ? groupName(e.group) : '', e.email || ''].filter(Boolean).join(' · ');
    return el('li', { class: 'event' },
      el('time', { datetime: e.time, title: fullTime(t) }, ago(t, now)),
      el('span', { class: `kind k-${kind}` }, EVENT_KINDS[e.kind] || e.kind),
      el('span', { class: 'ev-detail' }, e.detail),
      meta ? el('span', { class: 'muted small ev-meta' }, meta) : null,
    );
  }));
}

let toastTimer = 0;
function toast(msg, isError) {
  const t = $('toast');
  t.textContent = msg;
  t.className = isError ? 'toast bad' : 'toast';
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 8000 : 4000);
}

// ---------- 顶部操作 ----------

async function refreshAll(ev) {
  const btn = ev.currentTarget;
  btn.disabled = true;
  try {
    await api('POST', '/api/refresh-all');
    toast('已开始在后台刷新全部账号的额度');
  } catch (err) {
    toast(`全部刷新失败：${err.message}`, true);
  } finally {
    btn.disabled = false;
    loadState();
  }
}

async function saveThreshold(ev) {
  ev.preventDefault();
  const input = $('threshold');
  const v = Number(input.value);
  if (!Number.isFinite(v) || v < 0 || v > 90) {
    toast('换号阈值必须在 0 到 90 之间', true);
    return;
  }
  try {
    await api('POST', '/api/settings', { threshold: v / 100 });
    toast(`换号阈值已设为 ${v}%`);
    input.blur();
  } catch (err) {
    toast(`保存阈值失败：${err.message}`, true);
  }
  loadState();
}

// ---------- 添加账号 ----------

function showAddResult(tone, ...parts) {
  const box = $('add-result');
  box.className = `add-result ${tone}`;
  box.replaceChildren(...parts);
  box.hidden = false;
}

function stopLoginPoll() {
  clearInterval(loginTimer);
  loginTimer = 0;
}

async function startLogin(ev) {
  ev.preventDefault();
  stopLoginPoll();
  const submit = $('add-submit');
  submit.disabled = true;
  try {
    const r = await api('POST', '/api/login', { hint: $('add-hint').value.trim(), note: $('add-note').value.trim() });
    const url = safeURL(r.url);
    if (!url) throw new Error('服务返回的授权链接无效');
    window.open(url, '_blank', 'noopener');
    showAddResult('wait',
      el('div', null, '已在新标签页打开 Google 授权页面，完成授权后这里会显示结果。'),
      el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, '没有自动打开？点这里打开授权页面 ↗'));
    loginTimer = setInterval(() => pollLogin(r.state), LOGIN_POLL_MS);
  } catch (err) {
    showAddResult('bad', `生成授权链接失败：${err.message}`);
  } finally {
    submit.disabled = false;
  }
}

async function pollLogin(st) {
  let r;
  try {
    r = await api('GET', `/api/login/${encodeURIComponent(st)}`);
  } catch (err) {
    stopLoginPoll();
    showAddResult('bad', `查询授权结果失败：${err.message}`);
    return;
  }
  if (!r.done || !loginTimer) return;
  stopLoginPoll();
  if (r.error) {
    showAddResult('bad', `添加失败：${r.error}`);
    return;
  }
  const acc = r.account || {};
  showAddResult('ok', `已添加 ${accountLabel(acc)}，状态：${statusOf(acc.status).text}`);
  loadState();
}

function openAddDialog() {
  stopLoginPoll();
  $('add-form').reset();
  $('add-result').hidden = true;
  $('add-dialog').showModal();
}

// ---------- 启动 ----------

document.addEventListener('DOMContentLoaded', () => {
  $('btn-refresh-all').addEventListener('click', refreshAll);
  $('btn-add').addEventListener('click', openAddDialog);
  $('unusable-toggle').addEventListener('click', toggleUnusable);
  $('threshold-form').addEventListener('submit', saveThreshold);
  $('add-form').addEventListener('submit', startLogin);
  $('add-close').addEventListener('click', () => $('add-dialog').close());
  $('add-dialog').addEventListener('close', stopLoginPoll);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) loadState();
  });
  setInterval(() => {
    if (!document.hidden) loadState();
  }, POLL_MS);
  loadState();
});
