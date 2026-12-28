#!/usr/bin/env python3
"""D-083 mutual-exclusion mode controller for colab-qwen-g4.

Hosts qwen4-35b-a3b and HemmingwayAI/Hemmingway-1.5 on one 96 GB card.
Never allows both vLLM processes in VRAM at the same time.
Never logs bearer tokens or API keys.
"""
from __future__ import annotations

import fcntl
import json
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

LOCK = threading.Lock()
STATE_LOCK = threading.Lock()

ACTIVE_MODE = "stopped"
SWITCHING = False
VLLM_PROC = None
LAST_ERROR = ""


def env(name: str, default: str = "") -> str:
    return str(os.environ.get(name, default) or default)


def env_flag(name: str, default: bool) -> bool:
    raw = env(name, "true" if default else "false").strip().lower()
    if raw in ("0", "false", "no", "off"):
        return False
    if raw in ("1", "true", "yes", "on"):
        return True
    return default


def log(msg: str) -> None:
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


def daemon_token() -> str:
    return env("QWEN_MODE_DAEMON_TOKEN") or env("GPU_MODE_DAEMON_TOKEN")


def mock_mode() -> bool:
    return env_flag("QWEN_MODE_MOCK", False)


def qwen_port() -> int:
    return int(env("QWEN_VLLM_PORT", "8000") or "8000")


def hemmingway_port() -> int:
    return int(env("HEMMINGWAY_VLLM_PORT", "8001") or "8001")


def health_timeout() -> int:
    return int(env("QWEN_HEALTH_TIMEOUT_SEC", "600") or "600")


def vram_timeout() -> int:
    return int(env("QWEN_VRAM_RELEASE_TIMEOUT_SEC", "90") or "90")


def model_dir(kind: str) -> Path:
    if kind == "hemmingway":
        return Path(env("HEMMINGWAY_MODEL_DIR", "/content/models/hemmingway-1.5"))
    return Path(env("QWEN_MODEL_DIR", "/content/models/qwen4-35b-a3b"))


def hf_id(kind: str) -> str:
    if kind == "hemmingway":
        return env("HEMMINGWAY_HF_MODEL", "HemmingwayAI/Hemmingway-1.5")
    return env("QWEN_HF_MODEL") or env("QWEN_MODEL_NAME", "qwen4-35b-a3b")


def served_name(kind: str) -> str:
    if kind == "hemmingway":
        return env("HEMMINGWAY_SERVED_MODEL", "hemmingway-1.5")
    return env("QWEN_MODEL_NAME", "qwen4-35b-a3b")


def port_for(kind: str) -> int:
    return hemmingway_port() if kind == "hemmingway" else qwen_port()


def gcs_uri(kind: str) -> str:
    if kind == "hemmingway":
        return env("HEMMINGWAY_GCS_URI")
    return env("QWEN_GCS_URI")


def command_exists(name: str) -> bool:
    from shutil import which
    return which(name) is not None


def gcs_ready() -> bool:
    if command_exists("gcloud"):
        try:
            out = subprocess.check_output(
                ["gcloud", "auth", "list", "--filter=status:ACTIVE", "--format=value(account)"],
                stderr=subprocess.DEVNULL,
                timeout=20,
            )
            if out.decode("utf-8", "replace").strip():
                return True
        except Exception:
            pass
    if command_exists("gsutil"):
        try:
            subprocess.check_call(
                ["gsutil", "ls"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=20,
            )
            return True
        except Exception:
            return False
    return False


def pull_from_gcs(uri: str, dest: Path) -> bool:
    dest.mkdir(parents=True, exist_ok=True)
    src = uri.rstrip("/") + "/"
    try:
        if command_exists("gcloud"):
            subprocess.check_call(["gcloud", "storage", "cp", "-r", src + "*", str(dest)])
            return True
        if command_exists("gsutil"):
            subprocess.check_call(["gsutil", "-m", "cp", "-r", src + "*", str(dest)])
            return True
    except Exception as exc:
        log("GCS weight pull failed; falling back to Hugging Face: " + str(exc))
    return False


def hf_transfer_available() -> bool:
    try:
        import hf_transfer  # noqa: F401
        return True
    except Exception:
        return False


def pull_from_hf(model_id: str, dest: Path) -> bool:
    dest.mkdir(parents=True, exist_ok=True)
    env_copy = os.environ.copy()
    if hf_transfer_available():
        env_copy["HF_HUB_ENABLE_HF_TRANSFER"] = "1"
    try:
        if command_exists("huggingface-cli"):
            subprocess.check_call(
                ["huggingface-cli", "download", model_id, "--local-dir", str(dest)],
                env=env_copy,
            )
            return True
        if command_exists("hf"):
            subprocess.check_call(
                ["hf", "download", model_id, "--local-dir", str(dest)],
                env=env_copy,
            )
            return True
        from huggingface_hub import snapshot_download
        snapshot_download(repo_id=model_id, local_dir=str(dest))
        return True
    except Exception as exc:
        log("Hugging Face weight pull failed: " + str(exc))
        return False


def weights_present(dest: Path) -> bool:
    if not dest.is_dir():
        return False
    for child in dest.iterdir():
        if child.name.startswith("."):
            continue
        return True
    return False


def ensure_weights(kind: str) -> str:
    dest = model_dir(kind)
    if weights_present(dest):
        return str(dest)
    uri = gcs_uri(kind)
    if uri and gcs_ready() and pull_from_gcs(uri, dest) and weights_present(dest):
        log(kind + " weights pulled from private GCS")
        return str(dest)
    if pull_from_hf(hf_id(kind), dest) and weights_present(dest):
        log(kind + " weights pulled from Hugging Face")
        return str(dest)
    return hf_id(kind)


def http_health(port: int) -> bool:
    url = "http://127.0.0.1:%d/health" % port
    try:
        with urllib.request.urlopen(url, timeout=3) as res:
            return int(res.status) == 200
    except Exception:
        return False


def nvidia_used_mib() -> int:
    if not command_exists("nvidia-smi"):
        return 0
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            stderr=subprocess.DEVNULL,
            timeout=8,
        )
        line = out.decode("utf-8", "replace").strip().splitlines()[0]
        return int(float(line.strip()))
    except Exception:
        return -1


