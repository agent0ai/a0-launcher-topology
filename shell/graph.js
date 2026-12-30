// The map as it is saved (who may delegate to whom, where cards lie, what each Instance is
// good at), and as it is shown: joined with the Instances and the network that exist now.
const NETWORK_NAME = 'a0-launcher-topology';
const NETWORK_LABELS = Object.freeze({
  'a0.launcher.managed': 'true',
  'a0.launcher.role': 'topology-network'
});
const MAX_NODES = 512;
const MAX_EDGES = 512;
const ROLES = new Set(['peer', 'coordinator', 'worker', 'tool']);

function idText(value, maxLength = 160) {
  return String(value || '')
    .trim()
    .replace(/[^\x20-\x7E]/g, '')
    .slice(0, maxLength);
}

function normalizeNodeId(value) {
  const raw = idText(value, 180);
  const index = raw.indexOf(':');
  if (index <= 0) return '';
  const kind = raw.slice(0, index);
  const id = raw.slice(index + 1);
  if (kind === 'local') {
    return /^[a-f0-9]{1,128}$/iu.test(id) ? `local:${id}` : '';
  }
  if (kind === 'remote') {
    return /^[A-Za-z0-9_.:-]{1,96}$/u.test(id) ? `remote:${id}` : '';
  }
  return '';
}

function normalizeEdgeId(value) {
  const id = idText(value, 120);
  if (!id || !/^[A-Za-z0-9_.:-]+$/.test(id)) return '';
  return id;
}

