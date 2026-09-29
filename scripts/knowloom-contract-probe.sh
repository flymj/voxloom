#!/usr/bin/env bash
# KnowLoom contract preflight for deploys.
#
# VoxLoom's per-Run knowledge scope hard-fails every run whose captured KB set
# cannot be served, and the failure surfaces to the user only as a generic
# "this turn did not finish" card. The historical cause was version skew: an
# upstream KnowLoom that ignores `response_format: "json"` on `list_kbs` and
# answers with a markdown table, which the scope proxy cannot parse.
#
# This probe makes that skew a deploy-time error instead of a silent
# production outage.
#
# usage: knowloom-contract-probe.sh <voxloom-data-dir> [override-url]
#
# exit 0  contract satisfied, or no managed knowledge is bound (nothing to serve)
# exit 2  managed knowledge is bound but no KnowLoom endpoint is configured
# exit 3  endpoint reachable but the structured-catalog contract is violated
# exit 4  endpoint configured but unreachable / protocol error
set -uo pipefail

DATA_DIR="${1:?usage: knowloom-contract-probe.sh <voxloom-data-dir> [override-url]}"
OVERRIDE_URL="${2:-}"

resolve_endpoint() {
  if [ -n "$OVERRIDE_URL" ]; then printf '%s' "$OVERRIDE_URL"; return 0; fi
  python3 - "$DATA_DIR" <<'PY'
import json, os, sys
root = sys.argv[1]
url = ""
try:
    settings = json.load(open(os.path.join(root, "settings.json"), encoding="utf-8"))
    url = str(settings.get("knowloomMcpUrl", "") or "").strip()
except Exception:
    url = ""
if not url:
    try:
        payload = json.load(open(os.path.join(root, "knowloom", "endpoint.json"), encoding="utf-8"))
        if payload.get("schema") == "voxloom.knowloom.endpoint.v1":
            url = str(payload.get("url", "") or "").strip()
    except Exception:
        url = ""
print(url)
PY
}

managed_knowledge_bound() {
  python3 - "$DATA_DIR" <<'PY'
import json, os, sqlite3, sys
root = sys.argv[1]
bound = False
# Captured scopes prove a run actually requested KBs through the new path.
scope_db = os.path.join(root, "run-knowledge-scopes.sqlite3")
if os.path.exists(scope_db):
    db = sqlite3.connect("file:%s?mode=ro" % scope_db, uri=True)
    for (capture,) in db.execute("select capture_json from run_knowledge_scopes"):
        try:
            if json.loads(capture).get("kbIds"):
                bound = True
        except Exception:
            pass
    db.close()
# Registry bindings are the configured source of truth, independent of history.
registry = os.path.join(root, "registry.sqlite")
if not bound and os.path.exists(registry):
    db = sqlite3.connect("file:%s?mode=ro" % registry, uri=True)
    tables = {r[0] for r in db.execute("select name from sqlite_master where type='table'")}
    candidates = [
        "select 1 from installations where knowledge_json is not null and knowledge_json not in ('', '[]', '{}') limit 1",
    ]
    if "installation_repository_bindings" in tables:
        candidates.append("select 1 from installation_repository_bindings limit 1")
    for query in candidates:
        try:
            if db.execute(query).fetchone():
                bound = True
                break
        except sqlite3.OperationalError:
            continue
    db.close()
print("yes" if bound else "no")
PY
}

URL="$(resolve_endpoint)"
BOUND="$(managed_knowledge_bound)"

if [ -z "$URL" ]; then
  if [ "$BOUND" = yes ]; then
    echo "[knowloom-probe] FAIL: managed knowledge is bound but no KnowLoom endpoint is configured" >&2
    echo "[knowloom-probe]   expected settings.json knowloomMcpUrl or <data-dir>/knowloom/endpoint.json" >&2
    exit 2
  fi
  echo "[knowloom-probe] skip: no KnowLoom endpoint configured and no managed knowledge bound"
  exit 0
fi

PROBE_OUT="$(python3 - "$URL" <<'PY'
import json, sys, urllib.request

url = sys.argv[1]
if not url.endswith("/"):
    url += "/"

def rpc(method, params, session=None):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    if session:
        headers["mcp-session-id"] = session
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    with urllib.request.urlopen(request, timeout=30) as response:
        session_id = response.headers.get("mcp-session-id")
        raw = response.read().decode("utf-8", "replace")
    if raw.startswith("event:") or "data:" in raw:
        chunks = [line[5:].strip() for line in raw.splitlines() if line.startswith("data:")]
        raw = chunks[-1] if chunks else raw
    return json.loads(raw), session_id

try:
    _, session = rpc("initialize", {
        "protocolVersion": "2025-03-26",
        "capabilities": {},
        "clientInfo": {"name": "voxloom-deploy-contract-probe", "version": "1"},
    })
    payload, _ = rpc("tools/call", {
        "name": "list_kbs",
        "arguments": {"response_format": "json"},
    }, session)
except Exception as error:
    print("UNREACHABLE %s" % error)
    raise SystemExit(0)

if payload.get("error"):
    print("PROTOCOL_ERROR %s" % json.dumps(payload["error"], ensure_ascii=False)[:400])
    raise SystemExit(0)
text = "".join(
    item.get("text", "")
    for item in (payload.get("result") or {}).get("content", [])
    if item.get("type") == "text"
)
try:
    catalog = json.loads(text)
except Exception:
    print("NOT_JSON %s" % text[:300].replace("\n", " "))
    raise SystemExit(0)
if not isinstance(catalog, dict) or catalog.get("schema") != "knowloom.kb-list.v1":
    print("BAD_SCHEMA %s" % str(catalog.get("schema"))[:120])
    raise SystemExit(0)
if catalog.get("status") != "completed":
    print("BAD_STATUS %s" % str(catalog.get("status"))[:120])
    raise SystemExit(0)
print("OK %d" % len(catalog.get("knowledge_bases", [])))
PY
)"
PROBE_STATUS=$?
if [ "$PROBE_STATUS" -ne 0 ]; then
  echo "[knowloom-probe] FAIL: probe crashed: $PROBE_OUT" >&2
  exit 4
fi

case "$PROBE_OUT" in
  OK\ *)
    echo "[knowloom-probe] pass: ${URL} serves knowloom.kb-list.v1 (${PROBE_OUT#OK })"
    exit 0
    ;;
  NOT_JSON\ *)
    echo "[knowloom-probe] FAIL: ${URL} ignores response_format=json and answered non-JSON" >&2
    echo "[knowloom-probe]   head: ${PROBE_OUT#NOT_JSON }" >&2
    echo "[knowloom-probe]   VoxLoom 5410206+ requires the knowloom.kb-list.v1 structured catalog;" >&2
    echo "[knowloom-probe]   upgrade the KnowLoom service before deploying." >&2
    exit 3
    ;;
  BAD_SCHEMA\ *|BAD_STATUS\ *)
    echo "[knowloom-probe] FAIL: ${URL} answered JSON but violated the catalog contract" >&2
    echo "[knowloom-probe]   ${PROBE_OUT}" >&2
    exit 3
    ;;
  *)
    echo "[knowloom-probe] FAIL: ${URL} unreachable or protocol error" >&2
    echo "[knowloom-probe]   ${PROBE_OUT}" >&2
    exit 4
    ;;
esac
