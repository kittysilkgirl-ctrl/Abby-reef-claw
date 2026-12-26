#!/usr/bin/env python3
"""One-command OAuth2 drive.file Bootstrap & Folder Pinning Helper (D-058).

Mints a least-privilege https://www.googleapis.com/auth/drive.file refresh token
on your ThinkPad, creates (or reuses) top-level folder 'Abby Reef — Assets' so
it is owned by this exact OAuth client ID, pins ABBY_DRIVE_ROOT_FOLDER_ID, and
optionally pushes the 4 env vars (0600) straight to claw-vm:/etc/abby-reef/.env.

Usage:
  python3 python/bootstrap_drive_oauth.py --client-secrets ~/Downloads/client_secret.json --push-claw-vm
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import http.server
import json
import os
import secrets
import subprocess
import sys
import urllib.parse
import urllib.request
import webbrowser

DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file"
DEFAULT_FOLDER_NAME = "Abby Reef — Assets"


def load_desktop_client_credentials(json_path: str) -> tuple[str, str]:
    with open(os.path.expanduser(json_path), "r", encoding="utf-8") as fh:
        raw = json.loads(fh.read())
    block = raw.get("installed") or raw.get("web") or raw
    cid = str(block.get("client_id") or "").strip()
    csec = str(block.get("client_secret") or "").strip()
    if not cid or not csec:
        raise ValueError("client_id / client_secret missing from JSON file (download Desktop OAuth client JSON).")
    return cid, csec


def run_loopback_oauth(client_id: str, client_secret: str) -> dict[str, str]:
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
    state_expected = secrets.token_urlsafe(24)
    captured: dict[str, str] = {}

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            captured["code"] = (qs.get("code") or [""])[0]
            captured["state"] = (qs.get("state") or [""])[0]
            captured["error"] = (qs.get("error") or [""])[0]
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            self.wfile.write(b"Abby Reef drive.file OAuth complete. You can close this tab.\n")

        def log_message(self, fmt: str, *args: object) -> None:
            return

    srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    redirect_uri = f"http://127.0.0.1:{port}/callback"

    auth_qs = urllib.parse.urlencode({
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": DRIVE_FILE_SCOPE,
        "access_type": "offline",
        "prompt": "consent",
        "state": state_expected,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
    })
    auth_url = f"https://accounts.google.com/o/oauth2/v2/auth?{auth_qs}"
    print(f"\nOpening browser for least-privilege drive.file consent:\n  {auth_url}\n")
    try:
        webbrowser.open(auth_url)
    except Exception:
        pass

    srv.handle_request()
    srv.server_close()

    if captured.get("error"):
        raise RuntimeError(f"OAuth denied: {captured['error']}")
    if captured.get("state") != state_expected or not captured.get("code"):
        raise RuntimeError("OAuth state mismatch or missing authorization code.")

    token_form = urllib.parse.urlencode({
        "client_id": client_id,
        "client_secret": client_secret,
        "code": captured["code"],
        "code_verifier": verifier,
        "grant_type": "authorization_code",
        "redirect_uri": redirect_uri,
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://oauth2.googleapis.com/token",
        data=token_form,
        method="POST",
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        tok_data = json.loads(resp.read().decode("utf-8"))
    if not tok_data.get("refresh_token"):
        raise RuntimeError("No refresh_token returned — revoke prior consent or ensure prompt=consent.")
    return tok_data


def bootstrap_root_folder(access_token: str, folder_name: str) -> str:
    escaped = folder_name.replace("\\", "\\\\").replace("'", "\\'")
    q = f"mimeType = 'application/vnd.google-apps.folder' and trashed = false and 'root' in parents and name = '{escaped}'"
    list_url = "https://www.googleapis.com/drive/v3/files?pageSize=2&fields=files(id,name)&q=" + urllib.parse.quote(q)
    req = urllib.request.Request(list_url, headers={"Authorization": f"Bearer {access_token}"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        files = json.loads(resp.read().decode("utf-8")).get("files") or []
    if files and files[0].get("id"):
        return str(files[0]["id"])

    create_req = urllib.request.Request(
        "https://www.googleapis.com/drive/v3/files?fields=id,name",
        data=json.dumps({
            "name": folder_name,
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["root"],
        }).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": f"Bearer {access_token}",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(create_req, timeout=30) as resp:
        created = json.loads(resp.read().decode("utf-8"))
    return str(created["id"])


def push_env_to_claw_vm(env_map: dict[str, str]) -> None:
    project = subprocess.check_output(["gcloud", "config", "get-value", "project"], text=True).strip() or "heroic-grove-515423-t1"
    if project == "(unset)":
        project = "heroic-grove-515423-t1"
    zone_out = subprocess.check_output(
        ["gcloud", "compute", "instances", "list", f"--project={project}", "--filter=name=claw-vm", "--format=value(zone)"],
        text=True,
    ).strip().splitlines()
    zone = zone_out[0].split("/")[-1]
    payload_b64 = base64.b64encode(json.dumps(env_map).encode("utf-8")).decode("ascii")

    remote_py = f"""
