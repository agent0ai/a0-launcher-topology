const { NETWORK_LABELS, NETWORK_NAME, attachment, isOurNetwork } = require('./graph');
const { A2A_MESSAGE_SCRIPT, A2A_TASK_POLL_SCRIPT, HTTP_PROBE_SCRIPT } = require('./container_scripts');

const MAX_OUTPUT_BYTES = 1024 * 1024 + 8192;

function textOrNull(value, maxLength = 240) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  return text.slice(0, maxLength);
}

function withoutToken(value) {
  return String(value || '').replace(/\/a2a\/t-[^/?#\s]+/gu, '/a2a/t-...');
}

function parseProbe(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (!parsed || typeof parsed !== 'object') continue;
      return {
        reachable: parsed.reachable === true,
        statusCode: Number.isFinite(Number(parsed.statusCode)) ? Number(parsed.statusCode) : null,
        elapsedMs: Number.isFinite(Number(parsed.elapsedMs)) ? Math.max(0, Math.floor(Number(parsed.elapsedMs))) : null,
        error: textOrNull(parsed.error, 300) || ''
      };
    } catch {
      // Keep scanning for the bounded JSON payload.
    }
  }
  return null;
}

function parseMessage(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (!parsed || typeof parsed !== 'object') continue;
      return {
        ok: parsed.ok === true,
        statusCode: Number.isFinite(Number(parsed.statusCode)) ? Number(parsed.statusCode) : null,
        elapsedMs: Number.isFinite(Number(parsed.elapsedMs)) ? Math.max(0, Math.floor(Number(parsed.elapsedMs))) : null,
        taskId: textOrNull(parsed.taskId, 180) || '',
        contextId: textOrNull(parsed.contextId, 180) || '',
        state: textOrNull(parsed.state, 80) || '',
        assistantText: textOrNull(parsed.assistantText, 8192) || '',
        responseJson: parsed.responseJson && typeof parsed.responseJson === 'object' && !Array.isArray(parsed.responseJson)
          ? parsed.responseJson
          : null,
        error: textOrNull(parsed.error, 500) || '',
        pending: parsed.pending === true
      };
    } catch {
      // Keep scanning for the bounded JSON payload.
    }
  }
  return null;
}

function splitOutput(buffer) {
  const source = Buffer.isBuffer(buffer) ? buffer : Buffer.alloc(0);
  if (!source.length) return { stdoutText: '', stderrText: '' };

  const stdout = [];
  const stderr = [];
  let offset = 0;
  let framed = false;

  while (offset + 8 <= source.length) {
    const streamType = source[offset];
    const size = source.readUInt32BE(offset + 4);
    if ((streamType !== 1 && streamType !== 2) || size < 0 || offset + 8 + size > source.length) {
      framed = false;
      break;
    }
    framed = true;
    const payload = source.subarray(offset + 8, offset + 8 + size);
    if (streamType === 2) stderr.push(payload);
    else stdout.push(payload);
    offset += 8 + size;
  }

  if (framed && offset === source.length) {
    return {
      stdoutText: Buffer.concat(stdout).toString('utf8'),
      stderrText: Buffer.concat(stderr).toString('utf8')
    };
  }

  return {
    stdoutText: source.toString('utf8'),
    stderrText: ''
  };
}

function describeNetwork(value) {
  const containers = {};
  const rawContainers = value?.Containers && typeof value.Containers === 'object' ? value.Containers : {};
  for (const [id, entry] of Object.entries(rawContainers)) containers[id] = { name: textOrNull(entry?.Name, 180) || '' };
  return { id: textOrNull(value?.Id, 180) || '', labels: value?.Labels || {}, containers };
}

function failure(message, code) {
  return Object.assign(new Error(message), { code });
}

