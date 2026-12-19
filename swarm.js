// Antigravity /swarm 蜂群只读扫描与轨迹解析：
// 扫描 ~/.gemini/antigravity-cli/brain/<swarmId>/.system_generated/swarm/ 下的
// swarm.json / members.json / plan.json / board.jsonl 与各成员 transcript.jsonl，
// 按文件 (mtimeMs, size) 缓存解析结果，供 Web 看板做高频（3s）轻量轮询。

import fs from 'node:fs';
import path from 'node:path';

const SWARM_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const STALL_MS = 3 * 60_000;
const RECENT_ACTIVE_MS = 30 * 60_000;
const MAX_CACHE_ENTRIES = 500;

export function isValidSwarmId(id) {
  return typeof id === 'string' && SWARM_ID_RE.test(id);
}

export function createSwarmCache() {
  return {
    board: new Map(),
    transcript: new Map(),
  };
}

function cacheSet(map, key, val) {
  if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(key, val);
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function statSafe(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

export function parseTimestamp(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  // board.jsonl 常见本地时间格式：YYYY-MM-DD HH:MM:SS（无时区），按本机时区解析为标准 ISO
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)) {
    const d = new Date(s.replace(' ', 'T'));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function parseMentions(text, knownNames = null) {
  if (!text || typeof text !== 'string') return [];
  const allowed = knownNames ? new Set([...knownNames, 'all', 'coordinator']) : null;
  const seen = new Set();
  const out = [];
  const re = /(?:^|[^\w.-])@([a-z0-9][a-z0-9_-]{0,23})(?=$|[^\w-])/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const handle = m[1].toLowerCase();
    if (allowed && !allowed.has(handle)) continue;
    if (seen.has(handle)) continue;
    seen.add(handle);
    out.push(handle);
  }
  return out;
}

function unwrapArgValue(v) {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
    try {
      return JSON.parse(s);
    } catch {
      return v;
    }
  }
  return v;
}

function shortFileLabel(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  const parts = s.split('/').filter(Boolean);
  if (parts.length <= 2) return s;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function collapseOneLine(text, max = 90) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

export function truncateText(text, max = 320) {
  if (text === null || text === undefined) return '';
  const s = String(text).trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

export function formatToolArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    const u = unwrapArgValue(v);
    if (typeof u === 'string') out[k] = truncateText(u, 400);
    else if (u !== undefined) {
      try { out[k] = truncateText(JSON.stringify(u), 400); } catch { out[k] = String(u); }
    }
  }
  return out;
}

export function formatToolPreview(name, rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object') return '';
  const args = {};
  for (const [k, v] of Object.entries(rawArgs)) args[k] = unwrapArgValue(v);

  if (args.toolSummary) return collapseOneLine(args.toolSummary, 84);
  if (name === 'swarm') {
    const parts = [args.action, args.name, args.title].filter(Boolean);
    return collapseOneLine(parts.join(' '), 84);
  }
  if (name === 'read_board' && args.seqs !== undefined) {
    return collapseOneLine(`seqs=${Array.isArray(args.seqs) ? args.seqs.join(',') : args.seqs}`, 84);
  }
  const fileKey = ['Path', 'path', 'TargetFile', 'File', 'DirectoryPath', 'SearchPath'].find(k => typeof args[k] === 'string' && args[k]);
  if (fileKey) {
    const base = shortFileLabel(args[fileKey]);
    const start = args.StartLine ?? args.startLine;
    const end = args.EndLine ?? args.endLine;
    const range = start ? `:${start}${end ? `-${end}` : ''}` : '';
    return collapseOneLine(`${base}${range}`, 84);
  }
  const textKey = ['CommandLine', 'command', 'Query', 'query', 'Pattern', 'text', 'message', 'Prompt', 'brief', 'Url', 'url'].find(k => typeof args[k] === 'string' && args[k]);
  if (textKey) return collapseOneLine(args[textKey], 84);

  for (const [k, v] of Object.entries(args)) {
    if (v === null || v === undefined || v === '') continue;
    const val = typeof v === 'string' ? v : JSON.stringify(v);
    return collapseOneLine(`${k}=${val}`, 84);
  }
  return '';
}

export function deriveMemberState(m) {
  if (!m) return 'stopped';
  if (m.killed || m.phase === 'KILLED' || m.desired_state === 'KILLED') return 'killed';
  if (m.phase === 'STOPPED') return 'stopped';
  if (m.wake_mode === 'working') return 'working';
  return 'waiting';
}

