const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { test } = require('node:test');

const activate = require('../shell/index');
const { TEAM_SKILL_FILE, teamSecretKey } = require('../shell/team');

const A = 'local:aaaaaaaaaaaaaaaa';
const B = 'local:bbbbbbbbbbbbbbbb';
const R = 'remote:r1';
const idOf = (id) => id.slice(id.indexOf(':') + 1);

function frame(text) {
  const head = Buffer.alloc(8);
  head[0] = 1;
  head.writeUInt32BE(Buffer.byteLength(text), 4);
  return Buffer.concat([head, Buffer.from(text)]);
}

// A Launcher with two local Instances and a remote one, as far as the plugin can see it.
function pretendLauncher({ reachable = true } = {}) {
  const world = { saved: {}, published: [], events: {}, network: null, execs: [], logs: [], members: new Set(), stopped: new Set() };
  const instance = (id) => ({ settings: { a2a_server_enabled: false, mcp_server_token: `token-${idOf(id)[0]}`, secrets: 'MINE=1' }, files: {} });
  world.instances = { [A]: instance(A), [B]: instance(B), [R]: instance(R) };
  const filesOf = (containerId) => world.instances[`local:${containerId}`].files;

  const docker = {
    createNetwork: async (spec) => { world.network = { Id: 'net', Name: spec.Name, Labels: spec.Labels, Containers: {} }; },
    getNetwork: () => ({
      inspect: async () => {
        if (!world.network) throw Object.assign(new Error('no such network'), { statusCode: 404 });
        return structuredClone(world.network);
      },
      connect: async ({ Container, EndpointConfig }) => { world.network.Containers[Container] = { Name: Container, Aliases: EndpointConfig.Aliases, GwPriority: EndpointConfig.GwPriority }; world.members.add(Container); },
      disconnect: async ({ Container }) => {
        if (!world.members.delete(Container)) throw Object.assign(new Error(`container ${Container} is not connected to the network`), { statusCode: 500 });
        delete world.network.Containers[Container];
      },
      remove: async () => { world.network = null; }
    }),
    listContainers: async () => [...world.members].map((Id) => ({ Id })),
    getContainer: (id) => ({
      inspect: async () => ({ NetworkSettings: { Networks: { n: { NetworkID: 'net', Aliases: world.network?.Containers[id]?.Aliases } } } }),
      exec: async ({ Cmd }) => {
        world.execs.push({ id, args: Cmd.slice(4) });
        let output = '';
        if (Cmd[0] === 'rm') for (const file of Object.keys(filesOf(id))) if (file.startsWith(Cmd[3])) delete filesOf(id)[file];
        if (Cmd[0] === '/bin/sh') output = JSON.stringify(reachable ? { reachable: true, statusCode: 200, elapsedMs: 1 } : { reachable: false, error: `cannot open ${Cmd[4]}` });
        return { start: async () => Readable.from([frame(output)]), inspect: async () => ({ ExitCode: 0 }) };
      }
    })
  };
  const adapter = {
    docker,
    ensureContainerDirectory: async () => {},
    readContainerTextFile: async (id, file) => filesOf(id)[file] ?? null,
    writeContainerTextFile: async (id, file, text) => { filesOf(id)[file] = text; },
    readContainerLogs: async () => ({ lines: [] })
  };
  const names = { [A]: 'Planner', [B]: 'Worker', [R]: 'VPS' };
  const launcher = {
    name: 'agent0ai/a0-launcher-topology',
    read: async () => structuredClone(world.saved),
    write: async (value) => { world.saved = structuredClone(value); },
    on: (event, handler) => { world.events[event] = handler; },
    publish: (data) => world.published.push(data),
    log: (...values) => world.logs.push(values.join(' ')),
    state: () => ({
      containers: [A, B].filter((id) => world.instances[id]).map((id) => ({ containerId: idOf(id), instanceName: names[id], state: world.stopped.has(id) ? 'exited' : 'running' })),
      remoteInstances: [{ id: 'r1', name: 'VPS', url: 'https://vps.example/' }]
    }),
    refresh: async () => {},
    docker: async () => adapter,
    instances: async () => Object.keys(world.instances).map((id) => ({
      id, kind: id.split(':')[0], name: names[id], url: id === R ? 'https://vps.example/' : 'http://127.0.0.1:5000/'
    })),
    connect: async (id) => {
      const target = world.instances[id];
      if (!target || world.stopped.has(id)) throw new Error(`${names[id]} is not running`);
      return {
        label: names[id],
        post: async (path, body) => {
          if (path === '/api/settings_get') return { ok: true, responseJson: { settings: { ...target.settings } } };
          if (path === '/api/settings_set') return { ok: true, responseJson: { settings: Object.assign(target.settings, body.settings) } };
          if (path === '/api/edit_work_dir_file') target.files[body.path] = body.content;
          if (path === '/api/skills') delete target.files[TEAM_SKILL_FILE];
          if (path === '/api/delete_work_dir_file') delete target.files[body.path];
          return { ok: true, responseJson: { ok: true } };
        }
      };
    }
  };
  // Docker's view of a stopped container: a member of the network that the network does not list.
  const stop = (id) => {
    world.stopped.add(id);
    delete world.network?.Containers[idOf(id)];
  };
  return { world, launcher, stop };
}

