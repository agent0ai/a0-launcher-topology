const assert = require('node:assert/strict');
const { test } = require('node:test');

const { assertTeamAddress, dropClonedTeam, writeRemoteTeamSkill, writeTeamSkill } = require('../shell/access');
const { aliasFor, deriveTopology } = require('../shell/graph');
const { askAgentZero, errorFromLog, messageResult, runningTaskFromLog } = require('../shell/messages');

test('deriveTopology builds local and remote nodes with saved roles and positions', () => {
  const topology = deriveTopology(
    {
      nodes: [
        { id: 'local:abcdef', role: 'coordinator', position: { x: 10, y: 20 } },
        { id: 'remote:remote_1', role: 'worker', position: { x: 30, y: 40 } }
      ],
      edges: [
        { id: 'edge_1', source: 'local:abcdef', target: 'remote:remote_1', mode: 'metadata' }
      ]
    },
    [
      {
        containerId: 'abcdef',
        containerName: 'agent-zero',
        instanceName: 'Local A',
        state: 'running',
        versionTag: 'latest',
        instanceColor: 'green'
      }
    ],
    [
      {
        id: 'remote_1',
        name: 'Remote B',
        url: 'https://a0.example.com/',
        color: 'rose'
      }
    ]
  );

  assert.equal(topology.nodes.length, 2);
  assert.deepEqual(topology.nodes.map((node) => ({
    id: node.id,
    kind: node.kind,
    label: node.label,
    role: node.role,
    position: node.position
  })), [
    { id: 'local:abcdef', kind: 'local', label: 'Local A', role: 'coordinator', position: { x: 10, y: 20 } },
    { id: 'remote:remote_1', kind: 'remote', label: 'Remote B', role: 'worker', position: { x: 30, y: 40 } }
  ]);
  assert.equal(topology.edges[0].status, 'ready');
});

test('deriveTopology marks connected local edges from network attachment state', () => {
  const topology = deriveTopology(
    {
      edges: [
        {
          id: 'edge_1',
          source: 'local:abcdef',
          target: 'local:123456',
          mode: 'local_network',
          connection: { networkName: 'a0-launcher-topology' }
        }
      ]
    },
    [
      { containerId: 'abcdef', containerName: 'a', state: 'running' },
      { containerId: '123456', containerName: 'b', state: 'running' }
    ],
    [],
    {
      network: {
        labels: {
          'a0.launcher.managed': 'true',
          'a0.launcher.role': 'topology-network'
        },
        containers: {
          abcdef: { aliases: ['a0-abcdef'] },
          123456: { aliases: ['a0-123456'] }
        }
      }
    }
  );

  assert.equal(topology.edges[0].status, 'connected');
  assert.equal(topology.edges[0].canConnect, false);
  assert.equal(topology.edges[0].canDisconnect, true);
});

test('deriveTopology keeps missing endpoints visible for stale links', () => {
  const topology = deriveTopology(
    {
      edges: [
        { id: 'edge_1', source: 'local:abcdef', target: 'remote:remote_1', mode: 'metadata' }
      ]
    },
    [],
    []
  );

  assert.equal(topology.nodes.length, 2);
  assert.equal(topology.nodes.every((node) => node.missing === true), true);
  assert.equal(topology.edges[0].status, 'missing_endpoint');
});

// Plays one Agent Zero chat: every poll returns the next [active, ...entries] of `script`.
function agentZeroChat(script, { version = 0 } = {}) {
  const calls = [];
  const post = async (path, body) => {
    calls.push([path, body]);
    if (path === '/api/message_async') return { ok: true, responseJson: { context: body.context } };
    if (body.log_from === 0 && version && calls.length === 1) return { ok: true, responseJson: { log_version: version, logs: [] } };
    const [active, ...logs] = script.length > 1 ? script.shift() : script[0];
    return { ok: true, responseJson: { log_version: (version += 1), log_progress_active: active, logs } };
  };
  return { session: { label: 'Planner', post }, calls };
}
const quick = { waitMs: 400, pollMs: 1 };
const said = (no, type, content) => ({ no, type, content });