export function readBoard(file, cache = null, knownNames = null) {
  const st = statSafe(file);
  if (!st) return { posts: [], latestSeq: 0, lastPostAt: null, postCounts: {} };
  const namesKey = knownNames ? [...knownNames].sort().join(',') : '';
  const stamp = `${st.mtimeMs}:${st.size}:${namesKey}`;
  const cached = cache?.board?.get(file);
  if (cached && cached.stamp === stamp) return cached.value;

  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { posts: [], latestSeq: 0, lastPostAt: null, postCounts: {} };
  }
  const posts = [];
  const postCounts = {};
  let latestSeq = 0;
  let lastPostAt = null;

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const seq = Number(obj.seq) || (posts.length + 1);
    const agent = String(obj.agent || 'unknown');
    const body = String(obj.text || '');
    const time = parseTimestamp(obj.time);
    const kind = obj.kind ? String(obj.kind) : '';
    const mentions = parseMentions(body, knownNames);
    posts.push({ seq, agent, text: body, time, rawTime: obj.time || '', kind, mentions });
    if (seq > latestSeq) latestSeq = seq;
    if (time && (!lastPostAt || time > lastPostAt)) lastPostAt = time;
    postCounts[agent] = (postCounts[agent] || 0) + 1;
  }

  if (!lastPostAt && posts.length) lastPostAt = new Date(st.mtimeMs).toISOString();
  const value = { posts, latestSeq, lastPostAt, postCounts };
  if (cache?.board) cacheSet(cache.board, file, { stamp, value });
  return value;
}

export function summarizeTranscript(file, cache = null) {
  const st = statSafe(file);
  if (!st) {
    return {
      exists: false,
      fileSize: 0,
      steps: 0,
      modelCalls: 0,
      toolCalls: 0,
      errors: 0,
      checkpoints: 0,
      tokens: { input: 0, cachedRead: 0, output: 0, total: 0 },
      firstStepAt: null,
      lastStepAt: null,
      lastModel: '',
      lastTool: null,
      recentTools: [],
      lastThinking: '',
      lastContent: '',
      lastError: null,
    };
  }
  const stamp = `${st.mtimeMs}:${st.size}`;
  const cached = cache?.transcript?.get(file);
  if (cached && cached.stamp === stamp) return cached.value;

  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return summarizeTranscript('', null);
  }

  let steps = 0;
  let modelCalls = 0;
  let toolCalls = 0;
  let errors = 0;
  let checkpoints = 0;
  let input = 0;
  let cachedRead = 0;
  let output = 0;
  let firstStepAt = null;
  let lastStepAt = null;
  let lastModel = '';
  let lastThinking = '';
  let lastContent = '';
  let lastError = null;
  const recentTools = [];

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    steps += 1;
    const at = parseTimestamp(obj.created_at);
    if (at) {
      if (!firstStepAt || at < firstStepAt) firstStepAt = at;
      if (!lastStepAt || at > lastStepAt) lastStepAt = at;
    }

    const type = obj.type || '';
    if (type === 'PLANNER_RESPONSE') {
      modelCalls += 1;
      if (obj.model) lastModel = String(obj.model);
      input += Math.max(0, Number(obj.input_tokens) || 0);
      cachedRead += Math.max(0, Number(obj.cache_read_tokens) || 0);
      output += Math.max(0, Number(obj.output_tokens) || 0);
      if (typeof obj.thinking === 'string' && obj.thinking.trim()) {
        lastThinking = truncateText(obj.thinking, 280);
      }
      if (typeof obj.content === 'string' && obj.content.trim()) {
        lastContent = truncateText(obj.content, 280);
      }
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          toolCalls += 1;
          const item = {
            name: String(tc?.name || 'tool'),
            preview: formatToolPreview(tc?.name, tc?.args),
            at,
          };
          recentTools.push(item);
          if (recentTools.length > 6) recentTools.shift();
        }
      }
      if (obj.error) {
        errors += 1;
        lastError = { message: truncateText(obj.error, 260), at };
      }
    } else if (type === 'CHECKPOINT') {
      checkpoints += 1;
      input += Math.max(0, Number(obj.input_tokens) || 0);
      cachedRead += Math.max(0, Number(obj.cache_read_tokens) || 0);
      output += Math.max(0, Number(obj.output_tokens) || 0);
    } else if (type === 'ERROR_MESSAGE') {
      errors += 1;
      if (obj.error || obj.content) {
        lastError = { message: truncateText(obj.error || obj.content, 260), at };
      }
    }
  }

  if (!lastStepAt) lastStepAt = new Date(st.mtimeMs).toISOString();
  const value = {
    exists: true,
    fileSize: st.size,
    steps,
    modelCalls,
    toolCalls,
    errors,
    checkpoints,
    tokens: { input, cachedRead, output, total: input + cachedRead + output },
    firstStepAt,
    lastStepAt,
    lastModel,
    lastTool: recentTools.length ? recentTools[recentTools.length - 1] : null,
    recentTools,
    lastThinking,
    lastContent,
    lastError,
  };
  if (cache?.transcript) cacheSet(cache.transcript, file, { stamp, value });
  return value;
}

