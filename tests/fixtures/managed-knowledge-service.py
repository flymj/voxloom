"""External, offline KnowLoom fixture; never imported or launched by VoxLoom.

Only process provenance/offline guards are injected. HTTP handlers, stores,
normalization, detached job execution, publication and MCP queries are real.
The interpreter supplies dependencies, but every KnowLoom process imports the
explicit candidate checkout, not its installed editable package.
"""
from __future__ import annotations

import atexit
import ipaddress
import json
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import threading
import zipfile

sys.dont_write_bytecode = True
MODE, CANDIDATE, ROOT, *ARGS = sys.argv[1:]
CANDIDATE = str(Path(CANDIDATE).resolve())
ROOT = Path(ROOT).resolve()
FIXTURE = str(Path(__file__).resolve())
sys.path.insert(0, CANDIDATE)
import knowloom

assert Path(knowloom.__file__).resolve() == Path(CANDIDATE) / "knowloom/__init__.py"
assert ROOT.is_dir() and ROOT.name.startswith("voxloom-managed-e2e-")
assert not ROOT.is_relative_to(Path(CANDIDATE))
# Inherit -B in the isolated children too, despite the supervisor's env allowlist.
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"


def audit(event, args):
    # Fail closed even if a future minimal_fts implementation tries a provider.
    if event in {"socket.connect", "socket.getaddrinfo"}:
        address = args[1] if event == "socket.connect" else args[0]
        host = address[0] if isinstance(address, tuple) else address
        if isinstance(host, str) and host.startswith("/"):
            return  # Unix domain socket
        if host == "localhost":
            return
        try:
            if ipaddress.ip_address(host).is_loopback:
                return
        except ValueError:
            pass
        raise RuntimeError("Offline fixture forbids non-loopback networking")


sys.addaudithook(audit)


def process_identity(pid):
    result = subprocess.run(
        ["/bin/ps", "-ww", "-p", str(pid), "-o", "pgid=", "-o", "lstart=", "-o", "command="],
        capture_output=True, text=True, timeout=1,
        env={"LC_ALL": "C", "PATH": "/usr/bin:/bin"},
    )
    return result.stdout.strip() if result.returncode == 0 else None


def record(**values):
    row = {"mode": MODE, "pid": os.getpid(), "candidate": CANDIDATE, "root": str(ROOT), **values}
    # One append/write per bounded record; no credentials, source bodies or URLs.
    with (ROOT / "processes.jsonl").open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(row, separators=(",", ":")) + "\n")


record(event="import", identity=process_identity(os.getpid()))


def invocation(mode):
    return [sys.executable, "-B", FIXTURE, mode, CANDIDATE, str(ROOT)]


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=2)


if MODE == "worker":
    # Exactly the module JobLauncher normally runs, with the candidate pinned.
    sys.argv = ["knowloom.core.jobs.worker", *ARGS]
    runpy.run_module("knowloom.core.jobs.worker", run_name="__main__")
elif MODE == "child":
    import types
    import knowloom.core.jobs.launcher as launcher
    from knowloom.core.query import QueryPipelineRunner

    workers = []
    real_spawn = subprocess.Popen

    def spawn_job(command, **kwargs):
        assert command[:3] == [sys.executable, "-m", "knowloom.core.jobs.worker"]
        assert kwargs["start_new_session"] is True and kwargs["shell"] is False
        process = real_spawn([*invocation("worker"), *command[3:]], **kwargs)
        workers.append(process)
        record(event="spawn", kind="worker", child_pid=process.pid,
               child_identity=process_identity(process.pid))
        return process

    # Replace only the launcher's process port, not submission/acknowledgement.
    launcher.subprocess = types.SimpleNamespace(
        Popen=spawn_job, DEVNULL=subprocess.DEVNULL, STDOUT=subprocess.STDOUT
    )
    real_run = QueryPipelineRunner.run

    def observed_run(self, *args, **kwargs):
        ctx = real_run(self, *args, **kwargs)
        result = ctx.get("query.result") or {}
        record(event="query", retrieval_only=kwargs.get("retrieval_only", False),
               llm_calls=ctx.llm_calls_used, snapshot_id=getattr(ctx, "snapshot_id", None),
               hits=result.get("hit_count", len(result.get("references") or [])))
        return ctx

    QueryPipelineRunner.run = observed_run
    sys.argv = ["knowloom", *ARGS]
    try:
        from knowloom.cli import cli
        cli()
    finally:
        for worker in workers:
            stop(worker)
        record(event="closed")
elif MODE == "supervisor":
    from knowloom.core.supervise import runtime
    from knowloom.core.supervise.http import serve_supervisor

    # Random supervisor secret arrives through stdin, never argv/output/files.
    config = json.loads(sys.stdin.readline())
    runtime.knowloom_invocation = lambda: invocation("child")
    supervisor = runtime.TenantSupervisor(ROOT / "platform", wait_timeout=12)
    server = serve_supervisor(supervisor, token=config.pop("token"), port=0)
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    closed = False

    def cleanup():
        global closed
        if closed:
            return
        closed = True
        if server_thread.is_alive():
            server.shutdown()
        server.server_close()
        supervisor.close()
        if server_thread.ident is not None:
            server_thread.join(timeout=3)
        record(event="closed")

    atexit.register(cleanup)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    signal.signal(signal.SIGINT, lambda *_: sys.exit(0))
    # Deterministic tiny originals, including a multi-chunk MD and nested ZIP.
    files = ROOT / "files"
    files.mkdir(exist_ok=True)
    for word in ("orionamber", "vegaindigo", "lyrasilver"):
        folder = files / word
        folder.mkdir(exist_ok=True)
        (folder / "notes.md").write_text(
            f"# Synthetic manual\n\n{word} calibration setting is 731.\n\n"
            + "Offline padding without private data.\n" * 1820,
            encoding="utf-8",
        )
        with zipfile.ZipFile(folder / "bundle.zip", "w") as archive:
            info = zipfile.ZipInfo("nested/reference.md", (2020, 1, 1, 0, 0, 0))
            archive.writestr(info, f"# Nested reference\n\n{word}zip nested valve setting is 947.\n")
    server_thread.start()
    print(json.dumps({"port": server.server_address[1], "candidate": CANDIDATE}), flush=True)
    try:
        # EOF is the normal shutdown protocol. No blind sleep/poll loop.
        for line in sys.stdin:
            if json.loads(line).get("op") == "stop":
                break
    finally:
        cleanup()
else:
    raise RuntimeError("Unknown fixture mode")