async function connected(source, target, options) {
  const { world, launcher, stop } = pretendLauncher(options);
  const plugin = await activate(launcher);
  const [edge] = (await plugin.actions.link({ source, target })).edges;
  return { world, stop, plugin, edge, connect: () => plugin.actions.connect(edge.id) };
}

test('connecting gives the source a token and both ends their instructions; disconnecting takes it all back', async () => {
  const { world, plugin, edge, connect } = await connected(A, B);
  const topology = await connect();
  const key = teamSecretKey(B);
  assert.equal(topology.edges[0].status, 'connected');
  assert.deepEqual(Object.values(world.network.Containers).map((item) => item.GwPriority), [-1, -1], 'host ports stay as they are');
  assert.equal(world.instances[B].settings.a2a_server_enabled, true);
  assert.match(world.instances[A].settings.secrets, new RegExp(`MINE=1\\n${key}="?token-b`));
  assert.match(world.instances[A].files[TEAM_SKILL_FILE], /Worker/);
  assert.match(world.instances[B].files[TEAM_SKILL_FILE], /Planner/);
  assert.equal(JSON.stringify([world.saved, world.published]).includes('token-b'), false, 'tokens are neither saved nor shown');

  await plugin.actions.disconnect(edge.id);
  assert.deepEqual(world.network.Containers, {});
  assert.equal(world.instances[B].settings.a2a_server_enabled, false);
  assert.equal(world.instances[A].settings.secrets.trim(), 'MINE=1');
  assert.deepEqual([world.instances[A].files, world.instances[B].files], [{}, {}]);
  assert.equal(world.saved.edges.length, 1, 'the arrow stays');
});

test('a connection that cannot work changes nothing', async () => {
  const { world, connect } = await connected(A, B, { reachable: false });
  await assert.rejects(connect(), { code: 'TOPOLOGY_UNREACHABLE' });
  assert.deepEqual(world.network.Containers, {});
  assert.equal(world.instances[B].settings.a2a_server_enabled, false);
  assert.equal(world.instances[A].settings.secrets.trim(), 'MINE=1');
  assert.deepEqual([world.instances[A].files, world.instances[B].files], [{}, {}]);
  assert.equal(world.saved.edges[0].connection, undefined);
});

test('an A2A server that was on before stays on', async () => {
  const { world, plugin, edge, connect } = await connected(A, B);
  world.instances[B].settings.a2a_server_enabled = true;
  await connect();
  await plugin.actions.disconnect(edge.id);
  assert.equal(world.instances[B].settings.a2a_server_enabled, true);
});

test('removing the plugin takes its connections and its network along', async () => {
  const { world, plugin, connect } = await connected(A, B);
  await connect();
  await plugin.remove();
  assert.equal(world.network, null);
  assert.equal(world.instances[B].settings.a2a_server_enabled, false);
  assert.deepEqual([world.instances[A].files, world.instances[B].files], [{}, {}]);
});