test('a question gets a chat of its own and waits until the agent is done', async () => {
  const { session, calls } = agentZeroChat([
    [false, said(0, 'response', 'Hello!')],
    [true, said(1, 'user', 'Sum?'), said(2, 'code_exe', '1366')],
    [true, said(3, 'response', 'It is')],
    [false, said(3, 'response', 'It is 1366')]
  ]);
  const result = await askAgentZero(session, 'Sum?', '', quick);
  assert.deepEqual([result.ok, result.pending, result.response], [true, false, 'It is 1366'], 'not the greeting, not a half-written answer');
  assert.match(calls[0][1].context, /^[0-9a-f]{8}$/, 'never the chat someone else is using');
  assert.equal(result.contextId, calls[0][1].context);
});

test('a follow-up stays in its chat and ignores earlier answers', async () => {
  const { session, calls } = agentZeroChat([[false, said(8, 'user', 'And?'), said(9, 'response', 'New')]], { version: 7 });
  const result = await askAgentZero(session, 'And?', 'chat1234', quick);
  assert.equal(result.response, 'New');
  assert.deepEqual(calls.map(([path, body]) => [path, body.context, body.log_from]), [
    ['/api/poll', 'chat1234', 0], ['/api/message_async', 'chat1234', undefined], ['/api/poll', 'chat1234', 7]
  ]);
});

test('unfinished, stopped, failed and unconfigured agents each say so', async () => {
  const ask = (script) => askAgentZero(agentZeroChat(script).session, 'Hi', '', quick);
  const user = said(0, 'user', 'Hi');
  const slow = await ask([[true, user]]);
  assert.deepEqual([slow.ok, slow.pending], [true, true]);
  assert.match((await ask([[false, user]])).error, /Planner stopped without an answer/);
  assert.equal((await ask([[false, user, said(1, 'error', 'No credit left')]])).error, 'No credit left');
  const session = { label: 'Planner', post: async () => ({ ok: true, responseJson: { model_not_configured: true } }) };
  assert.match((await askAgentZero(session, 'Hi', '', quick)).error, /has no model yet/);
});

test('messageResult extracts response status and context', () => {
  assert.deepEqual(
    messageResult({
      ok: true,
      statusCode: 200,
      elapsedMs: 42,
      responseJson: {
        message: 'Message received.',
        context: 'ctx-1'
      },
      error: ''
    }),
    {
      ok: true,
      statusCode: 200,
      elapsedMs: 42,
      taskId: '',
      state: '',
      contextId: 'ctx-1',
      pending: false,
      response: 'Message received.',
      error: ''
    }
  );

  assert.equal(
    messageResult({ ok: false, error: 'CSRF token unavailable' }).error,
    'CSRF token unavailable'
  );
});

test('messageResult extracts A2A task response text', () => {
  assert.deepEqual(
    messageResult({
      ok: true,
      statusCode: 200,
      elapsedMs: 270,
      taskId: 'task-1',
      contextId: 'ctx-1',
      state: 'completed',
      assistantText: 'A2A_OK',
      responseJson: { result: { id: 'task-1' } },
      error: ''
    }),
    {
      ok: true,
      statusCode: 200,
      elapsedMs: 270,
      taskId: 'task-1',
      state: 'completed',
      contextId: 'ctx-1',
      pending: false,
      response: 'A2A_OK',
      error: ''
    }
  );
});

test('messageResult treats accepted A2A timeout as still running', () => {
  assert.deepEqual(
    messageResult({
      ok: false,
      statusCode: 200,
      elapsedMs: 60000,
      taskId: 'task-2',
      contextId: 'ctx-2',
      state: 'working',
      assistantText: '',
      responseJson: { result: { id: 'task-2' } },
      error: 'A2A task timed out'
    }),
    {
      ok: true,
      statusCode: 200,
      elapsedMs: 60000,
      taskId: 'task-2',
      state: 'working',
      contextId: 'ctx-2',
      pending: true,
      response: 'A2A task accepted and still running',
      error: ''
    }
  );
});

