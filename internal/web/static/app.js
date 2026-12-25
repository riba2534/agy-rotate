'use strict';

const POLL_MS = 10000;
const LOGIN_POLL_MS = 2000;
const GROUPS = [{id:'gemini',name:'Gemini 组',short:'Gemini'},{id:'3p',name:'Claude/GPT 组',short:'Claude/GPT'}];
const STATUS = {active:{text:'可用',tone:'ok'},validation_required:{text:'需验证',tone:'warn'},tos_suspended:{text:'已停用',tone:'bad'},reauth_required:{text:'需重新授权',tone:'bad'},error:{text:'检查失败',tone:'bad'}};
const EVENTS = {switch:'换号',cooldown:'冷却',status:'状态变化',account:'账号',error:'错误'};
const WINDOWS = {'5h':'5 小时',weekly:'周'};
const $ = (id) => document.getElementById(id);
let state = null;
let machines = [];
let sessions = [];
let clockSkew = 0;
let loading = false;
let loadingMachines = false;
let activeView = 'overview';
let authReady = false;
let machinesSeq = 0;
let loginTimer = 0;
const busy = new Set();

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'text') node.textContent = value;
    else if (key === 'class') node.className = value;
    else if (key === 'style') for (const [name, v] of Object.entries(value)) node.style.setProperty(name, v); // CSP 会拦截 style 属性字符串
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) if (child !== undefined && child !== null && child !== false && child !== '') node.append(child);
  return node;
}
function statusOf(s) { return STATUS[s] || {text:s || '未知',tone:'neutral'}; }
function isUsable(a) { return a.enabled && a.status === 'active'; }
function groupName(g) { return (GROUPS.find((x) => x.id === g) || {name:g}).name; }
function accountLabel(a) { return a.note ? `${a.note}（${a.email}）` : a.email; }
function parseTime(value) { return value ? Date.parse(value) : NaN; }
function now() { return Date.now() + clockSkew; }
function pad(n) { return String(n).padStart(2, '0'); }
function ago(time) { const t = parseTime(time); if (Number.isNaN(t)) return '—'; const seconds = Math.max(0, Math.floor((now() - t) / 1000)); if (seconds < 60) return '刚刚'; if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`; if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`; return `${Math.floor(seconds / 86400)} 天前`; }
function clock(time) { const t = parseTime(time); if (Number.isNaN(t)) return '—'; const d = new Date(t); const today = new Date(now()); const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`; return d.toDateString() === today.toDateString() ? hm : `${d.getMonth()+1}月${d.getDate()}日 ${hm}`; }
function span(ms) { const minutes = Math.floor(ms / 60000); if (minutes < 1) return '不到 1 分钟'; const days = Math.floor(minutes / 1440); const hours = Math.floor((minutes % 1440) / 60); if (days) return hours ? `${days} 天 ${hours} 小时` : `${days} 天`; if (hours) return `${hours} 小时 ${minutes % 60} 分`; return `${minutes} 分`; }
function pct(value) { const p = Math.floor(value * 100); return value > 0 && p === 0 ? '<1%' : `${p}%`; }
function safeURL(value) { try { const url = new URL(value, location.href); return ['http:','https:'].includes(url.protocol) ? url.href : ''; } catch { return ''; } }
function csrfToken() { return decodeURIComponent(document.cookie.split(';').map((x) => x.trim()).find((x) => x.startsWith('agy_rotate_csrf='))?.slice(16) || ''); }

async function api(method, path, body) {
  const headers = {'X-Agy-Rotate':'1'};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && method !== 'HEAD') headers['X-Agy-CSRF'] = csrfToken();
  const response = await fetch(path, {method, headers: {'X-Agy-Rotate': '1', ...headers}, body: body === undefined ? undefined : JSON.stringify(body), cache:'no-store'});
  let data = null; try { data = await response.json(); } catch (_) {}
  if (response.status === 401 && !path.startsWith('/api/auth/')) { location.href = '/login'; throw new Error('登录已过期'); }
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  return data;
}

function setConnection(ok, message = '') {
  const label = ok ? '服务正常' : `连接失败${message ? `：${message}` : ''}`;
  $('conn').className = `connection ${ok ? 'ok' : 'bad'}`;
  $('conn-text').textContent = label;
  $('side-status').textContent = ok ? '网关在线' : '网关异常';
  $('side-status-dot').className = `status-dot ${ok ? 'ok' : 'bad'}`;
  if (ok) $('updated').textContent = `更新于 ${clock(new Date().toISOString())}`;
}

function authEnabled() { return document.body?.dataset.authEnabled !== 'false'; }

async function ensureAuth() {
  if (!authEnabled()) return true;
  try { await api('GET','/api/auth/me'); return true; } catch (err) { if (String(err.message).includes('HTTP 401') || String(err.message).includes('登录')) { location.href='/login'; return false; } setConnection(false, err.message); return false; }
}
async function loadState() {
  if (loading) return;
  loading = true;
  try {
    const result = await api('GET','/api/state');
    result.accounts = result.accounts || []; result.events = result.events || []; result.current = result.current || {};
    state = result; clockSkew = parseTime(result.now) - Date.now() || 0; setConnection(true); renderAll();
  } catch (err) { setConnection(false, err.message); showNotice(`暂时无法读取网关状态：${err.message}`); } finally { loading = false; }
}
async function loadMachines(force = true) {
  if (!authEnabled()) { machines = []; sessions = []; renderMachines(); renderMetrics(); return; }
  if (!force && loadingMachines) return;
  loadingMachines = true;
  const seq = ++machinesSeq;
  let machineErr = null;
  try {
    const [nextMachines, nextSessions] = await Promise.all([
      api('GET','/api/admin/machines').then((data) => data || [], (err) => { machineErr = err; return null; }),
      api('GET','/api/admin/sessions').then((data) => data || [], () => null),
    ]);
    if (seq !== machinesSeq) return;
    if (machineErr && !String(machineErr.message).includes('HTTP 404')) showNotice(`机器列表读取失败：${machineErr.message}`);
    // 读取失败时保留上次的数据，避免一次轮询出错就把计数清成 0。
    if (nextMachines) machines = nextMachines;
    if (nextSessions) sessions = nextSessions;
    renderMachines(); renderMetrics();
  } finally {
    if (seq === machinesSeq) loadingMachines = false;
  }
}

function renderAll() { renderMetrics(); renderCurrent(); renderAccounts(); renderEvents(); renderSettings(); }
function renderMetrics() {
  if (!state) return;
  const usable = state.accounts.filter(isUsable).length;
  const attention = state.accounts.filter((a) => !isUsable(a)).length;
  $('usable').textContent = `${usable} / ${state.accounts.length}`;
  $('usable-sub').textContent = attention ? `${attention} 个需要处理` : '全部账号正常';
  $('active-sessions').textContent = String(sessions.filter((s) => !s.released_at && !s.releasedAt).length);
  $('machine-count').textContent = String(machines.length);
  $('machine-sub').textContent = machines.length ? `${machines.filter((m) => m.enabled).length} 台已启用` : '还没有接入机器';
  $('threshold-value').textContent = `${Math.round((state.threshold || 0) * 100)}%`;
  $('acc-count').textContent = `${usable} 个可用 · 共 ${state.accounts.length} 个`;
}
function renderCurrent() {
  const list = $('current-accounts'); list.replaceChildren();
  if (!state) return;
  for (const group of GROUPS) {
    const email = state.current[group.id]; const account = state.accounts.find((a) => a.email === email);
    list.append(el('div',{class:'current-row'},el('span',{class:'current-label'},group.name),el('div',{class:'current-account'},el('strong',null,account ? account.note || account.email : email || '未选定'),account?.note ? el('span',{class:'muted mono small'},account.email) : null),account ? el('span',{class:'current-quota'},`剩余 ${groupRemaining(account,group.id) === null ? '未知' : pct(groupRemaining(account,group.id))}`) : null));
  }
}
function bucketRemaining(bucket, timestamp = now()) {
  const reset = parseTime(bucket.resetTime);
  if (!Number.isNaN(reset) && reset <= timestamp) return 1;
  return Math.min(1, Math.max(0, Number(bucket.remaining) || 0));
}
function groupRemaining(account, group, timestamp = now()) {
  const quota = account.quota?.groups?.find((item) => item.group === group); if (!quota) return null; let remaining = 1;
  for (const bucket of quota.buckets || []) remaining = Math.min(remaining, bucketRemaining(bucket, timestamp));
  return Math.max(0, remaining);
}
function quotaLevel(value) { if (value <= 0) return 'empty'; if (value < Math.max(0.3,state?.threshold || 0)) return 'low'; return 'ok'; }
function quotaCell(account, group) {
  const quota = account.quota?.groups?.find((item) => item.group === group);
  if (!quota) return el('span',{class:'muted small'},'暂无数据');
  const timestamp = now();
  const buckets = [...(quota.buckets || [])].sort((a,b) => (a.window === '5h' ? -1 : 1) - (b.window === '5h' ? -1 : 1));
  return el('div',{class:'quota-stack'},buckets.map((bucket) => { const value = bucketRemaining(bucket, timestamp); const level = quotaLevel(value); const reset = parseTime(bucket.resetTime); const resetText = !Number.isNaN(reset) && reset > timestamp ? `${span(reset-timestamp)}后重置` : ''; return el('div',{class:`quota-line ${level}`,title:`${WINDOWS[bucket.window] || bucket.window} 剩余 ${pct(value)}`},el('span',{class:'quota-name'},WINDOWS[bucket.window] || bucket.window || bucket.bucketId),el('span',{class:'quota-track'},el('span',{class:'quota-fill',style:{width:`${(value*100).toFixed(1)}%`}})),el('span',{class:'quota-pct'},pct(value)),el('span',{class:'quota-reset muted'},resetText)); }));
}
function renderAccounts() {
  if (!state) return;
  const query = ($('account-search')?.value || '').trim().toLowerCase(); const filter = $('account-filter')?.value || 'all';
  const filtered = state.accounts.filter((account) => { const haystack = `${account.email} ${account.note || ''} ${statusOf(account.status).text}`.toLowerCase(); if (query && !haystack.includes(query)) return false; if (filter === 'usable' && !isUsable(account)) return false; if (filter === 'disabled' && account.enabled) return false; if (filter === 'attention' && isUsable(account)) return false; return true; });
  const usable = filtered.filter(isUsable); const unusable = filtered.filter((a) => !isUsable(a));
  $('accounts').replaceChildren(...usable.map(accountRow)); $('unusable').replaceChildren(...unusable.map(accountRow));
  $('unusable-head').hidden = unusable.length === 0; $('unusable-title').textContent = `不可用账号（${unusable.length}）`;
  $('unusable-summary').textContent = unusable.map((a) => a.enabled ? statusOf(a.status).text : '已禁用').join(' · ');
  $('empty').hidden = filtered.length > 0; applyUnusableOpen();
}
function accountRow(account) {
  const status = statusOf(account.status); const isCurrent = (account.currentFor || []).length > 0; const rc = account.requests24h || {total:0,errors:0}; const path = `/api/accounts/${encodeURIComponent(account.email)}`;
  return el('tr',{class:`${isCurrent ? 'current-row-table ' : ''}${account.enabled ? '' : 'disabled-row'}`},el('td',{class:'primary-cell'},el('strong',null,account.note || account.email),account.note ? el('span',{class:'muted mono small'},account.email) : null, isCurrent ? el('span',{class:'tag accent-tag'},(account.currentFor || []).map(groupName).join(' · ')) : null),el('td',null,el('span',{class:`badge ${status.tone}`},status.text),account.enabled ? null : el('span',{class:'badge neutral'},'已禁用'),account.status === 'validation_required' && safeURL(account.validationUrl) ? el('a',{class:'inline-link',href:safeURL(account.validationUrl),target:'_blank',rel:'noopener noreferrer'},'去验证 ↗') : null),el('td',null,quotaCell(account,'gemini')),el('td',null,quotaCell(account,'3p')),el('td',{class:'numeric'},String(rc.total),rc.errors ? el('span',{class:'danger-text'},` · ${rc.errors} 错误`) : null),el('td',{class:'numeric muted',title:account.checkedAt || ''},ago(account.checkedAt)),el('td',null,accountActions(account,path)));
}
function accountActions(account,path) {
  const currentAll = GROUPS.every((group) => (account.currentFor || []).includes(group.id));
  return el('div',{class:'row-actions'},actionButton('设为当前','POST',`${path}/current`,undefined,{disabled:!isUsable(account)||currentAll}),actionButton('刷新额度','POST',`${path}/refresh`),actionButton('重新检查','POST',`${path}/recheck`),actionButton(account.enabled ? '禁用' : '启用','POST',`${path}/enabled`,{enabled:!account.enabled}),actionButton('删除','DELETE',path,undefined,{danger:true,confirm:`确定删除账号 ${account.email}？` }));
}
function actionButton(label,method,path,body,options={}) { const key = `${method}:${path}:${label}`; return el('button',{class:`button tiny ${options.danger ? 'danger' : 'ghost'}`,type:'button',disabled:Boolean(options.disabled || busy.has(key)),onclick:async (event)=>{ if(options.confirm && !window.confirm(options.confirm)) return; busy.add(key); event.currentTarget.disabled=true; try { await api(method,path,body); toast(`${label}完成`); } catch(err) { toast(`${label}失败：${err.message}`,true); } finally { busy.delete(key); await loadState(); } }},label); }

const UNUSABLE_OPEN_KEY = 'agy-rotate.unusable-open';
function unusableOpen() { try { return localStorage.getItem(UNUSABLE_OPEN_KEY) === '1'; } catch (_) { return false; } }
function applyUnusableOpen() { const open = unusableOpen(); $('unusable').hidden = !open || $('unusable-head').hidden; $('unusable-toggle').setAttribute('aria-expanded', String(open)); }
function toggleUnusable() { try { localStorage.setItem(UNUSABLE_OPEN_KEY, unusableOpen() ? '0' : '1'); } catch (_) {} applyUnusableOpen(); }

function renderEvents() {
  if (!state) return;
  const query = ($('event-search')?.value || '').trim().toLowerCase(); const events = state.events.filter((event) => !query || `${event.detail} ${event.email || ''} ${event.group || ''}`.toLowerCase().includes(query));
  const nodes = events.map(eventRow); $('events').replaceChildren(...nodes); $('overview-events').replaceChildren(...state.events.slice(0,5).map(eventRow)); $('events-empty').hidden = events.length > 0; $('event-count').textContent = `${events.length} 条记录`;
}
function eventRow(event) { const kind = EVENTS[event.kind] || event.kind || '事件'; return el('li',{class:'event-item'},el('time',{class:'event-time',datetime:event.time,title:event.time || ''},ago(event.time)),el('span',{class:`badge event-${event.kind || 'other'}`},kind),el('span',{class:'event-detail'},event.detail || '—'),el('span',{class:'muted small event-meta'},[event.group ? groupName(event.group) : '',event.email || ''].filter(Boolean).join(' · '))); }
function renderMachines() {
  const list = $('machines'); if (!list) return; list.replaceChildren(...machines.map((machine) => el('tr',null,el('td',{class:'primary-cell'},el('strong',null,machine.name || machine.id),el('span',{class:'muted mono small'},machine.id)),el('td',null,el('span',{class:`badge ${machine.enabled ? 'ok' : 'neutral'}`},machine.enabled ? '已启用' : '已禁用')),el('td',{class:'numeric muted'},ago(machine.last_seen_at || machine.lastSeenAt)),el('td',{class:'mono small'},machine.client_version || machine.clientVersion || '—'),el('td',{class:'mono small'},machine.lastIp || machine.last_ip || machine.lastIP || '—'),el('td',null,el('div',{class:'row-actions'},el('button',{class:'button tiny ghost',type:'button',onclick:()=>toggleMachine(machine)},machine.enabled ? '禁用' : '启用'),el('button',{class:'button tiny danger',type:'button',onclick:()=>deleteMachine(machine)},'删除')))))); $('machines-empty').hidden = machines.length > 0; }
async function toggleMachine(machine) { try { await api('POST',`/api/admin/machines/${encodeURIComponent(machine.id)}/enabled`,{enabled:!machine.enabled}); toast('机器状态已更新'); await loadMachines(); } catch(err) { toast(`更新机器失败：${err.message}`,true); } }
async function deleteMachine(machine) { if(!window.confirm(`删除机器 ${machine.name || machine.id}？`)) return; try { await api('DELETE',`/api/admin/machines/${encodeURIComponent(machine.id)}`); toast('机器已删除'); await loadMachines(); } catch(err) { toast(`删除机器失败：${err.message}`,true); } }
function renderSettings() { if (!state) return; const input = $('threshold'); if (document.activeElement !== input) input.value = String(Math.round((state.threshold || 0)*100)); }

function showNotice(message) { const box = $('alert'); box.textContent = message; box.hidden = !message; }
function toast(message,error=false) { const box = $('toast'); box.textContent = message; box.className = `toast ${error ? 'bad' : 'good'}`; box.hidden = false; $('live').textContent = message; clearTimeout(toast.timer); toast.timer = setTimeout(()=>{box.hidden=true;},error?8000:3500); }
function shouldRefreshMachines() { return authEnabled() && authReady && (activeView === 'overview' || activeView === 'machines'); }
function openView(view, refresh = true) { const valid = ['overview','accounts','machines','events','settings'].includes(view) ? view : 'overview'; activeView = valid; document.querySelectorAll('[data-view-panel]').forEach((panel)=>{ const active=panel.dataset.viewPanel===valid; panel.hidden=!active; panel.classList.toggle('active',active); }); document.querySelectorAll('[data-view]').forEach((button)=>button.classList.toggle('active',button.dataset.view===valid)); $('view-title').textContent = ({overview:'总览',accounts:'账号池',machines:'接入机器',events:'事件日志',settings:'设置与文档'})[valid]; history.replaceState(null,'',`#${valid}`); if(refresh && shouldRefreshMachines()) loadMachines(); }

async function refreshAll(event) { const button = event.currentTarget; button.disabled=true; try { await api('POST','/api/refresh-all'); toast('已开始刷新全部额度'); } catch(err) { toast(`刷新失败：${err.message}`,true); } finally { button.disabled=false; loadState(); } }
async function saveThreshold(event) { event.preventDefault(); const value=Number($('threshold').value); if(!Number.isFinite(value)||value<0||value>90){toast('换号阈值必须在 0 到 90 之间',true);return;} try { await api('POST','/api/settings',{threshold:value/100}); toast('换号阈值已保存'); await loadState(); } catch(err) { toast(`保存失败：${err.message}`,true); } }
function stopLoginPoll(){clearInterval(loginTimer);loginTimer=0;}
function showAddResult(kind,message){const box=$('add-result');box.className=`token-callout ${kind}`;box.textContent=message;box.hidden=false;}
async function startLogin(event){event.preventDefault();stopLoginPoll();const button=$('add-submit');button.disabled=true;try{const result=await api('POST','/api/login',{hint:$('add-hint').value.trim(),note:$('add-note').value.trim()});const url=safeURL(result.url);if(!url)throw new Error('服务返回的授权链接无效');window.open(url,'_blank','noopener');showAddResult('info','已打开 Google 授权页面，完成授权后返回此窗口。');loginTimer=setInterval(async()=>{try{const status=await api('GET',`/api/login/${encodeURIComponent(result.state)}`);if(!status.done)return;stopLoginPoll();if(status.error)showAddResult('error',`添加失败：${status.error}`);else{showAddResult('success',`已添加 ${accountLabel(status.account || {})}`);await loadState();}}catch(err){stopLoginPoll();showAddResult('error',`查询授权结果失败：${err.message}`);}},LOGIN_POLL_MS);}catch(err){showAddResult('error',`生成授权链接失败：${err.message}`);}finally{button.disabled=false;}}
async function createBootstrap(){const button=$('btn-bootstrap');button.disabled=true;try{const result=await api('POST','/api/admin/bootstrap');const box=$('bootstrap-result');box.hidden=false;box.replaceChildren(el('strong',null,'一次性安装 Token'),el('code',{class:'token'},result.token),el('button',{class:'button tiny ghost',type:'button',onclick:async()=>{await navigator.clipboard?.writeText(result.token);toast('Token 已复制');}},'复制'));toast('安装 Token 已生成，请立即保存');}catch(err){toast(`创建 Token 失败：${err.message}`,true);}finally{button.disabled=false;}}

function setTheme(theme){document.documentElement.dataset.theme=theme;localStorage.setItem('agy-rotate.theme',theme);$('btn-theme').textContent=theme==='dark'?'☼':'◐';}
function initTheme(){const saved=localStorage.getItem('agy-rotate.theme');setTheme(saved || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));}
async function logout(){try{await api('POST','/api/auth/logout');location.href='/login';}catch(err){toast(`退出失败：${err.message}`,true);}}