test('a stopped Instance leaves the network and loses its tokens when its arrow goes', async () => {
  const { world, stop, plugin, edge, connect } = await connected(A, B);
  await connect();
  stop(A);
  world.instances[A].files['/a0/usr/secrets.env'] = `MINE=1\n${teamSecretKey(B)}=token-b\n`;
  await plugin.actions.disconnect(edge.id);
  assert.equal(world.members.size, 0, 'or it could not start once the network is gone');
  assert.deepEqual(world.instances[A].files, { '/a0/usr/secrets.env': 'MINE=1' });
});

test('removing the plugin waits for an Instance that is not running', async () => {
  const { world, stop, plugin, connect } = await connected(A, B);
  await connect();
  stop(B);
  await assert.rejects(plugin.remove(), /Not reachable: Worker/);
  assert.ok(world.network, 'nothing is taken from under a stopped Instance');
  assert.ok(world.saved.edges[0].connection, 'so it can be tried again');

  world.stopped.clear();
  await plugin.remove();
  assert.deepEqual([world.network, world.members.size, world.instances[B].settings.a2a_server_enabled], [null, 0, false]);
  assert.equal(world.instances[A].settings.secrets.trim(), 'MINE=1');
});

test('removing the plugin turns off an A2A server that could not be reached before', async () => {
  const { world, stop, plugin, edge, connect } = await connected(A, B);
  await connect();
  stop(B);
  await plugin.actions.disconnect(edge.id);
  assert.equal(world.instances[B].settings.a2a_server_enabled, true);
  world.stopped.clear();
  await plugin.remove();
  assert.equal(world.instances[B].settings.a2a_server_enabled, false);
});

test('describing an Instance without a team does not touch it', async () => {
  const { world, plugin } = await connected(A, B);
  world.instances[R].files['/a0/usr/mine.txt'] = 'mine';
  world.stopped.add(R);
  await plugin.actions.profile({ id: R, role: 'worker', purpose: 'Looks things up' });
  assert.deepEqual(world.logs, [], 'no sign-in was tried');
});

test('teammates forget a deleted Instance', async () => {
  const { world, connect } = await connected(A, B);
  await connect();
  delete world.instances[B];
  await world.events['instance-removed']({ id: B });
  assert.equal(world.instances[A].settings.secrets.trim(), 'MINE=1');
  assert.deepEqual(world.instances[A].files, {});
  assert.deepEqual(world.saved.edges, []);
  assert.deepEqual(world.saved.nodes.map((node) => node.id), [A]);
});

test('a remote Instance that is forgotten here is told so there', async () => {
  const { world, launcher } = pretendLauncher();
  const plugin = await activate(launcher);
  world.saved = { nodes: [{ id: A }, { id: R, a2aManaged: true }], edges: [{ id: 'e', source: A, target: R, connection: { connectedAt: 'now' } }] };
  Object.assign(world.instances[R].files, { [TEAM_SKILL_FILE]: 'team' });
  world.instances[R].settings.a2a_server_enabled = true;
  await world.events['instance-removed']({ id: R, connect: () => launcher.connect(R) });
  assert.deepEqual(world.instances[R].files, {});
  assert.equal(world.instances[R].settings.a2a_server_enabled, false);
  assert.ok(plugin.actions.connect);
});

test('a clone starts without the team of its source', async () => {
  const { world, launcher } = pretendLauncher();
  await activate(launcher);
  Object.assign(world.instances[B].files, { [TEAM_SKILL_FILE]: 'team', '/a0/usr/secrets.env': `MINE=1\n${teamSecretKey(A)}=token-a\n` });
  await world.events['instance-cloned']({ id: B, sourceId: A });
  assert.deepEqual(world.instances[B].files, { '/a0/usr/secrets.env': 'MINE=1' });
});

test('the page hears about a change once', async () => {
  const { world, launcher } = pretendLauncher();
  await activate(launcher);
  await world.events.state();
  await world.events.state();
  assert.equal(world.published.length, 1);
});

test('a remote Instance is never promised a way to this computer', async () => {
  const { plugin } = await connected(A, B);
  const { edges } = await plugin.actions.link({ source: R, target: A });
  const back = edges.find((edge) => edge.source === R);
  await assert.rejects(plugin.actions.connect(back.id), /Draw the arrow the other way/);
  await assert.rejects(plugin.actions.link({ source: A, target: A }), { code: 'INVALID_TOPOLOGY_EDGE' });
});