import base64, json, os, subprocess
updates = json.loads(base64.b64decode("{payload_b64}").decode("utf-8"))
os.makedirs("/etc/abby-reef", mode=0o700, exist_ok=True)
env_path = "/etc/abby-reef/.env"
lines = open(env_path, "r", encoding="utf-8").read().splitlines() if os.path.isfile(env_path) else []
kept = [ln for ln in lines if not any(ln.strip().startswith(k + "=") or ln.strip().startswith("export " + k + "=") for k in updates)]
for k, v in updates.items():
    kept.append(f"{{k}}={{v}}")
with open(env_path, "w", encoding="utf-8") as fh:
    fh.write("\\n".join(kept) + "\\n")
os.chmod(env_path, 0o600)
with open("/etc/abby-reef/drive-root-folder.id", "w", encoding="utf-8") as idf:
    idf.write(updates["ABBY_DRIVE_ROOT_FOLDER_ID"] + "\\n")
os.chmod("/etc/abby-reef/drive-root-folder.id", 0o600)
subprocess.run(["systemctl", "restart", "abby-edge"], check=True)
"""
    subprocess.run(
        ["gcloud", "compute", "ssh", "-q", "claw-vm", f"--project={project}", f"--zone={zone}", "--tunnel-through-iap", "--command=sudo python3 -"],
        input=remote_py,
        text=True,
        check=True,
    )


def main() -> int:
    ap = argparse.ArgumentParser(description="Bootstrap jailed drive.file OAuth2 credentials for Abby Reef (D-058)")
    ap.add_argument("--client-secrets", required=True, help="Path to Google Cloud Desktop OAuth client_secret.json")
    ap.add_argument("--folder-name", default=DEFAULT_FOLDER_NAME, help="Jailed root folder name in Google Drive")
    ap.add_argument("--push-claw-vm", action="store_true", help="Write 0600 env vars to claw-vm and restart abby-edge")
    args = ap.parse_args()

    cid, csec = load_desktop_client_credentials(args.client_secrets)
    tok = run_loopback_oauth(cid, csec)
    folder_id = bootstrap_root_folder(tok["access_token"], args.folder_name)

    print(f"Pinned jailed Drive folder: {args.folder_name}")
    print(f"  Folder URL: https://drive.google.com/drive/folders/{folder_id}")

    if args.push_claw_vm:
        push_env_to_claw_vm({
            "ABBY_DRIVE_CLIENT_ID": cid,
            "ABBY_DRIVE_CLIENT_SECRET": csec,
            "ABBY_DRIVE_REFRESH_TOKEN": tok["refresh_token"],
            "ABBY_DRIVE_ROOT_FOLDER_ID": folder_id,
        })
        print("Installed drive.file credentials (0600) on claw-vm and restarted abby-edge.")
    else:
        print("Re-run with --push-claw-vm (or copy keys to claw-vm:/etc/abby-reef/.env) to activate on claw-vm.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
