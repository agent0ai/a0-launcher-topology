const access = require('./access');
const { teamDocker } = require('./docker');
const graph = require('./graph');
const messages = require('./messages');
const team = require('./team');

const { fail } = access;
const { containerIdOf, kindOf, needsNetwork } = graph;
const ALONE = Object.freeze({ nodes: [], edges: [] });

function nodeIn(topology, id) {
  let node = topology.nodes.find((item) => item.id === id);
  if (!node) topology.nodes.push(node = { id, role: 'peer' });
  return node;
}

function edgeIn(topology, id) {
  const edge = topology.edges.find((item) => item.id === graph.normalizeEdgeId(id));
  if (!edge) throw fail('This arrow is no longer on the map.', 'TOPOLOGY_EDGE_NOT_FOUND');
  return edge;
}

function neighbours(topology, id) {
  return topology.edges
    .filter((edge) => edge.connection && (edge.source === id || edge.target === id))
    .map((edge) => (edge.source === id ? edge.target : edge.source));
}

function isPresent(topology, id) {
  return topology.nodes.some((node) => node.id === id && !node.missing);
}

function isStopped(topology, id) {
  return topology.nodes.some((node) => node.id === id && node.kind === 'local' && !node.missing && node.state !== 'running');
}

module.exports = function activate(launcher) {
  let operations = Promise.resolve();
  let shown = '';
  let latest = 0;

  // Changes to the map follow one another, so two never work on the same Instance.
  function queued(run) {
    const result = operations.then(run);
    operations = result.catch(() => {});
    return result;
  }

  const docker = async () => teamDocker(await launcher.docker());
  const read = async () => graph.normalizeTopology(await launcher.read());
  const write = (topology) => launcher.write(graph.normalizeTopology(topology, { createIds: true }));
  const quietly = (what, id) => (error) => launcher.log(`${what} failed for ${id}:`, error?.message || error);

  async function networkFor(topology) {
    if (!topology.edges.some((edge) => edge.connection?.networkName)) return {};
    try {
      const network = await (await docker()).network();
      return { network, networkMissing: !network };
    } catch {
      return {};
    }
  }

  // Joins the saved map with what exists now and shows it. Returns what is shown.
  async function show() {
    const turn = latest += 1;
    const saved = await read();
    const { containers = [], remoteInstances = [] } = launcher.state() || {};
    const topology = graph.deriveTopology(saved, containers, remoteInstances, await networkFor(saved));
    const key = JSON.stringify(topology);
    // A slower look at an older map must not replace a newer one.
    if (turn === latest && key !== shown) {
      shown = key;
      launcher.publish(topology);
    }
    return topology;
  }

  // The Instances behind these IDs, or an error that names what is gone.
  async function instancesFor(ids) {
    if (ids.some((id) => kindOf(id) === 'local')) await launcher.docker();
    const all = new Map((await launcher.instances()).map((instance) => [instance.id, instance]));
    const missing = ids.find((id) => !all.has(id));
    if (missing) throw fail(`${kindOf(missing) === 'remote' ? 'Remote' : 'Local'} Instance not found.`, 'INSTANCE_NOT_FOUND');
    return ids.map((id) => all.get(id));
  }

  async function updateTeamSkill(topology, id, session = null) {
    if (kindOf(id) === 'remote') await access.writeRemoteTeamSkill(session || await launcher.connect(id), topology, id);
    else await access.writeTeamSkill(await docker(), topology, id);
  }

  async function refreshTeamSkills(topology, ids) {
    await Promise.all([...new Set(ids)].map((id) => updateTeamSkill(topology, id).catch(quietly('Updating the team', id))));
  }

  // An Instance without a team is left alone: a remote one would need a sign-in for nothing.
  async function refreshTeamOf(topology, id) {
    const mates = neighbours(topology, id);
    if (mates.length) await refreshTeamSkills(topology, [id, ...mates].filter((item) => isPresent(topology, item)));
  }

  async function layout({ nodes = [] } = {}) {
    const topology = await read();
    for (const { id, position } of nodes) {
      if (graph.normalizeNodeId(id)) nodeIn(topology, id).position = position;
    }
    await write(topology);
    return show();
  }

  async function profile({ id, role, purpose } = {}) {
    if (!graph.normalizeNodeId(id)) throw fail('Choose an Instance.', 'INVALID_TOPOLOGY_NODE');
    const saved = await read();
    Object.assign(nodeIn(saved, id), { role, purpose });
    await write(saved);
    const topology = await show();
    await refreshTeamOf(topology, id);
    return topology;
  }

  async function link(ends = {}) {
    const [source, target] = [ends.source, ends.target].map(graph.normalizeNodeId);
    if (!source || !target || source === target) throw fail('Choose two different Instances.', 'INVALID_TOPOLOGY_EDGE');
    await instancesFor([source, target]);
    const topology = await read();
    if (!topology.edges.some((edge) => edge.source === source && edge.target === target)) {
      nodeIn(topology, source);
      nodeIn(topology, target);
      const now = new Date().toISOString();
      topology.edges.push({ id: graph.createEdgeId(), source, target, createdAt: now, updatedAt: now });
      await write(topology);
    }
    return show();
  }

  // Asks for a teammate's agent card the way the link will be used: from inside a local
  // source. A remote source offers no such check, so this computer asks in its place.
  async function requestAgentCard(tools, fromContainerId, url) {
    if (fromContainerId) return tools.probe(fromContainerId, url);
    try {
      const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(6000) });
      return { reachable: true, statusCode: response.status };
    } catch {
      return { reachable: false, statusCode: null, error: 'No response' };
    }
  }

  async function assertReachable(tools, topology, edge, token) {
    const [source, target] = [edge.source, edge.target].map((id) => topology.nodes.find((node) => node.id === id));
    const url = access.agentCardUrl(access.a2aUrl(team.teammateOrigin(edge, target), token));
    // A2A starts a moment after its setting is saved.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 700));
      const result = await requestAgentCard(tools, containerIdOf(edge.source), url);
      if (result.reachable && result.statusCode === 200) return;
    }
    throw fail(`${source.label} cannot reach ${target.label}. Nothing was changed.`, 'TOPOLOGY_UNREACHABLE');
  }

  async function connect(id) {
    const before = await read();
    const edge = edgeIn(before, id);
    if (edge.mode === 'metadata') {
      throw fail('A remote Instance cannot reach an Instance on this computer. Draw the arrow the other way.', 'TOPOLOGY_UNREACHABLE');
    }
    const ends = [edge.source, edge.target];
    for (const instance of await instancesFor(ends)) {
      if (instance.kind === 'remote') access.assertTeamAddress(instance, { isTarget: instance.id === edge.target });
    }

    // Sign in to both first: a stopped or locked Instance fails here, before anything changes.
    const signIn = () => Promise.all(ends.map((end) => launcher.connect(end)));
    let [source, target] = await signIn();
    const tools = ends.some(containerIdOf) ? await docker() : null;
    const attached = [];
    let a2a = null;

    try {
      const connection = { connectedAt: new Date().toISOString() };
      if (needsNetwork(edge)) {
        const network = await tools.ensureNetwork();
        Object.assign(connection, { networkName: graph.NETWORK_NAME, networkId: network.id, aliases: {} });
        for (const end of ends) {
          const containerId = containerIdOf(end);
          connection.aliases[end] = graph.aliasFor(containerId);
          if (await tools.attach(containerId, connection.aliases[end])) attached.push(containerId);
        }
        // Docker older than 28 may have given the Instances new host ports just now.
        [source, target] = await signIn();
      }
      a2a = await access.ensureA2aServer(target);

      const next = structuredClone(before);
      Object.assign(edgeIn(next, id), { connection, updatedAt: connection.connectedAt });
      if (a2a.changed) nodeIn(next, edge.target).a2aManaged = true;
      await write(next);
      await launcher.refresh();

      const topology = await show();
      await assertReachable(tools, topology, edgeIn(topology, id), a2a.token);
      await access.saveTeamSecrets(source, topology, edge.source, { [team.teamSecretKey(edge.target)]: a2a.token });
      await updateTeamSkill(topology, edge.source, source);
      await updateTeamSkill(topology, edge.target, target);
      return topology;
    } catch (error) {
      try {
        await write(before);
        const topology = await show();
        await refreshTeamSkills(topology, ends);
        await access.saveTeamSecrets(source, topology, edge.source);
      } catch (undoError) {
        quietly('Taking back the token', edge.source)(undoError);
      }
      if (a2a?.changed) await access.setA2aServer(target, false).catch(quietly('Turning A2A off', edge.target));
      for (const containerId of attached) await tools.detach(containerId).catch(quietly('Leaving the network', containerId));
      throw error;
    }
  }

  // Forgets the token at the source and, when nobody else needs it, turns off the
  // A2A server the plugin had turned on. An unreachable Instance is left as it is.
  async function releaseAccess(topology, edge, ids) {
    if (ids.includes(edge.source)) {
      await forgetTokens(topology, edge.source).catch(quietly('Taking back the token', edge.source));
    }
    if (ids.includes(edge.target)) {
      await releaseA2a(edge.target).catch(quietly('Turning A2A off', edge.target));
    }
  }

  async function forgetTokens(topology, id) {
    if (isStopped(topology, id)) await access.dropStoredTokens(await docker(), topology, id);
    else await access.saveTeamSecrets(await launcher.connect(id), topology, id);
  }

  async function releaseA2a(id) {
    const saved = await read();
    const node = saved.nodes.find((item) => item.id === id);
    if (!node?.a2aManaged || saved.edges.some((item) => item.target === id && item.connection)) return;
    await access.setA2aServer(await launcher.connect(id), false);
    delete node.a2aManaged;
    await write(saved);
  }

  async function disconnect(id) {
    const saved = await read();
    const edge = edgeIn(saved, id);
    const { connection } = edge;
    if (!connection) return show();
    delete edge.connection;
    edge.updatedAt = new Date().toISOString();
    if (needsNetwork(edge)) {
      const tools = await docker();
      for (const end of [edge.source, edge.target]) {
        const needed = saved.edges.some((item) => item.connection?.networkName && [item.source, item.target].includes(end));
        if (!needed) await tools.detach(containerIdOf(end));
      }
    }
    await write(saved);
    const topology = await show();
    const present = [edge.source, edge.target].filter((end) => isPresent(topology, end));
    await refreshTeamSkills(topology, present);
    await releaseAccess(topology, edge, present);
    return topology;
  }

  async function unlink(id) {
    await disconnect(id);
    const topology = await read();
    await write({ ...topology, edges: topology.edges.filter((edge) => edge.id !== edgeIn(topology, id).id) });
    return show();
  }

  // Where the source of a connected link reaches its target, with the token that opens it.
  async function openLink(edge, [, target]) {
    if (!edge.connection) throw fail('Connect the arrow first.', 'TOPOLOGY_NOT_CONNECTED');
    if (needsNetwork(edge)) {
      const network = await (await docker()).ownNetwork();
      if (![edge.source, edge.target].every((end) => graph.attachment(network, containerIdOf(end)))) {
        throw fail('Both Instances need to be running and connected.', 'TOPOLOGY_NOT_ATTACHED');
      }
    }
    const { token } = await access.ensureA2aServer(await launcher.connect(edge.target));
    return { token, url: access.a2aUrl(team.teammateOrigin(edge, target), token) };
  }

  async function check(id) {
    const edge = edgeIn(await read(), id);
    const { token, url } = await openLink(edge, await instancesFor([edge.source, edge.target]));

    // A changed login changes the token, so a check also hands the source the current one.
    const topology = await show();
    const source = await launcher.connect(edge.source);
    await access.saveTeamSecrets(source, topology, edge.source, { [team.teamSecretKey(edge.target)]: token });
    await updateTeamSkill(topology, edge.source, source);
    await updateTeamSkill(topology, edge.target);

    const from = containerIdOf(edge.source);
    const { reachable, statusCode, error } = await requestAgentCard(from ? await docker() : null, from, access.agentCardUrl(url));
    const ok = reachable === true && statusCode === 200;
    return { ok, error: ok ? '' : error || (statusCode ? `HTTP ${statusCode}` : 'No response') };
  }

  async function sendAlong(edge, message) {
    const from = containerIdOf(edge.source);
    if (!from) throw fail('Only an Instance on this computer can be made to send. Message the remote Instance itself.', 'INVALID_TOPOLOGY_MESSAGE');
    const { url } = await openLink(edge, await instancesFor([edge.source, edge.target]));
    const tools = await docker();
    const to = containerIdOf(edge.target);
    const started = new Date().toISOString();
    let result = messages.messageResult(await tools.sendMessage(from, url, message));
    if (!result.ok && !result.taskId && /TimeoutError|timed out|timeout/iu.test(result.error)) {
      // The target may have taken the work without its answer to that ever arriving.
      const taskId = await messages.runningTaskOfTarget(tools, to, started);
      result = taskId
        ? messages.messageResult({ ...await tools.pollTask(from, url, taskId), taskId })
        : { ...result, error: 'It did not take the message in time. It may be busy.' };
    }
    if (!result.ok && result.state === 'failed') {
      result.error = await messages.errorFromTarget(tools, to, result.taskId) || result.error;
    }
    return result;
  }

  // Not queued: a reply can take minutes and must not hold up edits to the map.
  async function send({ edgeId, targetNodeId, contextId, message } = {}) {
    const text = String(message || '').trim();
    if (!text || text.length > 8000) throw fail(text ? 'This message is too long.' : 'Write a message first.', 'INVALID_TOPOLOGY_MESSAGE');
    if (edgeId) return sendAlong(edgeIn(await read(), edgeId), text);
    return messages.askAgentZero(await launcher.connect(targetNodeId), text, contextId);
  }

  // The teammates of an Instance that left stop believing in it. `connectToDeparted` is
  // the way back into a remote Instance, whose own team files and tokens go as well.
  async function leaveTeams(before, id, connectToDeparted) {
    const topology = await show();
    const mates = neighbours(before, id).filter((mate) => isPresent(topology, mate));
    await refreshTeamSkills(topology, mates);
    for (const edge of before.edges.filter((item) => item.connection && (item.source === id || item.target === id))) {
      await releaseAccess(topology, edge, mates.filter((mate) => mate === edge.source || mate === edge.target));
    }
    if (!connectToDeparted || !neighbours(before, id).length) return;
    const session = await connectToDeparted();
    await access.writeRemoteTeamSkill(session, ALONE, id);
    await access.saveTeamSecrets(session, ALONE, id);
    if (before.nodes.some((node) => node.id === id && node.a2aManaged)) await access.setA2aServer(session, false);
  }

  launcher.on('state', show);

  launcher.on('instance-renamed', ({ id }) => queued(async () => {
    await refreshTeamOf(await show(), id);
  }));

  launcher.on('instance-removed', ({ id, connect: connectToDeparted }) => queued(async () => {
    const before = await read();
    await write(graph.withoutNode(before, id));
    await leaveTeams(before, id, connectToDeparted);
  }));

  // Another server behind the same name: its arrows stay on the map, without a connection.
  launcher.on('instance-moved', ({ id, connect: connectToDeparted }) => queued(async () => {
    const before = await read();
    const next = structuredClone(before);
    for (const edge of next.edges) if (edge.source === id || edge.target === id) delete edge.connection;
    for (const node of next.nodes) if (node.id === id) delete node.a2aManaged;
    await write(next);
    await leaveTeams(before, id, connectToDeparted);
  }));

  launcher.on('instance-cloned', async ({ id }) => access.dropClonedTeam(await docker(), id));

  const inTurn = (action) => (payload) => queued(() => action(payload));

  show().catch(quietly('Showing', 'the map'));

  return {
    actions: {
      layout: inTurn(layout),
      profile: inTurn(profile),
      link: inTurn(link),
      unlink: inTurn(unlink),
      connect: inTurn(connect),
      disconnect: inTurn(disconnect),
      check: inTurn(check),
      send
    },

    stop: () => operations,

    // Without the plugin nobody would look after its connections, so they go with it. Those
    // of an Instance that does not answer stay, and the error says whom to start first.
    remove: () => queued(async () => {
      const topology = await show();
      const saved = await read();
      const connected = saved.edges.filter((edge) => edge.connection);
      const managed = saved.nodes.filter((node) => node.a2aManaged).map((node) => node.id);
      const touched = new Set([...connected.flatMap((edge) => [edge.source, edge.target]), ...managed]);
      const silent = new Set();
      await Promise.all([...touched].filter((id) => isPresent(topology, id)).map((id) => (
        launcher.connect(id).catch(() => silent.add(id))
      )));

      for (const edge of connected) {
        if (!silent.has(edge.source) && !silent.has(edge.target)) await disconnect(edge.id);
      }
      for (const id of managed) {
        if (isPresent(topology, id) && !silent.has(id)) await releaseA2a(id);
      }
      if (silent.size) {
        const names = topology.nodes.filter((node) => silent.has(node.id)).map((node) => node.label);
        throw fail(`Not reachable: ${names.join(', ')}.`, 'TOPOLOGY_UNREACHABLE');
      }
      if (saved.edges.some(needsNetwork)) await (await docker()).removeNetwork();
    })
  };
};