export function readTranscriptSteps(file, { limit = 80 } = {}) {
  const cap = Math.min(Math.max(1, Number(limit) || 80), 300);
  const st = statSafe(file);
  if (!st) return { exists: false, totalSteps: 0, steps: [] };
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { exists: false, totalSteps: 0, steps: [] };
  }
  const lines = raw.split('\n').filter(l => l.trim());
  const totalSteps = lines.length;
  const slice = lines.slice(-cap);
  const offset = totalSteps - slice.length;
  const steps = [];

  for (let i = 0; i < slice.length; i += 1) {
    let obj;
    try {
      obj = JSON.parse(slice[i]);
    } catch {
      continue;
    }
    const inTok = Math.max(0, Number(obj.input_tokens) || 0);
    const cacheTok = Math.max(0, Number(obj.cache_read_tokens) || 0);
    const outTok = Math.max(0, Number(obj.output_tokens) || 0);
    const hasTokens = inTok > 0 || cacheTok > 0 || outTok > 0;
    steps.push({
      index: obj.step_index ?? (offset + i),
      type: String(obj.type || 'UNKNOWN'),
      source: String(obj.source || ''),
      status: String(obj.status || ''),
      at: parseTimestamp(obj.created_at),
      model: String(obj.model || ''),
      tokens: hasTokens ? { input: inTok, cachedRead: cacheTok, output: outTok, total: inTok + cacheTok + outTok } : null,
      thinking: truncateText(obj.thinking, 1800),
      content: truncateText(obj.content, 2400),
      error: truncateText(obj.error, 1200),
      toolCalls: Array.isArray(obj.tool_calls)
        ? obj.tool_calls.map(tc => ({
            name: String(tc?.name || 'tool'),
            preview: formatToolPreview(tc?.name, tc?.args),
            args: formatToolArgs(tc?.args),
          }))
        : [],
      truncated: Boolean(obj.truncated_fields?.length),
    });
  }

  return { exists: true, totalSteps, steps };
}

function brainRootOf(paths) {
  return path.join(paths.agyDir, 'brain');
}

function swarmDirOf(brainRoot, swarmId) {
  if (!isValidSwarmId(swarmId)) return null;
  const dir = path.resolve(brainRoot, swarmId, '.system_generated', 'swarm');
  const root = path.resolve(brainRoot) + path.sep;
  if (!dir.startsWith(root)) return null;
  return dir;
}

function transcriptFileOf(brainRoot, conversationId) {
  if (!isValidSwarmId(conversationId)) return null;
  const file = path.resolve(brainRoot, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  const root = path.resolve(brainRoot) + path.sep;
  if (!file.startsWith(root)) return null;
  return file;
}

function maxIso(...values) {
  let best = null;
  for (const v of values) {
    if (typeof v === 'string' && v && (!best || v > best)) best = v;
  }
  return best;
}

function deriveSwarmStatus(counts, session, updatedAt, now = Date.now()) {
  if (session && session.alive === false) return 'ended';
  const running = counts.working + counts.waiting;
  if (counts.working > 0) {
    if (session?.alive === true) return 'running';
    const recent = updatedAt && (now - Date.parse(updatedAt)) < RECENT_ACTIVE_MS;
    return recent ? 'running' : 'idle';
  }
  if (running > 0) {
    if (session?.alive === true) return 'idle';
    const recent = updatedAt && (now - Date.parse(updatedAt)) < RECENT_ACTIVE_MS;
    return recent ? 'idle' : 'ended';
  }
  return 'ended';
}

function sortMembers(list) {
  const rank = m => {
    if (m.role === 'coordinator' && m.state !== 'killed') return 0;
    if (m.state === 'working') return 1;
    if (m.state === 'waiting') return 2;
    if (m.state === 'stopped') return 3;
    return 4;
  };
  return list.sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    const ta = a.stats?.lastStepAt || '';
    const tb = b.stats?.lastStepAt || '';
    if (ta !== tb) return tb.localeCompare(ta);
    return a.name.localeCompare(b.name);
  });
}

