// What the plugin runs inside an Instance: Python that asks an address the way the agent
// there would, and prints one line of JSON. Arguments arrive as argv, never as code.

const HTTP_PROBE_SCRIPT = `
url="$1"
timeout="$2"
if command -v python3 >/dev/null 2>&1; then
  pybin=python3
elif command -v python >/dev/null 2>&1; then
  pybin=python
else
  printf '%s\\n' '{"reachable":false,"statusCode":null,"elapsedMs":0,"error":"python_not_found"}'
  exit 3
fi
"$pybin" - "$url" "$timeout" <<'PY'
import json
import sys
import time
import urllib.error
import urllib.request

url = sys.argv[1]
try:
    timeout = max(0.5, min(15.0, float(sys.argv[2]) / 1000.0))
except Exception:
    timeout = 3.5

start = time.time()
request = urllib.request.Request(
    url,
    headers={"User-Agent": "a0-launcher-topology"},
    method="HEAD",
)

def elapsed_ms():
    return int(max(0, (time.time() - start) * 1000))

try:
    response = urllib.request.urlopen(request, timeout=timeout)
    status = int(getattr(response, "status", response.getcode()))
    response.close()
    print(json.dumps({"reachable": True, "statusCode": status, "elapsedMs": elapsed_ms(), "error": ""}))
except urllib.error.HTTPError as exc:
    print(json.dumps({"reachable": True, "statusCode": int(exc.code), "elapsedMs": elapsed_ms(), "error": ""}))
except Exception as exc:
    print(json.dumps({
        "reachable": False,
        "statusCode": None,
        "elapsedMs": elapsed_ms(),
        "error": type(exc).__name__ + ": " + str(exc),
    }))
PY
`;

