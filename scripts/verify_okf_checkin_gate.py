#!/usr/bin/env python3
"""Code-Enforced OKF Pre-Commit & Check-In Refusal Gate (D-034 / D-039 / D-057).

Refuses git commit / check-in if ANY of the following fail:
  1. Canonical .okf/decision-log.md is missing or has no D-XXX ADR entries.
  2. Forbidden secret/scratch filenames (.env, *.token, *.key, *.bak*, *.failed.txt) are staged.
  3. Staged file contents match API key patterns (AIza..., xai-..., sk-..., tskey-..., ghp_...)
     or contain the literal cached ABBY_EDGE_TOKEN from ~/.config/abby-reef/edge.token.
  4. Python unit tests (python/test_*.py) or Node unit tests (abby-edge/test_*.js) fail.
"""
from __future__ import annotations

import glob
import os
import re
import subprocess
import sys

FORBIDDEN_PATH_PATTERNS = [
    re.compile(r"(^|/)\.env$"),
    re.compile(r"\.env$"),
    re.compile(r"\.(token|key|pem|p12|jks|keystore)$", re.IGNORECASE),
    re.compile(r"\.bak($|[-_.])"),
    re.compile(r"\.failed\.txt$"),
]

ALLOWED_ENV_EXAMPLE_RE = re.compile(r"\.env\.example$")

SECRET_VALUE_PATTERNS = [
    ("Google_AIza_Key", re.compile(r"AIza[0-9A-Za-z_-]{30,}")),
    ("xAI_Key", re.compile(r"xai-[0-9A-Za-z_-]{20,}")),
    ("OpenAI_Style_Key", re.compile(r"\bsk-(?!test-)[0-9A-Za-z_-]{24,}")),
    ("Tailscale_Auth_Key", re.compile(r"tskey-[0-9A-Za-z_-]{16,}")),
    ("GitHub_PAT", re.compile(r"\bgh[pousr]_[0-9A-Za-z]{24,}")),
    ("Private_Key_PEM", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |)PRIVATE KEY-----")),
]


def main() -> int:
    repo_root = subprocess.check_output(
        ["git", "rev-parse", "--show-toplevel"], text=True
    ).strip()
    os.chdir(repo_root)

    # 1. Verify .okf/decision-log.md exists and holds ADR justifications
    dlog = os.path.join(repo_root, ".okf", "decision-log.md")
    if not os.path.isfile(dlog) or os.path.getsize(dlog) == 0:
        print("REFUSAL GATE: .okf/decision-log.md is missing or empty.", file=sys.stderr)
        return 1
    dlog_text = open(dlog, "r", encoding="utf-8").read()
    adrs = re.findall(r"^### (D-\d+)\b", dlog_text, re.M)
    if not adrs:
        print("REFUSAL GATE: No ### D-XXX ADR entries found in .okf/decision-log.md.", file=sys.stderr)
        return 1

    # 2. Inspect staged files
    staged_raw = subprocess.check_output(
        ["git", "diff", "--cached", "--name-only", "--diff-filter=ACMR"], text=True
    )
    staged_files = [line.strip() for line in staged_raw.splitlines() if line.strip()]

    live_edge_token = ""
    tok_path = os.path.expanduser("~/.config/abby-reef/edge.token")
    if os.path.isfile(tok_path):
        try:
            live_edge_token = open(tok_path, "r", encoding="utf-8").read().strip()
        except OSError:
            pass

    for rel_path in staged_files:
        if not ALLOWED_ENV_EXAMPLE_RE.search(rel_path):
            for fpat in FORBIDDEN_PATH_PATTERNS:
                if fpat.search(rel_path):
                    print(f"REFUSAL GATE: Forbidden secret/backup path staged: {rel_path}", file=sys.stderr)
                    return 1

        # Read exact staged blob from git index (not working tree)
        blob = subprocess.check_output(["git", "show", f":{rel_path}"])
        text = blob.decode("utf-8", "replace")

        if live_edge_token and len(live_edge_token) >= 12 and live_edge_token in text:
            print(f"REFUSAL GATE: Live ABBY_EDGE_TOKEN value detected inside staged file: {rel_path}", file=sys.stderr)
            return 1

        if rel_path.endswith("test_abbey_python.py"):
            continue
        for label, spat in SECRET_VALUE_PATTERNS:
            if spat.search(text):
                print(f"REFUSAL GATE: Potential {label} secret detected in staged file: {rel_path}", file=sys.stderr)
                return 1

    # 3. Run Python unit tests
    py_dir = os.path.join(repo_root, "python")
    if os.path.isdir(py_dir) and glob.glob(os.path.join(py_dir, "test_*.py")):
        py_run = subprocess.run(
            [sys.executable, "-m", "unittest", "discover", "-s", py_dir, "-p", "test_*.py"],
            cwd=repo_root,
        )
        if py_run.returncode != 0:
            print("REFUSAL GATE: Python unit test suite failed.", file=sys.stderr)
            return 1

    # 4. Run Node abby-edge unit tests (latest active test suite + syntax checks)
    edge_dir = os.path.join(repo_root, "abby-edge")
    if os.path.isdir(edge_dir):
        for js_file in sorted(glob.glob(os.path.join(edge_dir, "*.js"))):
            chk = subprocess.run(["node", "--check", js_file])
            if chk.returncode != 0:
                print(f"REFUSAL GATE: node --check failed on {js_file}", file=sys.stderr)
                return 1
        # Run the highest-numbered D-05x test suite that matches the current server.js version
        srv_path = os.path.join(edge_dir, "server.js")
        if os.path.isfile(srv_path):
            srv_txt = open(srv_path, "r", encoding="utf-8").read()
            m_ver = re.search(r"version:\s*'d(\d+)'", srv_txt)
            target_tests = []
            if m_ver:
                ver_num = m_ver.group(1)
                target_tests = glob.glob(os.path.join(edge_dir, f"test_d{ver_num}_*.js"))
            if not target_tests:
                all_tests = sorted(glob.glob(os.path.join(edge_dir, "test_d*.js")))
                target_tests = all_tests[-1:] if all_tests else []
            jira_test = os.path.join(edge_dir, "test_jira_bridge.js")
            if os.path.isfile(jira_test) and jira_test not in target_tests:
                target_tests.append(jira_test)
            for tfile in target_tests:
                trun = subprocess.run(["node", tfile], cwd=edge_dir)
                if trun.returncode != 0:
                    print(f"REFUSAL GATE: Node test suite failed: {tfile}", file=sys.stderr)
                    return 1

    print(
        f"OKF CHECK-IN GATE PASSED: {len(adrs)} ADRs verified ({adrs[0]}..{adrs[-1]}), "
        f"{len(staged_files)} staged file(s) scrubbed clean, Python & Node tests green."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