test('errorFromLog extracts target auth failures', () => {
  const error = errorFromLog([
    { stream: 'stdout', line: '\u001b[3m[A2A] Processing task task-1 with new temporary context\u001b[0m' },
    { stream: 'stderr', line: 'A0: litellm.AuthenticationError: AuthenticationError: OpenrouterException - {"error":{"message":"No cookie auth credentials found","code":401}}' },
    { stream: 'stdout', line: '\u001b[3m[A2A] Error processing task task-1: litellm.AuthenticationError: AuthenticationError: OpenrouterException - {"error":{"message":"No cookie auth credentials found","code":401}}\u001b[0m' }
  ], 'task-1');

  assert.equal(error, 'Target runtime auth failed: OpenRouter 401: No cookie auth credentials found');
});

test('runningTaskFromLog recovers the latest unfinished task', () => {
  const runningTaskId = '22222222-2222-4222-8222-222222222222';
  assert.equal(runningTaskFromLog([
    { stream: 'stdout', line: '\u001b[3m[A2A] Processing task 11111111-1111-4111-8111-111111111111 with new temporary context\u001b[0m' },
    { stream: 'stdout', line: '\u001b[3m[A2A] Completed task 11111111-1111-4111-8111-111111111111 and cleaned up context\u001b[0m' },
    { stream: 'stdout', line: `\u001b[3m[A2A] Processing task ${runningTaskId} with new temporary context\u001b[0m` },
    { stream: 'stdout', line: 'A0: Response from tool search_engine' }
  ]), runningTaskId);

  assert.equal(runningTaskFromLog([
    { stream: 'stdout', line: `[A2A] Processing task ${runningTaskId} with new temporary context` },
    { stream: 'stdout', line: `[A2A] Error processing task ${runningTaskId}: failed` }
  ]), '');

  assert.equal(runningTaskFromLog([
    { stream: 'stdout', line: `2026-06-25T10:00:00.000000000Z [A2A] Processing task 33333333-3333-4333-8333-333333333333 with new temporary context` },
    { stream: 'stdout', line: `2026-06-25T10:02:00.000000000Z [A2A] Processing task ${runningTaskId} with new temporary context` }
  ], '2026-06-25T10:01:00.000Z'), runningTaskId);

  assert.equal(runningTaskFromLog([
    { stream: 'stdout', line: `2026-06-25T10:00:00.000000000Z [A2A] Processing task ${runningTaskId} with new temporary context` }
  ], '2026-06-25T10:01:00.000Z'), '');
});

function fakeDocker(files, { running = true } = {}) {
  return {
    ensureDirectory: async () => {},
    readText: async (_id, file) => files[file] ?? null,
    writeText: async (_id, file, text) => { files[file] = text; },
    removePath: async (_id, dir) => {
      if (!running) throw new Error('not running');
      for (const file of Object.keys(files)) if (file.startsWith(dir)) delete files[file];
    }
  };
}

const TEAM_FILE = '/a0/usr/skills/launcher-team/SKILL.md';
const TEAM_INCLUDE = '/a0/usr/workdir/launcher-team.promptinclude.md';

test('a team skill appears with a link and leaves with it', async () => {
  const files = {};
  const topology = {
    nodes: [
      { id: 'local:aaa', containerId: 'aaa', label: 'Planner', role: 'coordinator' },
      { id: 'local:bbb', containerId: 'bbb', label: 'Worker', role: 'worker' }
    ],
    edges: [{ source: 'local:aaa', target: 'local:bbb', connection: { networkName: 'n', aliases: { 'local:bbb': 'a0-bbb' } } }]
  };
  await writeTeamSkill(fakeDocker(files), topology, 'local:aaa');
  assert.match(files[TEAM_FILE], /Worker/);
  assert.match(files[TEAM_INCLUDE], /Worker/);
  await writeTeamSkill(fakeDocker(files), { ...topology, edges: [] }, 'local:aaa');
  assert.deepEqual(files, {});

  Object.assign(files, { [TEAM_FILE]: 'old', [TEAM_INCLUDE]: 'old' });
  await writeTeamSkill(fakeDocker(files, { running: false }), { ...topology, edges: [] }, 'local:aaa');
  assert.deepEqual(files, { [TEAM_FILE]: '', [TEAM_INCLUDE]: '' });
});