const A2A_MESSAGE_SCRIPT = `
agent_url="$1"
message_b64="$2"
timeout="$3"
wait_ms="$4"
poll_ms="$5"
if command -v python3 >/dev/null 2>&1; then
  pybin=python3
elif command -v python >/dev/null 2>&1; then
  pybin=python
else
  printf '%s\\n' '{"ok":false,"statusCode":null,"elapsedMs":0,"taskId":"","contextId":"","state":"","assistantText":"","responseJson":null,"error":"python_not_found"}'
  exit 3
fi
"$pybin" - "$agent_url" "$message_b64" "$timeout" "$wait_ms" "$poll_ms" <<'PY'
import base64
import json
import sys
import time
import uuid
import urllib.error
import urllib.parse
import urllib.request

agent_url, message_b64, timeout_raw, wait_raw, poll_raw = sys.argv[1:6]
try:
    timeout = max(0.5, min(60.0, float(timeout_raw) / 1000.0))
except Exception:
    timeout = 30.0
try:
    wait_ms = max(0, min(180000, int(float(wait_raw))))
except Exception:
    wait_ms = 60000
try:
    poll_ms = max(250, min(10000, int(float(poll_raw))))
except Exception:
    poll_ms = 2000

start = time.time()

def elapsed_ms():
    return int(max(0, (time.time() - start) * 1000))

def emit(ok, status_code=None, task_id="", context_id="", state="", assistant_text="", response_json=None, error="", pending=False):
    print(json.dumps({
        "ok": bool(ok),
        "statusCode": status_code,
        "elapsedMs": elapsed_ms(),
        "taskId": str(task_id or "")[:180],
        "contextId": str(context_id or "")[:180],
        "state": str(state or "")[:80],
        "assistantText": str(assistant_text or "")[:8192],
        "responseJson": response_json if isinstance(response_json, dict) else None,
        "error": str(error)[:500] if error else "",
        "pending": bool(pending),
    }))

def endpoint():
    return urllib.parse.urljoin(agent_url.rstrip("/") + "/", ".")

def latest_text_from_message(message):
    if isinstance(message, str):
        return message.strip()
    if not isinstance(message, dict):
        return ""
    parts = message.get("parts")
    if isinstance(parts, list):
        texts = []
        for part in parts:
            if isinstance(part, dict):
                value = part.get("text") or part.get("content")
                if isinstance(value, str) and value.strip():
                    texts.append(value.strip())
        if texts:
            return "\\n".join(texts)
    for key in ("text", "content", "message", "output"):
        value = message.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""

def extract_assistant_text(data):
    if not isinstance(data, dict):
        return ""
    result = data.get("result", data)
    if not isinstance(result, dict):
        return ""
    history = result.get("history")
    if isinstance(history, list):
        for message in reversed(history):
            if isinstance(message, dict) and message.get("role") == "user":
                continue
            text = latest_text_from_message(message)
            if text:
                return text
    status = result.get("status")
    if isinstance(status, dict):
        text = latest_text_from_message(status.get("message"))
        if text:
            return text
    artifacts = result.get("artifacts")
    if isinstance(artifacts, list):
        for artifact in reversed(artifacts):
            text = latest_text_from_message(artifact)
            if text:
                return text
    return latest_text_from_message(result)

def post_json(payload):
    raw = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        endpoint(),
        data=raw,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "A0-Launcher-A2A/1.0",
        },
        method="POST",
    )
    response = urllib.request.urlopen(request, timeout=timeout)
    response_text = response.read(1024 * 1024).decode("utf-8", errors="replace")
    status = int(getattr(response, "status", response.getcode()))
    parsed = json.loads(response_text)
    return status, response_text, parsed

try:
    message = base64.b64decode(message_b64.encode("ascii"), validate=True).decode("utf-8")
    request_id = str(uuid.uuid4())
    message_id = str(uuid.uuid4())
    payload = {
        "jsonrpc": "2.0",
        "id": request_id,
        "method": "message/send",
        "params": {
            "message": {
                "role": "user",
                "parts": [{"kind": "text", "text": message}],
                "kind": "message",
                "messageId": message_id,
            },
            "configuration": {
                "acceptedOutputModes": ["application/json", "text/plain"],
                "blocking": False,
            },
        },
    }
    status, response_text, response_json = post_json(payload)
    result = response_json.get("result") if isinstance(response_json, dict) else None
    if not isinstance(result, dict):
        emit(False, status, response_json=response_json, error="A2A response missing result")
        sys.exit(0)
    # A2A 1.0 wraps the task of message/send; tasks/get returns it bare.
    if isinstance(result.get("task"), dict):
        result = result["task"]
        response_json = {"result": result}
    task_id = result.get("id") or ""
    context_id = result.get("contextId") or result.get("context_id") or ""
    state = (result.get("status") or {}).get("state") if isinstance(result.get("status"), dict) else ""
    assistant_text = extract_assistant_text(response_json)
    if state in ("completed", "failed", "canceled") or not task_id or wait_ms <= 0:
        pending = bool(task_id) and state not in ("completed", "failed", "canceled")
        emit(state == "completed" or (200 <= status < 300 and bool(task_id)), status, task_id, context_id, state or "submitted", assistant_text, response_json, "" if 200 <= status < 300 else f"HTTP {status}", pending)
        sys.exit(0)

    deadline = time.time() + (wait_ms / 1000.0)
    last_status = status
    last_text = response_text
    last_json = response_json
    while time.time() < deadline:
        time.sleep(poll_ms / 1000.0)
        task_payload = {
            "jsonrpc": "2.0",
            "id": None,
            "method": "tasks/get",
            "params": {"id": task_id},
        }
        try:
            last_status, last_text, last_json = post_json(task_payload)
        except Exception as exc:
            continue
        result = last_json.get("result") if isinstance(last_json, dict) else None
        if not isinstance(result, dict):
            continue
        context_id = result.get("contextId") or result.get("context_id") or context_id
        state = (result.get("status") or {}).get("state") if isinstance(result.get("status"), dict) else state
        assistant_text = extract_assistant_text(last_json)
        if state in ("completed", "failed", "canceled"):
            emit(state == "completed", last_status, task_id, context_id, state, assistant_text, last_text, last_json, "" if state == "completed" else f"A2A task {state}")
            sys.exit(0)
    emit(True, last_status, task_id, context_id, state or "submitted", assistant_text, last_text, last_json, "", True)
except urllib.error.HTTPError as exc:
    body = exc.read(65536).decode("utf-8", errors="replace")
    parsed = None
    try:
        maybe = json.loads(body)
        if isinstance(maybe, dict):
            parsed = maybe
    except Exception:
        pass
    emit(False, int(exc.code), response_json=parsed, error=body or str(exc))
except Exception as exc:
    emit(False, None, error=type(exc).__name__ + ": " + str(exc))
PY
`;