def vllm_pids() -> list:
    pids = []
    try:
        out = subprocess.check_output(["ps", "-eo", "pid,cmd"], stderr=subprocess.DEVNULL, timeout=8)
    except Exception:
        return pids
    for line in out.decode("utf-8", "replace").splitlines():
        low = line.lower()
        if "vllm" not in low:
            continue
        if "qwen-mode-daemon" in low:
            continue
        parts = line.strip().split(None, 1)
        if not parts:
            continue
        try:
            pids.append(int(parts[0]))
        except ValueError:
            continue
    return pids


def pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def stop_vllm() -> None:
    global VLLM_PROC
    proc = VLLM_PROC
    pid = proc.pid if proc is not None else 0
    targets = set(vllm_pids())
    if pid:
        targets.add(pid)
    for target in list(targets):
        try:
            os.kill(target, signal.SIGTERM)
        except OSError:
            pass
    deadline = time.time() + vram_timeout()
    while time.time() < deadline:
        alive = [p for p in targets if pid_alive(p)]
        used = nvidia_used_mib()
        others = vllm_pids()
        if not alive and not others and (used < 0 or used < 2048 or not command_exists("nvidia-smi")):
            break
        time.sleep(1)
    leftover = [p for p in set(list(targets) + vllm_pids()) if pid_alive(p)]
    for target in leftover:
        try:
            os.kill(target, signal.SIGKILL)
        except OSError:
            pass
    kill_deadline = time.time() + 15
    while time.time() < kill_deadline and any(pid_alive(p) for p in leftover):
        time.sleep(0.5)
    if proc is not None:
        try:
            proc.wait(timeout=5)
        except Exception:
            pass
    VLLM_PROC = None
    remaining = vllm_pids()
    if remaining:
        raise RuntimeError("vllm_still_running")
    used = nvidia_used_mib()
    if command_exists("nvidia-smi") and used >= 2048:
        raise RuntimeError("gpu_vram_not_released")


def start_vllm(kind: str) -> None:
    global VLLM_PROC
    if vllm_pids():
        raise RuntimeError("vllm_already_occupying_gpu")
    model = ensure_weights(kind) if not mock_mode() else hf_id(kind)
    port = port_for(kind)
    args = [
        "vllm",
        "serve",
        model,
        "--host",
        "0.0.0.0",
        "--port",
        str(port),
        "--served-model-name",
        served_name(kind),
    ]
    if kind == "qwen":
        extra = env("QWEN_VLLM_EXTRA_ARGS", "--enable-prefix-caching")
        if extra:
            args.extend(extra.split())
    else:
        args.extend([
            "--dtype", "bfloat16",
            "--max-model-len", "65536",
            "--gpu-memory-utilization", "0.88",
            "--enable-prefix-caching",
            "--reasoning-parser", "qwen3",
        ])
        api_key = env("HEMMINGWAY_VLLM_API_KEY")
        if api_key:
            args.extend(["--api-key", api_key])
    log_path = env("QWEN_VLLM_LOG", "/tmp/qwen-vllm.log") if kind == "qwen" else env("HEMMINGWAY_VLLM_LOG", "/tmp/hemmingway-vllm.log")
    handle = open(log_path, "ab")
    VLLM_PROC = subprocess.Popen(args, stdout=handle, stderr=handle, start_new_session=True)


def wait_health(kind: str) -> None:
    deadline = time.time() + health_timeout()
    port = port_for(kind)
    while time.time() < deadline:
        if http_health(port):
            return
        time.sleep(2)
    raise RuntimeError(kind + "_health_timeout")


