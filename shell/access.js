const path = require('node:path');
const { containerIdOf } = require('./graph');
const teamBrief = require('./team');

// What a link changes inside its two Instances, and how that is taken back: the A2A server
// of the target, and the token and team instructions of the source.

function fail(message, code) {
  return Object.assign(new Error(message), { code });
}

function normalizeA2aToken(value) {
  const token = String(value || '').trim();
  return !token || token.length > 256 || /[\0\r\n/]/u.test(token) ? '' : token;
}

function a2aUrl(origin, token) {
  return origin && token ? `${origin}/a2a/t-${encodeURIComponent(token)}` : '';
}

function agentCardUrl(agentUrl) {
  return `${agentUrl}/.well-known/agent-card.json`;
}

function isLoopback(url) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
}

// Links carry an access token, so both ends must be reached privately: over https,
// or without leaving this computer. A target must also mean the same from elsewhere.
function assertTeamAddress({ name, url }, { isTarget = false } = {}) {
  const loopback = isLoopback(url);
  if (loopback && isTarget) {
    throw fail(`The address of ${name} only works on this computer. Save its public https address first.`, 'TOPOLOGY_ADDRESS_LOCAL');
  }
  if (!loopback && new URL(url).protocol !== 'https:') {
    throw fail(`${name} needs an https address. Over http, others could read access tokens.`, 'TOPOLOGY_ADDRESS_INSECURE');
  }
}

async function readSettings(session) {
  const settings = (await session.post('/api/settings_get')).responseJson?.settings;
  if (!settings || typeof settings !== 'object') {
    throw fail(`${session.label} did not share its settings.`, 'TOPOLOGY_A2A_SETUP_FAILED');
  }
  return settings;
}

async function saveSettings(session, patch) {
  const result = await session.post('/api/settings_set', { settings: patch }, 12000);
  const settings = result.ok ? result.responseJson?.settings : null;
  if (!settings || typeof settings !== 'object') {
    throw fail(`${session.label} did not save its settings.`, 'TOPOLOGY_A2A_SETUP_FAILED');
  }
  return settings;
}

function setA2aServer(session, enabled) {
  return saveSettings(session, { a2a_server_enabled: enabled });
}

async function ensureA2aServer(session) {
  let settings = await readSettings(session);
  const changed = settings.a2a_server_enabled !== true;
  if (changed) settings = await setA2aServer(session, true);
  const token = normalizeA2aToken(settings.mcp_server_token);
  if (settings.a2a_server_enabled !== true || !token) {
    throw fail(`${session.label} could not turn on A2A.`, 'TOPOLOGY_A2A_SETUP_FAILED');
  }
  return { token, changed };
}

// Secrets go through Agent Zero's settings API, so its other secrets and caches stay right.
async function saveTeamSecrets(session, topology, nodeId, tokens = {}) {
  const delegates = teamBrief.teamForNode(topology, nodeId)?.delegates || [];
  const { secrets } = await readSettings(session);
  if (typeof secrets !== 'string') {
    throw fail(`${session.label} could not read its secrets.`, 'TOPOLOGY_A2A_SETUP_FAILED');
  }
  const merged = teamBrief.mergeTeamSecrets(secrets, delegates.map((mate) => teamBrief.teamSecretKey(mate.id)), tokens);
  if (merged.changed) await saveSettings(session, { secrets: merged.text });
}

async function writeTeamFiles(docker, containerId, team) {
  for (const [file, text] of Object.entries(teamBrief.teamFiles(team))) {
    if (text) {
      const directory = path.posix.dirname(file);
      await docker.ensureDirectory(containerId, path.posix.dirname(directory));
      await docker.ensureDirectory(containerId, directory);
      await docker.writeText(containerId, file, text);
    } else if (await docker.readText(containerId, file) !== null) {
      try {
        await docker.removePath(containerId, file === teamBrief.TEAM_SKILL_FILE ? teamBrief.TEAM_SKILL_DIR : file);
      } catch {
        // Nothing can be deleted inside a stopped container; Agent Zero skips empty files.
        await docker.writeText(containerId, file, '');
      }
    }
  }
}

function writeTeamSkill(docker, topology, nodeId) {
  return writeTeamFiles(docker, containerIdOf(nodeId), teamBrief.teamForNode(topology, nodeId));
}

// A remote Instance has no Docker here, so its files go through its own Web UI API.
async function writeRemoteTeamSkill(session, topology, nodeId) {
  for (const [file, text] of Object.entries(teamBrief.teamFiles(teamBrief.teamForNode(topology, nodeId)))) {
    const { responseJson } = text
      ? await session.post('/api/edit_work_dir_file', { path: file, content: text })
      : file === teamBrief.TEAM_SKILL_FILE
        ? await session.post('/api/skills', { action: 'delete', skill_path: teamBrief.TEAM_SKILL_DIR })
        : await session.post('/api/delete_work_dir_file', { path: file, currentPath: path.posix.dirname(file) });
    const done = text ? responseJson?.ok === true : responseJson && (!responseJson.error || /not found/iu.test(responseJson.error));
    if (!done) throw fail(`${session.label} did not save its team instructions.`, 'TOPOLOGY_TEAM_SKILL_FAILED');
  }
}

// An Instance that is not running has no settings API, but its file can be changed.
async function dropStoredTokens(docker, topology, nodeId) {
  const file = '/a0/usr/secrets.env';
  const containerId = containerIdOf(nodeId);
  const delegates = teamBrief.teamForNode(topology, nodeId)?.delegates || [];
  const secrets = await docker.readText(containerId, file, { maxBytes: 1024 * 1024 });
  const merged = teamBrief.mergeTeamSecrets(secrets, delegates.map((mate) => teamBrief.teamSecretKey(mate.id)));
  if (merged.changed) await docker.writeText(containerId, file, merged.text);
}

// A clone is a new Instance: it starts without the links and tokens of its source.
async function dropClonedTeam(docker, nodeId) {
  await writeTeamFiles(docker, containerIdOf(nodeId), null);
  await dropStoredTokens(docker, { nodes: [], edges: [] }, nodeId);
}

module.exports = {
  a2aUrl,
  agentCardUrl,
  assertTeamAddress,
  dropClonedTeam,
  dropStoredTokens,
  ensureA2aServer,
  fail,
  saveTeamSecrets,
  setA2aServer,
  writeRemoteTeamSkill,
  writeTeamSkill
};