const A2A_TASK_POLL_SCRIPT = `
agent_url="$1"
task_id="$2"
timeout="$3"
wait_ms="$4"
poll_ms="$5"
if command -v python3 >/dev/null 2>&1; then
  pybin=python3
elif command -v python >/dev/null 2>&1; then
  pybin=python
else
  printf '%s\\n' '{"ok":false,"statusCode":null,"elapsedMs":0,"taskId":"","contextId":"","state":"","assistantText":"","responseJson":null,"error":"python_not_found","pending":false}'
  exit 3
fi
"$pybin" - "$agent_url" "$task_id" "$timeout" "$wait_ms" "$poll_ms" <<'PY'
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

agent_url, task_id, timeout_raw, wait_raw, poll_raw = sys.argv[1:6]
try:
    timeout = max(0.5, min(60.0, float(timeout_raw) / 1000.0))
except Exception:
    timeout = 30.0
try:
    wait_ms = max(0, min(300000, int(float(wait_raw))))
except Exception:
    wait_ms = 60000
try:
    poll_ms = max(250, min(10000, int(float(poll_raw))))
except Exception:
    poll_ms = 2000

start = time.time()

def elapsed_ms():
    return int(max(0, (time.time() - start) * 1000))

def emit(ok, status_code=None, context_id="", state="", assistant_text="", response_json=None, error="", pending=False):
    print(json.dumps({
        "ok": bool(ok),
        "statusCode": status_code,
        "elapsedMs": elapsed_ms(),
        "taskId": str(task_id or "")[:180],
        "contextId": str(context_id or "")[:180],
        "state": str(state or "")[:80],
        "assistantText": str(assistant_text or "")[:8192],
        "responseJson": response_json if isinstance(response_json, dict) else None,
        "error": str(error)[:500] if error else "",
        "pending": bool(pending),
    }))

def endpoint():
    return urllib.parse.urljoin(agent_url.rstrip("/") + "/", ".")

def latest_text_from_message(message):
    if isinstance(message, str):
        return message.strip()
    if not isinstance(message, dict):
        return ""
    parts = message.get("parts")
    if isinstance(parts, list):
        texts = []
        for part in parts:
            if isinstance(part, dict):
                value = part.get("text") or part.get("content")
                if isinstance(value, str) and value.strip():
                    texts.append(value.strip())
        if texts:
            return "\\n".join(texts)
    for key in ("text", "content", "message", "output"):
        value = message.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""

def extract_assistant_text(data):
    if not isinstance(data, dict):
        return ""
    result = data.get("result", data)
    if not isinstance(result, dict):
        return ""
    history = result.get("history")
    if isinstance(history, list):
        for message in reversed(history):
            if isinstance(message, dict) and message.get("role") == "user":
                continue
            text = latest_text_from_message(message)
            if text:
                return text
    status = result.get("status")
    if isinstance(status, dict):
        text = latest_text_from_message(status.get("message"))
        if text:
            return text
    artifacts = result.get("artifacts")
    if isinstance(artifacts, list):
        for artifact in reversed(artifacts):
            text = latest_text_from_message(artifact)
            if text:
                return text
    return latest_text_from_message(result)

def post_task_get():
    raw = json.dumps({
        "jsonrpc": "2.0",
        "id": None,
        "method": "tasks/get",
        "params": {"id": task_id},
    }).encode("utf-8")
    request = urllib.request.Request(
        endpoint(),
        data=raw,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "A0-Launcher-A2A/1.0",
        },
        method="POST",
    )
    response = urllib.request.urlopen(request, timeout=timeout)
    response_text = response.read(1024 * 1024).decode("utf-8", errors="replace")
    status = int(getattr(response, "status", response.getcode()))
    parsed = json.loads(response_text)
    return status, response_text, parsed

deadline = time.time() + (wait_ms / 1000.0)
last_status = None
last_text = ""
last_json = None
context_id = ""
state = "submitted"
assistant_text = ""

while True:
    try:
        last_status, last_text, last_json = post_task_get()
    except urllib.error.HTTPError as exc:
        body = exc.read(65536).decode("utf-8", errors="replace")
        parsed = None
        try:
            maybe = json.loads(body)
            if isinstance(maybe, dict):
                parsed = maybe
        except Exception:
            pass
        emit(False, int(exc.code), response_json=parsed, error=body or str(exc))
        break
    except Exception:
        if time.time() >= deadline:
            emit(True, last_status, context_id, state, assistant_text, last_text, last_json, "", True)
            break
        time.sleep(poll_ms / 1000.0)
        continue

    result = last_json.get("result") if isinstance(last_json, dict) else None
    if isinstance(result, dict):
        context_id = result.get("contextId") or result.get("context_id") or context_id
        state = (result.get("status") or {}).get("state") if isinstance(result.get("status"), dict) else state
        assistant_text = extract_assistant_text(last_json)
        if state in ("completed", "failed", "canceled"):
            emit(state == "completed", last_status, context_id, state, assistant_text, last_text, last_json, "" if state == "completed" else f"A2A task {state}")
            break

    if time.time() >= deadline:
        emit(True, last_status, context_id, state or "submitted", assistant_text, last_text, last_json, "", True)
        break
    time.sleep(poll_ms / 1000.0)
PY
`;

module.exports = { HTTP_PROBE_SCRIPT, A2A_MESSAGE_SCRIPT, A2A_TASK_POLL_SCRIPT };