function createEdgeId() {
  return `edge_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
}

function normalizeLabel(value, fallback = '') {
  const label = idText(value, 80).replace(/\s+/g, ' ');
  return label || fallback;
}

function normalizePurpose(value) {
  return String(value || '').replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, 200);
}

function normalizeRole(value) {
  const role = idText(value, 40).toLowerCase();
  return ROLES.has(role) ? role : 'peer';
}

function normalizeCoordinate(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.max(-100000, Math.min(100000, Math.round(number)));
}

function normalizePosition(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const x = normalizeCoordinate(value.x);
  const y = normalizeCoordinate(value.y);
  if (x === null || y === null) return null;
  return { x, y };
}

function kindOf(nodeId) {
  return String(nodeId || '').startsWith('local:') ? 'local'
    : String(nodeId || '').startsWith('remote:') ? 'remote'
      : '';
}

// The two ends decide how a link works: a remote target is reached at its web
// address, and nothing remote can reach an Instance on this computer.
function edgeMode(source, target) {
  if (kindOf(target) === 'remote') return 'web';
  return kindOf(source) === 'local' ? 'local_network' : 'metadata';
}

function normalizeConnection(value, source, target) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!input) return null;

  const mode = edgeMode(source, target);
  const connectedAt = typeof input.connectedAt === 'string' ? input.connectedAt : '';
  if (mode === 'web') return { connectedAt };
  const networkName = idText(input.networkName, 120);
  if (mode !== 'local_network' || !networkName) return null;

  const aliasesIn = input.aliases && typeof input.aliases === 'object' && !Array.isArray(input.aliases)
    ? input.aliases
    : {};
  const aliases = {};
  for (const nodeId of [source, target]) {
    const alias = idText(aliasesIn[nodeId], 120)
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, '-')
      .replace(/^-+/, '')
      .replace(/-+$/, '');
    if (alias) aliases[nodeId] = alias;
  }

  const connection = { networkName };
  const networkId = idText(input.networkId, 180);
  if (networkId) connection.networkId = networkId;
  if (Object.keys(aliases).length) connection.aliases = aliases;
  if (connectedAt) connection.connectedAt = connectedAt;
  return connection;
}

function normalizeNode(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const id = normalizeNodeId(input.id);
  if (!id) return null;

  const node = {
    id,
    role: normalizeRole(input.role)
  };

  const position = normalizePosition(input.position);
  if (position) node.position = position;
  const label = normalizeLabel(input.label);
  if (label) node.label = label;
  const purpose = normalizePurpose(input.purpose);
  if (purpose) node.purpose = purpose;
  // The Launcher turned this Instance's A2A server on, so it may turn it off again.
  if (input.a2aManaged === true) node.a2aManaged = true;
  return node;
}

function normalizeEdge(value, options = {}) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const source = normalizeNodeId(input.source);
  const target = normalizeNodeId(input.target);
  if (!source || !target || source === target) return null;

  const id = normalizeEdgeId(input.id) || (options.createIds === true ? createEdgeId() : '');
  if (!id) return null;

  const mode = edgeMode(source, target);
  const edge = {
    id,
    source,
    target,
    mode,
    label: normalizeLabel(input.label, mode === 'metadata' ? 'Reference link' : 'Link')
  };

  const connection = normalizeConnection(input.connection, source, target);
  if (connection) edge.connection = connection;
  if (typeof input.createdAt === 'string') edge.createdAt = input.createdAt;
  if (typeof input.updatedAt === 'string') edge.updatedAt = input.updatedAt;
  return edge;
}

function normalizeTopology(value, options = {}) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const nodes = [];
  const seenNodes = new Set();
  for (const rawNode of Array.isArray(input.nodes) ? input.nodes : []) {
    const node = normalizeNode(rawNode);
    if (!node || seenNodes.has(node.id)) continue;
    seenNodes.add(node.id);
    nodes.push(node);
    if (nodes.length >= MAX_NODES) break;
  }

  const edges = [];
  const seenEdges = new Set();
  for (const rawEdge of Array.isArray(input.edges) ? input.edges : []) {
    const edge = normalizeEdge(rawEdge, options);
    if (!edge || seenEdges.has(edge.id)) continue;
    seenEdges.add(edge.id);
    edges.push(edge);
    if (edges.length >= MAX_EDGES) break;
  }

  return { version: 1, nodes, edges };
}

function withoutNode(topology, nodeId) {
  return {
    ...topology,
    nodes: topology.nodes.filter((node) => node.id !== nodeId),
    edges: topology.edges.filter((edge) => edge.source !== nodeId && edge.target !== nodeId)
  };
}

function containerIdOf(nodeId) {
  return kindOf(nodeId) === 'local' ? nodeId.slice('local:'.length) : '';
}

function aliasFor(containerId) {
  return `a0-${containerId.slice(0, 12).toLowerCase()}`;
}

function needsNetwork(edge) {
  return edge?.mode === 'local_network' &&
    kindOf(edge.source) === 'local' &&
    kindOf(edge.target) === 'local';
}

function isOurNetwork(network) {
  const labels = network?.labels || {};
  for (const [key, value] of Object.entries(NETWORK_LABELS)) {
    if (labels[key] !== value) return false;
  }
  return true;
}

function attachment(network, containerId) {
  const id = typeof containerId === 'string' ? containerId.trim() : '';
  const containers = network?.containers || {};
  for (const [key, entry] of Object.entries(containers)) {
    if (key === id || key.startsWith(id) || id.startsWith(key)) return entry || {};
  }
  return null;
}

function deriveTopology(rawTopology, containers = [], remoteInstances = [], options = {}) {
  const saved = normalizeTopology(rawTopology);
  const savedNodes = new Map(saved.nodes.map((node) => [node.id, node]));
  const nodes = [];
  const known = new Set();

  const pushNode = (node) => {
    if (!node?.id || known.has(node.id)) return;
    known.add(node.id);
    nodes.push(node);
  };

  for (const container of Array.isArray(containers) ? containers : []) {
    const containerId = typeof container?.containerId === 'string' ? container.containerId : '';
    const id = normalizeNodeId(`local:${containerId}`);
    if (!id) continue;
    const savedNode = savedNodes.get(id) || {};
    pushNode({
      id,
      kind: 'local',
      label: container.instanceName || container.containerName || 'Local Instance',
      role: savedNode.role || 'peer',
      purpose: savedNode.purpose || '',
      position: savedNode.position || null,
      state: typeof container.state === 'string' ? container.state : null
    });
  }

  for (const remote of Array.isArray(remoteInstances) ? remoteInstances : []) {
    const remoteId = typeof remote?.id === 'string' ? remote.id : '';
    const id = normalizeNodeId(`remote:${remoteId}`);
    if (!id) continue;
    const savedNode = savedNodes.get(id) || {};
    pushNode({
      id,
      kind: 'remote',
      label: remote.name || 'Remote Instance',
      role: savedNode.role || 'peer',
      purpose: savedNode.purpose || '',
      position: savedNode.position || null,
      url: typeof remote.url === 'string' ? remote.url : ''
    });
  }

  for (const edge of saved.edges) {
    for (const nodeId of [edge.source, edge.target]) {
      if (known.has(nodeId)) continue;
      const kind = kindOf(nodeId);
      if (!kind) continue;
      const savedNode = savedNodes.get(nodeId) || {};
      pushNode({
        id: nodeId,
        kind,
        label: kind === 'local' ? 'Missing local Instance' : 'Missing remote Instance',
        role: savedNode.role || 'peer',
        position: savedNode.position || null,
        missing: true
      });
    }
  }

  const network = options?.network || null;
  const networkMissing = options?.networkMissing === true;
  const networkConflict = network && !isOurNetwork(network);
  const edges = saved.edges.map((edge) => {
    const sourceMissing = !known.has(edge.source) || nodes.find((node) => node.id === edge.source)?.missing === true;
    const targetMissing = !known.has(edge.target) || nodes.find((node) => node.id === edge.target)?.missing === true;
    let status = edge.mode === 'metadata' ? 'metadata' : 'ready';
    let canConnect = edge.mode !== 'metadata';
    let canDisconnect = false;

    if (sourceMissing || targetMissing) {
      status = 'missing_endpoint';
      canConnect = false;
    } else if (edge.connection) {
      canConnect = false;
      canDisconnect = true;
      if (!needsNetwork(edge)) {
        status = 'connected';
      } else if (networkMissing) {
        status = 'missing_network';
      } else if (networkConflict) {
        status = 'network_conflict';
      } else if (network) {
        const sourceId = containerIdOf(edge.source);
        const targetId = containerIdOf(edge.target);
        const sourceAttached = !!attachment(network, sourceId);
        const targetAttached = !!attachment(network, targetId);
        status = sourceAttached && targetAttached ? 'connected' : 'not_attached';
      } else {
        status = 'connected';
      }
    }

    return {
      ...edge,
      status,
      canConnect,
      canDisconnect
    };
  });

  return { nodes, edges };
}

module.exports = {
  NETWORK_LABELS,
  NETWORK_NAME,
  aliasFor,
  attachment,
  containerIdOf,
  createEdgeId,
  deriveTopology,
  edgeMode,
  isOurNetwork,
  kindOf,
  needsNetwork,
  normalizeEdgeId,
  normalizeNodeId,
  normalizeTopology,
  withoutNode
};
