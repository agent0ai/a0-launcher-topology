const { randomUUID } = require('node:crypto');

function isTerminalA2aState(state) {
  return ['completed', 'failed', 'canceled'].includes(String(state || '').toLowerCase());
}

function messageResult(raw = {}, fallback = {}) {
  const responseJson = raw?.responseJson && typeof raw.responseJson === 'object' && !Array.isArray(raw.responseJson)
    ? raw.responseJson
    : null;
  const taskId = typeof raw?.taskId === 'string' ? raw.taskId : '';
  const state = typeof raw?.state === 'string' ? raw.state : '';
  const rawError = String(raw?.error || fallback.error || '').slice(0, 500);
  const pending = raw?.pending === true ||
    (!!taskId && !isTerminalA2aState(state) && (raw?.ok === true || /A2A task timed out|timed out|timeout/i.test(rawError)));
  const ok = raw?.ok === true || pending;
  const response = typeof raw?.assistantText === 'string' && raw.assistantText
    ? raw.assistantText
    : typeof responseJson?.message === 'string'
    ? responseJson.message
    : typeof responseJson?.response === 'string'
      ? responseJson.response
      : pending
        ? 'A2A task accepted and still running'
        : '';
  return {
    ok,
    statusCode: Number.isFinite(Number(raw?.statusCode)) ? Number(raw.statusCode) : null,
    elapsedMs: Number.isFinite(Number(raw?.elapsedMs)) ? Math.max(0, Math.floor(Number(raw.elapsedMs))) : null,
    taskId,
    state,
    contextId: typeof raw?.contextId === 'string' && raw.contextId
      ? raw.contextId
      : typeof responseJson?.context === 'string'
      ? responseJson.context
      : typeof responseJson?.context_id === 'string'
        ? responseJson.context_id
        : '',
    pending,
    response,
    error: ok ? '' : rawError || 'Message send failed'
  };
}

function stripAnsiCodes(value) {
  return String(value || '').replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
}

function extractJsonErrorMessage(text) {
  const source = String(text || '');
  const start = source.indexOf('{"error"');
  if (start < 0) return '';
  for (let end = source.length; end > start; end -= 1) {
    try {
      const parsed = JSON.parse(source.slice(start, end));
      const message = parsed?.error?.message;
      const code = parsed?.error?.code;
      if (typeof message === 'string' && message.trim()) {
        return code ? `${code}: ${message.trim()}` : message.trim();
      }
    } catch {
      // Keep shortening the candidate JSON object.
    }
  }
  return '';
}

function errorFromLog(lines = [], taskId = '') {
  const cleanLines = (Array.isArray(lines) ? lines : [])
    .map((line) => stripAnsiCodes(typeof line === 'string' ? line : line?.line))
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!cleanLines.length) return '';

  const relatedLines = taskId
    ? cleanLines.filter((line) => line.includes(taskId) || /AuthenticationError|OpenRouterException|HTTPStatusError|A0:|A2A] Error processing task/i.test(line))
    : cleanLines;
  const candidates = (relatedLines.length ? relatedLines : cleanLines).slice(-40).reverse();

  for (const line of candidates) {
    const jsonMessage = extractJsonErrorMessage(line);
    if (/OpenRouterException|openrouter/i.test(line) && jsonMessage) {
      return `Target runtime auth failed: OpenRouter ${jsonMessage}`.slice(0, 500);
    }
    if (/AuthenticationError/i.test(line) && jsonMessage) {
      return `Target runtime auth failed: ${jsonMessage}`.slice(0, 500);
    }
    const taskMatch = line.match(/A2A]\s+Error processing task\s+[a-f0-9-]+:\s*(.+)$/i);
    if (taskMatch?.[1]) {
      const detail = taskMatch[1].replace(/^litellm\.AuthenticationError:\s*/i, '').trim();
      if (detail) return `Target runtime failed: ${detail}`.slice(0, 500);
    }
  }

  return '';
}

function dockerLogTimestampMs(line) {
  const match = String(line || '').match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z\b/);
  if (!match) return null;
  const fraction = match[2] ? match[2].slice(0, 3).padEnd(3, '0') : '000';
  const ms = Date.parse(`${match[1]}.${fraction}Z`);
  return Number.isFinite(ms) ? ms : null;
}