// The Docker work of a team, on the Launcher's connection: one network that lets Instances
// find each other by name, and requests made from inside an Instance.
function teamDocker(adapter) {
  const { docker } = adapter;

  async function network() {
    const found = await docker.getNetwork(NETWORK_NAME).inspect().catch((error) => {
      if (error?.statusCode === 404) return null;
      throw error;
    });
    return found && describeNetwork(found);
  }

  async function ownNetwork() {
    const found = await network();
    if (found && !isOurNetwork(found)) throw failure('Docker network name is already in use.', 'NETWORK_CONFLICT');
    return found;
  }

  // The network lists only running containers, but a stopped one still belongs to it, and
  // could not start again once the network is gone.
  async function leave(containerId) {
    await docker.getNetwork(NETWORK_NAME).disconnect({ Container: containerId, Force: true }).catch((error) => {
      if (error?.statusCode !== 404 && !/not connected/iu.test(error?.message || '')) throw error;
    });
  }

  async function run(containerId, command, limit = MAX_OUTPUT_BYTES) {
    const exec = await docker.getContainer(containerId).exec({ Cmd: command, AttachStdout: true, AttachStderr: true });
    const stream = await exec.start({ Detach: false, Tty: false });
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) throw failure('The answer was too long.', 'TOPOLOGY_OUTPUT_TOO_LARGE');
      chunks.push(chunk);
    }
    const { ExitCode: exitCode } = await exec.inspect();
    return { ...splitOutput(Buffer.concat(chunks)), exitCode };
  }

  // An error may quote the address, and with it the access token.
  async function runScript(containerId, script, args, parse) {
    try {
      const { stdoutText, stderrText, exitCode } = await run(containerId, ['/bin/sh', '-lc', script, 'a0-topology', ...args.map(String)]);
      const error = textOrNull(stderrText, 500) || textOrNull(stdoutText, 500) || `The request ended with code ${exitCode}`;
      return parse(stdoutText) || { ok: false, reachable: false, error: withoutToken(error) };
    } catch (error) {
      throw failure(withoutToken(error?.message || 'The request could not be made.'), error?.code || 'TOPOLOGY_REQUEST_FAILED');
    }
  }

  return {
    network,
    ownNetwork,

    async ensureNetwork() {
      return await ownNetwork()
        || (await docker.createNetwork({ Name: NETWORK_NAME, Driver: 'bridge', Labels: { ...NETWORK_LABELS } }), await ownNetwork());
    },

    async removeNetwork() {
      if (!await ownNetwork()) return;
      const members = await docker.listContainers({ all: true, filters: { network: [NETWORK_NAME] } });
      for (const { Id } of members) await leave(Id);
      await docker.getNetwork(NETWORK_NAME).remove();
    },

    // Whether this call attached the Instance, so a failure later can undo just that.
    async attach(containerId, alias) {
      const current = await ownNetwork();
      if (attachment(current, containerId)) {
        // Only the container's own inspect lists its aliases; the network's does not.
        const inspect = await docker.getContainer(containerId).inspect();
        const endpoint = Object.values(inspect?.NetworkSettings?.Networks || {}).find((entry) => entry?.NetworkID === current.id);
        if (!endpoint?.Aliases?.includes(alias)) {
          throw failure('This Instance is on the topology network under another name.', 'NETWORK_ALIAS_CONFLICT');
        }
        return false;
      }
      // An extra network must not become the gateway: Docker would then hand the
      // container new host ports and cut off everyone using the old ones.
      await docker.getNetwork(NETWORK_NAME).connect({ Container: containerId, EndpointConfig: { GwPriority: -1, Aliases: [alias] } });
      return true;
    },

    async detach(containerId) {
      if (await ownNetwork()) await leave(containerId);
    },

    probe: (containerId, url) => runScript(containerId, HTTP_PROBE_SCRIPT, [url, 3500], parseProbe),

    sendMessage: (containerId, agentUrl, message) => runScript(
      containerId,
      A2A_MESSAGE_SCRIPT,
      [agentUrl, Buffer.from(message, 'utf8').toString('base64'), 30000, 180000, 2000],
      parseMessage
    ),

    pollTask: (containerId, agentUrl, taskId) => runScript(containerId, A2A_TASK_POLL_SCRIPT, [agentUrl, taskId, 30000, 120000, 2000], parseMessage),

    async removePath(containerId, target) {
      const { exitCode, stderrText } = await run(containerId, ['rm', '-rf', '--', target]);
      if (exitCode !== 0) throw failure(stderrText || `rm ended with code ${exitCode}`, 'TOPOLOGY_REQUEST_FAILED');
    },

    ensureDirectory: (containerId, directory) => adapter.ensureContainerDirectory(containerId, directory),
    readText: (containerId, file, options) => adapter.readContainerTextFile(containerId, file, options),
    writeText: (containerId, file, text) => adapter.writeContainerTextFile(containerId, file, text),
    readContainerLogs: (containerId, options) => adapter.readContainerLogs(containerId, options)
  };
}

module.exports = { teamDocker };