def snapshot() -> dict:
    with STATE_LOCK:
        mode = "switching" if SWITCHING else ACTIVE_MODE
        err = LAST_ERROR
    qwen_ok = False if mock_mode() else http_health(qwen_port())
    hem_ok = False if mock_mode() else http_health(hemmingway_port())
    if mock_mode():
        qwen_ok = mode == "qwen"
        hem_ok = mode == "hemmingway"
    return {
        "ok": True,
        "activeMode": mode,
        "hostname": env("QWEN_TAILSCALE_HOSTNAME", "colab-qwen-g4"),
        "qwenHealthy": bool(qwen_ok),
        "hemmingwayHealthy": bool(hem_ok),
        "healthy": bool(qwen_ok or hem_ok),
        "lastError": err or None,
    }


def switch_mode(target: str) -> dict:
    global ACTIVE_MODE, SWITCHING, LAST_ERROR
    want = str(target or "").strip().lower()
    if want not in ("qwen", "hemmingway"):
        raise ValueError("invalid_mode")
    with LOCK:
        with STATE_LOCK:
            current = ACTIVE_MODE
            SWITCHING = True
            LAST_ERROR = ""
        try:
            if mock_mode():
                if current == want:
                    return snapshot()
                time.sleep(float(env("QWEN_MODE_MOCK_SWITCH_SEC", "0.05") or "0.05"))
                with STATE_LOCK:
                    ACTIVE_MODE = want
                return snapshot()
            if current == want and http_health(port_for(want)) and len(vllm_pids()) <= 1:
                return snapshot()
            if current != "stopped" or vllm_pids() or VLLM_PROC is not None:
                stop_vllm()
            if vllm_pids():
                raise RuntimeError("vllm_still_occupying_vram")
            start_vllm(want)
            wait_health(want)
            if len(vllm_pids()) > 1:
                stop_vllm()
                raise RuntimeError("mutual_exclusion_violated")
            with STATE_LOCK:
                ACTIVE_MODE = want
            return snapshot()
        except Exception as exc:
            with STATE_LOCK:
                LAST_ERROR = str(exc)
            raise
        finally:
            with STATE_LOCK:
                SWITCHING = False


def authorised(handler: BaseHTTPRequestHandler) -> bool:
    token = daemon_token()
    if not token:
        return True
    header = handler.headers.get("Authorization") or ""
    return header == ("Bearer " + token)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:
        return

    def _send(self, status: int, body: dict) -> None:
        raw = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/health":
            snap = snapshot()
            ready = bool(snap.get("healthy")) and snap.get("activeMode") in ("qwen", "hemmingway")
            self._send(200 if ready else 503, snap)
            return
        if path == "/mode":
            if not authorised(self):
                self._send(401, {"ok": False, "error": "unauthorized"})
                return
            self._send(200, snapshot())
            return
        self._send(404, {"ok": False, "error": "not_found"})

    def do_POST(self) -> None:
        path = self.path.split("?", 1)[0]
        if path != "/mode":
            self._send(404, {"ok": False, "error": "not_found"})
            return
        if not authorised(self):
            self._send(401, {"ok": False, "error": "unauthorized"})
            return
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            parsed = json.loads(raw.decode("utf-8") or "{}")
        except Exception:
            self._send(400, {"ok": False, "error": "invalid_json"})
            return
        mode = str((parsed or {}).get("mode") or "").strip().lower()
        try:
            snap = switch_mode(mode)
            self._send(200, snap)
        except ValueError:
            self._send(400, {"ok": False, "error": "invalid_mode"})
        except Exception as exc:
            self._send(503, {"ok": False, "error": str(exc), "activeMode": snapshot().get("activeMode")})


def acquire_file_lock():
    lock_path = env("QWEN_MODE_LOCK_FILE", "/tmp/qwen-mode-daemon.lock")
    handle = open(lock_path, "a+")
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("another qwen mode daemon already holds the lock")
        sys.exit(1)
    handle.seek(0)
    handle.truncate()
    handle.write(str(os.getpid()))
    handle.flush()
    return handle


def main() -> None:
    lock_handle = acquire_file_lock()
    initial = env("QWEN_INITIAL_MODE", "qwen").strip().lower()
    if initial not in ("qwen", "hemmingway"):
        initial = "qwen"
    host = env("QWEN_MODE_DAEMON_HOST", "0.0.0.0")
    port = int(env("QWEN_MODE_DAEMON_PORT", "8792") or "8792")
    server = ThreadingHTTPServer((host, port), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    log("qwen mode daemon listening on port %d" % port)
    try:
        switch_mode(initial)
    except Exception as exc:
        log("initial mode failed: " + str(exc))
        if not mock_mode():
            raise
    while True:
        time.sleep(3600)
    lock_handle.close()


if __name__ == "__main__":
    main()