test('a remote Instance gets and loses its team skill over its own API', async () => {
  const calls = [];
  const session = (reply) => ({ label: 'VPS', post: async (url, body) => { calls.push([url, body]); return { responseJson: reply }; } });
  const topology = {
    nodes: [
      { id: 'local:aaa', label: 'Planner', role: 'coordinator' },
      { id: 'remote:r1', kind: 'remote', label: 'VPS', role: 'worker', url: 'https://vps.example/' }
    ],
    edges: [{ source: 'local:aaa', target: 'remote:r1', connection: { connectedAt: '' } }]
  };
  await writeRemoteTeamSkill(session({ ok: true }), topology, 'remote:r1');
  assert.equal(calls[0][0], '/api/edit_work_dir_file');
  assert.equal(calls[0][1].path, TEAM_FILE);
  assert.match(calls[0][1].content, /get work from: Planner/);

  const alone = { ...topology, edges: [] };
  await writeRemoteTeamSkill(session({ ok: false, error: 'Skill directory not found' }), alone, 'remote:r1');
  assert.deepEqual(calls.slice(-2), [
    ['/api/skills', { action: 'delete', skill_path: '/a0/usr/skills/launcher-team' }],
    ['/api/delete_work_dir_file', { path: TEAM_INCLUDE, currentPath: '/a0/usr/workdir' }]
  ]);
  await assert.rejects(writeRemoteTeamSkill(session({ error: 'Disk full' }), topology, 'remote:r1'), /VPS did not save/);
});

test('team tokens never travel over plain http or to a loopback target', () => {
  const at = (url) => ({ name: 'VPS', url });
  assertTeamAddress(at('https://vps.example/'), { isTarget: true });
  assertTeamAddress(at('http://127.0.0.1:9000/'));
  assert.throws(() => assertTeamAddress(at('http://vps.example/')), { code: 'TOPOLOGY_ADDRESS_INSECURE' });
  assert.throws(() => assertTeamAddress(at('https://localhost:9000/'), { isTarget: true }), { code: 'TOPOLOGY_ADDRESS_LOCAL' });
});

test('the ends of a link decide whether it can delegate', () => {
  const link = (id, source, target, connection) => ({ id, source, target, mode: 'metadata', connection });
  const { edges } = deriveTopology({
    nodes: [],
    edges: [
      link('out', 'local:abc', 'remote:r1', { connectedAt: 'now' }),
      link('across', 'remote:r2', 'remote:r1'),
      link('in', 'remote:r1', 'local:abc', { networkName: 'n' })
    ]
  }, [{ containerId: 'abc' }], [{ id: 'r1', url: 'https://a.example/' }, { id: 'r2', url: 'https://b.example/' }]);
  assert.deepEqual(edges.map((edge) => [edge.mode, edge.status, edge.canConnect, edge.canDisconnect]), [
    ['web', 'connected', false, true],
    ['web', 'ready', true, false],
    ['metadata', 'metadata', false, false]
  ]);
});

test('an Instance is reachable under one name that never changes', () => {
  assert.equal(aliasFor('abcdef1234567890'), 'a0-abcdef123456');
});

test('a clone leaves the team of its source behind', async () => {
  const files = { [TEAM_FILE]: 'team', '/a0/usr/secrets.env': 'MINE=1\nA0_TEAM_BBB=token\n' };
  await dropClonedTeam(fakeDocker(files, { running: false }), 'ccc');
  assert.equal(files[TEAM_FILE], '');
  assert.equal(files['/a0/usr/secrets.env'], 'MINE=1');
});