function runningTaskFromLog(lines = [], sinceIso = '') {
  const sinceMs = Date.parse(String(sinceIso || ''));
  const hasSince = Number.isFinite(sinceMs);
  const cleanLines = (Array.isArray(lines) ? lines : [])
    .map((line) => {
      const text = stripAnsiCodes(typeof line === 'string' ? line : line?.line);
      return {
        text: text.replace(/\s+/g, ' ').trim(),
        timestampMs: dockerLogTimestampMs(text)
      };
    })
    .filter((entry) => entry.text && (!hasSince || (Number.isFinite(entry.timestampMs) && entry.timestampMs >= sinceMs)));
  if (!cleanLines.length) return '';

  const terminalTaskIds = new Set();
  for (let i = cleanLines.length - 1; i >= 0; i -= 1) {
    const line = cleanLines[i].text;
    const terminalMatch = line.match(/A2A]\s+(?:Completed task|Error processing task)\s+([a-f0-9-]+)/i);
    if (terminalMatch?.[1]) {
      terminalTaskIds.add(terminalMatch[1]);
      continue;
    }
    const processingMatch = line.match(/A2A]\s+Processing task\s+([a-f0-9-]+)/i);
    if (processingMatch?.[1] && !terminalTaskIds.has(processingMatch[1])) {
      return processingMatch[1];
    }
  }
  return '';
}

async function errorFromTarget(docker, targetContainerId, taskId) {
  if (!targetContainerId) return '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 450));
    try {
      const result = await docker.readContainerLogs(targetContainerId, {
        maxLines: 220,
        timestamps: false,
        includeStderr: true
      });
      const error = errorFromLog(result?.lines || [], taskId);
      if (error) return error;
    } catch {
      return '';
    }
  }
  return '';
}

async function runningTaskOfTarget(docker, targetContainerId, sinceIso = '') {
  if (!targetContainerId) return '';
  try {
    const result = await docker.readContainerLogs(targetContainerId, {
      maxLines: 1200,
      timestamps: true,
      includeStderr: true
    });
    return runningTaskFromLog(result?.lines || [], sinceIso);
  } catch {
    return '';
  }
}

// The answer in a chat's log: the last response or error after the last question,
// once the agent has stopped working.
function answerFromLog(entries, active) {
  const logs = [...entries.values()].sort((a, b) => a.no - b.no);
  const asked = logs.findLastIndex((entry) => entry.type === 'user');
  if (asked < 0 || active) return null;
  return logs.slice(asked + 1).findLast((entry) => ['response', 'error'].includes(entry.type)) || null;
}

// Asks an agent in a chat of its own and follows the work. Without a chat ID, Agent Zero
// would answer in whichever chat it opened first. Real work takes minutes, so this polls
// instead of holding one request open.
async function askAgentZero(session, message, contextId = '', { waitMs = 10 * 60 * 1000, pollMs = 1500 } = {}) {
  const started = Date.now();
  const chat = /^[A-Za-z0-9_-]{1,64}$/.test(contextId || '') ? contextId : randomUUID().replaceAll('-', '').slice(0, 8);
  const outcome = (fields) => messageResult({ elapsedMs: Date.now() - started, contextId: chat, ...fields });

  let version = 0;
  if (chat === contextId) {
    version = Number((await session.post('/api/poll', { context: chat, log_from: 0 })).responseJson?.log_version) || 0;
  }
  const sent = await session.post('/api/message_async', { text: message, context: chat, message_id: randomUUID() }, 30000);
  if (!sent.ok) return outcome(sent);
  if (sent.responseJson?.model_not_configured) {
    return outcome({ ok: false, error: `${session.label} has no model yet. Open it and choose one.` });
  }

  const entries = new Map();
  let failures = 0;
  let idle = 0;
  while (Date.now() - started < waitMs) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const snapshot = await session.post('/api/poll', { context: chat, log_from: version }).catch(() => null);
    const state = snapshot?.ok ? snapshot.responseJson : null;
    if (!state) {
      failures += 1;
      if (failures >= 8) return outcome({ ok: false, error: `${session.label} stopped responding.` });
      continue;
    }
    failures = 0;
    version = Number(state.log_version) || version;
    for (const entry of Array.isArray(state.logs) ? state.logs : []) entries.set(entry.no, entry);
    const answer = answerFromLog(entries, state.log_progress_active === true);
    if (answer) {
      const text = String(answer.content || answer.heading || '');
      return outcome(answer.type === 'error' ? { ok: false, error: text } : { ok: true, assistantText: text });
    }
    // Someone may stop the agent in its own window, and then no answer comes.
    idle = state.log_progress_active === true ? 0 : idle + 1;
    if (idle >= 10) return outcome({ ok: false, error: `${session.label} stopped without an answer.` });
  }
  return outcome({ ok: true, pending: true });
}

module.exports = { askAgentZero, errorFromLog, errorFromTarget, messageResult, runningTaskFromLog, runningTaskOfTarget };