function buildSwarmRecord(brainRoot, swarmId, { sessionMap = null, cache = null, includeDetail = false, afterSeq = 0, now = Date.now() } = {}) {
  const sdir = swarmDirOf(brainRoot, swarmId);
  if (!sdir) return null;
  const meta = readJsonSafe(path.join(sdir, 'swarm.json'));
  const membersDoc = readJsonSafe(path.join(sdir, 'members.json'));
  if (!meta && !membersDoc) return null;

  const plan = readJsonSafe(path.join(sdir, 'plan.json'));
  const rawMembers = membersDoc?.members && typeof membersDoc.members === 'object' ? membersDoc.members : {};
  const memberNames = Object.keys(rawMembers);
  const board = readBoard(path.join(sdir, 'board.jsonl'), cache, memberNames);
  const session = sessionMap?.get?.(swarmId) || null;

  // 把 plan.threads 映射回每个 member
  const memberThreads = new Map();
  if (Array.isArray(plan?.threads)) {
    for (const th of plan.threads) {
      if (!th?.id || !Array.isArray(th.tasks)) continue;
      for (const name of th.tasks) {
        if (!memberThreads.has(name)) memberThreads.set(name, []);
        memberThreads.get(name).push({ id: th.id, title: th.title || th.id });
      }
    }
  }

  const counts = { total: 0, working: 0, waiting: 0, stopped: 0, killed: 0 };
  const totalTokens = { input: 0, cachedRead: 0, output: 0, total: 0 };
  let totalModelCalls = 0;
  let totalToolCalls = 0;
  let totalErrors = 0;
  let lastTranscriptAt = null;
  const members = [];

  for (const [name, m] of Object.entries(rawMembers)) {
    const state = deriveMemberState(m);
    counts.total += 1;
    counts[state] = (counts[state] || 0) + 1;

    const cid = String(m.conversation_id || '');
    const tfile = cid ? transcriptFileOf(brainRoot, cid) : null;
    const stats = tfile ? summarizeTranscript(tfile, cache) : summarizeTranscript('', null);
    totalTokens.input += stats.tokens.input;
    totalTokens.cachedRead += stats.tokens.cachedRead;
    totalTokens.output += stats.tokens.output;
    totalTokens.total += stats.tokens.total;
    totalModelCalls += stats.modelCalls;
    totalToolCalls += stats.toolCalls;
    totalErrors += stats.errors;
    lastTranscriptAt = maxIso(lastTranscriptAt, stats.lastStepAt);

    const lastReadSeq = Number(m.last_read_seq) || 0;
    const unreadCount = state === 'killed' ? 0 : Math.max(0, board.latestSeq - lastReadSeq);
    const lastActivityMs = stats.lastStepAt ? Date.parse(stats.lastStepAt) : 0;
    const stalledMs = (state === 'working' && lastActivityMs > 0 && (now - lastActivityMs) >= STALL_MS)
      ? (now - lastActivityMs)
      : 0;

    members.push({
      name,
      conversationId: cid,
      role: m.role === 'coordinator' ? 'coordinator' : 'worker',
      state,
      phase: String(m.phase || ''),
      wakeMode: String(m.wake_mode || ''),
      model: String(m.applied_model || m.model || m.desired_model || stats.lastModel || ''),
      workspaceMode: String(m.workspace_mode || 'inherit'),
      workspace: String(m.workspace || ''),
      task: typeof plan?.tasks?.[name] === 'string' ? plan.tasks[name] : '',
      threads: memberThreads.get(name) || [],
      lastReadSeq,
      waitSince: Number(m.wait_since) || 0,
      unreadCount,
      boardPosts: board.postCounts[name] || 0,
      stalledMs,
      stats,
    });
  }

  sortMembers(members);

  const createdAt = parseTimestamp(meta?.created_at) || members.reduce((acc, m) => (!acc || (m.stats.firstStepAt && m.stats.firstStepAt < acc) ? m.stats.firstStepAt : acc), null);
  const membersStat = statSafe(path.join(sdir, 'members.json'));
  const updatedAt = maxIso(board.lastPostAt, lastTranscriptAt, membersStat ? new Date(membersStat.mtimeMs).toISOString() : null, createdAt);
  const status = deriveSwarmStatus(counts, session, updatedAt, now);
  const title = String(membersDoc?.title || plan?.goal?.title || session?.name || `Swarm ${swarmId.slice(0, 8)}`).trim();
  const goal = plan?.goal ? { title: String(plan.goal.title || ''), line: String(plan.goal.line || '') } : null;

  const base = {
    id: swarmId,
    title,
    status,
    active: status === 'running' || status === 'idle',
    createdAt,
    updatedAt,
    goal,
    counts,
    boardCount: board.posts.length,
    latestSeq: board.latestSeq,
    lastBoardAt: board.lastPostAt,
    totalTokens,
    totalModelCalls,
    totalToolCalls,
    totalErrors,
    session,
  };

  if (!includeDetail) {
    return {
      ...base,
      roster: members.map(m => ({
        name: m.name,
        role: m.role,
        state: m.state,
        stalled: m.stalledMs > 0,
        lastTool: m.stats.lastTool?.name || '',
      })),
    };
  }

  const seqFloor = Number(afterSeq) || 0;
  const boardPosts = seqFloor > 0 ? board.posts.filter(p => p.seq > seqFloor) : board.posts;
  return {
    ...base,
    plan: plan ? {
      goal,
      tasks: plan.tasks && typeof plan.tasks === 'object' ? plan.tasks : {},
      threads: Array.isArray(plan.threads) ? plan.threads : [],
    } : null,
    members,
    board: boardPosts,
  };
}

