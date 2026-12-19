import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createSwarmCache,
  deriveMemberState,
  formatToolPreview,
  getMemberTranscript,
  getSwarmDetail,
  isValidSwarmId,
  listSwarms,
  parseMentions,
  parseTimestamp,
  readBoard,
  summarizeTranscript,
} from './swarm.js';

function makeTempBrain() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rotate-swarm-'));
  const agyDir = path.join(dir, '.gemini', 'antigravity-cli');
  fs.mkdirSync(path.join(agyDir, 'brain'), { recursive: true });
  return { dir, paths: { agyDir } };
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function writeJsonl(file, items) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${items.map(x => JSON.stringify(x)).join('\n')}\n`);
}

test('isValidSwarmId 阻止路径穿越与非法字符', () => {
  assert.equal(isValidSwarmId('0ebd46c1-c091-470c-bc6e-805e0ef50328'), true);
  assert.equal(isValidSwarmId('swarm_01'), true);
  assert.equal(isValidSwarmId('../etc/passwd'), false);
  assert.equal(isValidSwarmId('a/b'), false);
  assert.equal(isValidSwarmId('ab'), false);
  assert.equal(isValidSwarmId(''), false);
});

test('parseMentions 提取合法 @提及并忽略邮箱与无关装饰器', () => {
  const roster = ['coordinator', 'code-auditor', 'eval-ux'];
  const text = '@coordinator @code-auditor 联系 foo@gmail.com，Python @property，通知 @all';
  assert.deepEqual(parseMentions(text, roster), ['coordinator', 'code-auditor', 'all']);
  assert.deepEqual(parseMentions('@eval-ux @eval-ux 重复只计一次', roster), ['eval-ux']);
});

test('parseTimestamp 兼容 ISO UTC 与 board.jsonl 本地时间', () => {
  assert.equal(parseTimestamp('2026-11-23T13:40:45Z'), '2026-11-23T13:40:45.000Z');
  const local = parseTimestamp('2026-11-23 21:42:08');
  assert.ok(local && local.endsWith('Z'));
  assert.equal(parseTimestamp('not-a-date'), null);
});

test('formatToolPreview 正确解包 JSON 字符串参数并生成精简摘要', () => {
  assert.equal(formatToolPreview('read_file', { Path: '"/repo/src/analyze.py"', StartLine: 10, EndLine: 50 }), 'src/analyze.py:10-50');
  assert.equal(formatToolPreview('run_command', { CommandLine: '"pytest -q"', toolSummary: '"Run unit tests"' }), 'Run unit tests');
  assert.equal(formatToolPreview('read_board', { seqs: '[21, 22]' }), 'seqs=21,22');
  assert.equal(formatToolPreview('swarm', { action: '"add"', name: '"worker-1"' }), 'add worker-1');
});

test('deriveMemberState 区分 working / waiting / stopped / killed', () => {
  assert.equal(deriveMemberState({ phase: 'RUNNING', wake_mode: 'working', killed: false }), 'working');
  assert.equal(deriveMemberState({ phase: 'RUNNING', wake_mode: 'mentions', killed: false }), 'waiting');
  assert.equal(deriveMemberState({ phase: 'STOPPED', wake_mode: 'mentions', killed: false }), 'stopped');
  assert.equal(deriveMemberState({ phase: 'KILLED', wake_mode: 'working', killed: true }), 'killed');
});

test('listSwarms / getSwarmDetail / getMemberTranscript 完整解析并命中文件缓存', t => {
  const { dir, paths } = makeTempBrain();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const brain = path.join(paths.agyDir, 'brain');
  const swarmId = '11111111-2222-3333-4444-555555555555';
  const workerCid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const killedCid = 'ffffffff-0000-1111-2222-333333333333';
  const sdir = path.join(brain, swarmId, '.system_generated', 'swarm');

  const nowMs = Date.parse('2026-11-23T16:40:00Z');
  writeJson(path.join(sdir, 'swarm.json'), { version: 1, backend: 'local', swarm_id: swarmId, created_at: '2026-11-23T16:00:00Z' });
  writeJson(path.join(sdir, 'members.json'), {
    title: '测试蜂群 v1',
    members: {
      coordinator: { conversation_id: swarmId, role: 'coordinator', phase: 'RUNNING', wake_mode: 'working', applied_model: 'gemini-4-neon-xhigh', workspace_mode: 'inherit', last_read_seq: 3, killed: false },
      'dev-worker': { conversation_id: workerCid, role: 'worker', phase: 'RUNNING', wake_mode: 'working', applied_model: 'gemini-4-neon-xhigh', workspace_mode: 'share', workspace: '/tmp/wt/dev-worker', last_read_seq: 1, killed: false },
      'old-worker': { conversation_id: killedCid, role: 'worker', phase: 'KILLED', wake_mode: 'working', applied_model: 'gemini-4-neon-xhigh', workspace_mode: 'inherit', last_read_seq: 1, killed: true },
    },
  });
  writeJson(path.join(sdir, 'plan.json'), {
    goal: { title: 'Test Goal', line: 'Ship fast' },
    tasks: { 'dev-worker': 'Implement feature X' },
    threads: [{ id: 't-1', title: 'Core Thread', goal: 'Build X', tasks: ['dev-worker'] }],
  });
  writeJsonl(path.join(sdir, 'board.jsonl'), [
    { seq: 1, agent: 'coordinator', text: '@dev-worker 开始干活', time: '2026-11-23T16:05:00Z', kind: 'brief' },
    { seq: 2, agent: 'dev-worker', text: '@coordinator 进度更新', time: '2026-11-23T16:20:00Z' },
    { seq: 3, agent: 'coordinator', text: '@dev-worker 收到，继续', time: '2026-11-23T16:38:00Z' },
  ]);

  // coordinator 最近 1 分钟活跃（正常），dev-worker 10 分钟没动静（应标记 stalledMs）
  writeJsonl(path.join(brain, swarmId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T16:00:00Z', content: '/swarm start' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-23T16:39:00Z', model: 'gemini-4-neon-xhigh', input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 500, thinking: 'Checking board', tool_calls: [{ name: 'read_board', args: { seqs: '[2]' } }] },
  ]);
  writeJsonl(path.join(brain, workerCid, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: '2026-11-23T16:05:00Z', content: 'brief' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-23T16:25:00Z', model: 'gemini-4-neon-xhigh', input_tokens: 2000, cache_read_tokens: 8000, output_tokens: 1000, thinking: 'Editing code', tool_calls: [{ name: 'read_file', args: { Path: '"/workspace/repo/a.py"' } }] },
    { step_index: 2, type: 'GENERIC', created_at: '2026-11-23T16:25:05Z', content: 'line 1\nline 2' },
    { step_index: 3, type: 'ERROR_MESSAGE', created_at: '2026-11-23T16:30:00Z', error: 'API error: stream EOF' },
  ]);

  const cache = createSwarmCache();
  const sessionMap = new Map([[swarmId, { key: 'paseo-1', name: '演示会话', account: 'a@x', cwd: '/repo', paseo: true, alive: true }]]);

  const list = listSwarms(paths, { sessionMap, cache, now: nowMs });
  assert.equal(list.length, 1);
  assert.equal(list[0].title, '测试蜂群 v1');
  assert.equal(list[0].status, 'running');
  assert.equal(list[0].counts.working, 2);
  assert.equal(list[0].counts.killed, 1);
  assert.equal(list[0].boardCount, 3);
  assert.equal(list[0].totalTokens.total, 21500);
  assert.equal(list[0].session.name, '演示会话');

  const detail = getSwarmDetail(paths, swarmId, { sessionMap, cache, now: nowMs });
  assert.equal(detail.members.length, 3);
  assert.equal(detail.members[0].name, 'coordinator');
  const dev = detail.members.find(m => m.name === 'dev-worker');
  assert.equal(dev.unreadCount, 2);
  assert.equal(dev.task, 'Implement feature X');
  assert.equal(dev.threads[0].id, 't-1');
  assert.ok(dev.stalledMs >= 9 * 60_000, '超过 3 分钟无新轨迹的 working 成员应标记 stalledMs');
  assert.equal(dev.stats.lastTool.name, 'read_file');
  assert.equal(dev.stats.lastTool.preview, 'repo/a.py');
  assert.equal(dev.stats.errors, 1);

  const killed = detail.members.find(m => m.name === 'old-worker');
  assert.equal(killed.unreadCount, 0, '已结束成员不计未读');

  // afterSeq 增量查询
  const inc = getSwarmDetail(paths, swarmId, { afterSeq: 2, sessionMap, cache, now: nowMs });
  assert.deepEqual(inc.board.map(p => p.seq), [3]);

  // 缓存命中：第二次 summarizeTranscript 返回同一引用
  const tfile = path.join(brain, workerCid, '.system_generated', 'logs', 'transcript.jsonl');
  const s1 = summarizeTranscript(tfile, cache);
  const s2 = summarizeTranscript(tfile, cache);
  assert.equal(s1, s2);
  const bfile = path.join(sdir, 'board.jsonl');
  assert.equal(readBoard(bfile, cache, ['coordinator']), readBoard(bfile, cache, ['coordinator']));

  // 单成员轨迹明细
  const tr = getMemberTranscript(paths, swarmId, 'dev-worker', { limit: 2 });
  assert.equal(tr.totalSteps, 4);
  assert.equal(tr.steps.length, 2);
  assert.equal(tr.steps[0].type, 'GENERIC');
  assert.equal(tr.steps[1].type, 'ERROR_MESSAGE');
  assert.equal(getMemberTranscript(paths, '../bad', 'dev-worker'), null);
});