document.addEventListener('DOMContentLoaded',async()=>{
  initTheme(); document.querySelectorAll('[data-view]').forEach((button)=>button.addEventListener('click',()=>openView(button.dataset.view))); document.querySelectorAll('[data-view-link]').forEach((link)=>link.addEventListener('click',()=>openView(link.dataset.viewLink)));
  $('btn-theme').addEventListener('click',()=>setTheme(document.documentElement.dataset.theme==='dark'?'light':'dark')); $('btn-logout').addEventListener('click',logout); $('btn-refresh-all').addEventListener('click',refreshAll); $('btn-add').addEventListener('click',()=>{$('add-form').reset();$('add-result').hidden=true;$('add-dialog').showModal();}); $('add-close').addEventListener('click',()=>$('add-dialog').close()); $('add-cancel').addEventListener('click',()=>$('add-dialog').close()); $('add-dialog').addEventListener('close',stopLoginPoll); $('add-form').addEventListener('submit',startLogin); $('threshold-form').addEventListener('submit',saveThreshold); $('account-search').addEventListener('input',renderAccounts); $('account-filter').addEventListener('change',renderAccounts); $('event-search').addEventListener('input',renderEvents); $('unusable-toggle').addEventListener('click', toggleUnusable); $('btn-bootstrap').addEventListener('click',createBootstrap);
  const initial=location.hash.slice(1); openView(initial || 'overview', false);
  if(await ensureAuth()){authReady=true;await Promise.all([loadState(),loadMachines()]);}
  const refresh=async()=>{if(document.hidden)return;if(!authReady){if(!await ensureAuth())return;authReady=true;}loadState();if(shouldRefreshMachines())loadMachines(false);};
  setInterval(refresh,POLL_MS); document.addEventListener('visibilitychange',refresh);
});