export function discoverSwarmIds(paths) {
  const brainRoot = brainRootOf(paths);
  let entries = [];
  try {
    entries = fs.readdirSync(brainRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const ids = [];
  for (const ent of entries) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    if (!isValidSwarmId(ent.name)) continue;
    const sdir = path.join(brainRoot, ent.name, '.system_generated', 'swarm');
    if (!statSafe(path.join(sdir, 'members.json')) && !statSafe(path.join(sdir, 'swarm.json'))) continue;
    ids.push(ent.name);
  }
  return ids;
}

export function listSwarms(paths, { sessionMap = null, cache = null, now = Date.now() } = {}) {
  const brainRoot = brainRootOf(paths);
  const list = [];
  for (const id of discoverSwarmIds(paths)) {
    const rec = buildSwarmRecord(brainRoot, id, { sessionMap, cache, includeDetail: false, now });
    if (rec) list.push(rec);
  }
  const rank = s => (s.status === 'running' ? 0 : s.status === 'idle' ? 1 : 2);
  list.sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
  return list;
}

export function getSwarmDetail(paths, swarmId, { afterSeq = 0, sessionMap = null, cache = null, now = Date.now() } = {}) {
  if (!isValidSwarmId(swarmId)) return null;
  const brainRoot = brainRootOf(paths);
  return buildSwarmRecord(brainRoot, swarmId, { sessionMap, cache, includeDetail: true, afterSeq, now });
}

export function getMemberTranscript(paths, swarmId, memberName, { limit = 80 } = {}) {
  if (!isValidSwarmId(swarmId)) return null;
  const brainRoot = brainRootOf(paths);
  const sdir = swarmDirOf(brainRoot, swarmId);
  if (!sdir) return null;
  const membersDoc = readJsonSafe(path.join(sdir, 'members.json'));
  const m = membersDoc?.members?.[memberName];
  if (!m) return null;
  const cid = String(m.conversation_id || '');
  const tfile = cid ? transcriptFileOf(brainRoot, cid) : null;
  const data = tfile ? readTranscriptSteps(tfile, { limit }) : { exists: false, totalSteps: 0, steps: [] };
  return {
    swarmId,
    member: memberName,
    role: m.role === 'coordinator' ? 'coordinator' : 'worker',
    state: deriveMemberState(m),
    model: String(m.applied_model || m.model || m.desired_model || ''),
    workspaceMode: String(m.workspace_mode || 'inherit'),
    workspace: String(m.workspace || ''),
    conversationId: cid,
    ...data,
  };
}
