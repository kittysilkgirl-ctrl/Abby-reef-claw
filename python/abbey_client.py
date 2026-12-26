#!/usr/bin/env python3
"""Abby Reef ThinkPad Python CLI & Library Client (D-055 / D-056 / D-057).

Supports:
  - 4-leg parallel fan-out (/abby-edge/fanout)
  - 3-stage gated CR coding workflow (/abby-edge/workflow/cr)
  - Safe --out artifact persistence (writes runnable code on PASSED, and
    FILE.failed.txt on STEP_FAILED so prose never clobbers source files).
"""
from __future__ import annotations

import dataclasses
import json
import os
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Optional

DEFAULT_BASE_URL = "https://claw.codebabe.dev/abby-edge"
DEFAULT_TOKEN_FILE = os.path.expanduser("~/.config/abby-reef/edge.token")


@dataclasses.dataclass(frozen=True)
class ParsedCliArgs:
    cr_mode: bool = False
    cr_arg: Optional[str] = None
    req_arg: Optional[str] = None
    out_path: Optional[str] = None
    repair_mode: bool = False
    no_browser: bool = False
    as_json: bool = False
    max_tokens: Optional[int] = None
    qwen_max_tokens: Optional[int] = None
    query: str = ""


def load_text_or_file(val: Optional[str]) -> str:
    s = str(val or "").strip()
    if not s:
        return ""
    if s.startswith("@") and len(s) > 1:
        path = os.path.expanduser(s[1:])
        if not os.path.isfile(path):
            raise FileNotFoundError(f"File not found: {path}")
        with open(path, "r", encoding="utf-8") as fh:
            return fh.read().strip()
    expanded = os.path.expanduser(s)
    if "\n" not in s and len(s) < 4096 and os.path.isfile(expanded):
        with open(expanded, "r", encoding="utf-8") as fh:
            return fh.read().strip()
    return s


def parse_cli_args(raw_args: list[str]) -> ParsedCliArgs:
    cr_mode = False
    cr_arg: Optional[str] = None
    req_arg: Optional[str] = None
    out_path: Optional[str] = None
    repair_mode = False
    no_browser = False
    as_json = False
    max_tokens: Optional[int] = None
    qwen_max_tokens: Optional[int] = None
    words: list[str] = []

    i = 0
    while i < len(raw_args):
        a = raw_args[i]
        if a == "--cr":
            cr_mode = True
            if i + 1 < len(raw_args) and not raw_args[i + 1].startswith("--"):
                cr_arg = raw_args[i + 1]
                i += 1
        elif a.startswith("--cr="):
            cr_mode = True
            cr_arg = a.split("=", 1)[1]
        elif a in ("--req", "--requirement"):
            if i + 1 >= len(raw_args):
                raise ValueError("--req requires text or a file path")
            req_arg = raw_args[i + 1]
            i += 1
        elif a.startswith("--req=") or a.startswith("--requirement="):
            req_arg = a.split("=", 1)[1]
        elif a == "--out":
            if i + 1 >= len(raw_args):
                raise ValueError("--out requires an output file path")
            out_path = os.path.expanduser(raw_args[i + 1])
            i += 1
        elif a.startswith("--out="):
            out_path = os.path.expanduser(a.split("=", 1)[1])
        elif a == "--repair":
            repair_mode = True
        elif a == "--no-browser":
            no_browser = True
        elif a == "--json":
            as_json = True
        elif a == "--qwen-max-tokens":
            if i + 1 >= len(raw_args):
                raise ValueError("--qwen-max-tokens requires an integer value")
            qwen_max_tokens = int(raw_args[i + 1])
            i += 1
        elif a.startswith("--qwen-max-tokens="):
            qwen_max_tokens = int(a.split("=", 1)[1])
        elif a == "--max-tokens":
            if i + 1 >= len(raw_args):
                raise ValueError("--max-tokens requires an integer value")
            max_tokens = int(raw_args[i + 1])
            i += 1
        elif a.startswith("--max-tokens="):
            max_tokens = int(a.split("=", 1)[1])
        else:
            words.append(a)
        i += 1

    if cr_mode:
        if cr_arg is None and words:
            cr_arg = words.pop(0)
        if req_arg is None and words:
            req_arg = " ".join(words).strip()

    return ParsedCliArgs(
        cr_mode=cr_mode,
        cr_arg=cr_arg,
        req_arg=req_arg,
        out_path=out_path,
        repair_mode=repair_mode,
        no_browser=no_browser,
        as_json=as_json,
        max_tokens=max_tokens,
        qwen_max_tokens=qwen_max_tokens,
        query=" ".join(words).strip(),
    )


def persist_workflow_output(out_path: str, passed: bool, code_artifact: str, failure_dossier: str) -> str:
    """Write runnable code to out_path on PASSED; write failure dossier to .failed.txt on STEP_FAILED."""
    if passed:
        with open(out_path, "w", encoding="utf-8") as fh:
            fh.write(code_artifact + "\n")
        return out_path

    fail_out = out_path if out_path.endswith(".failed.txt") else (out_path + ".failed.txt")
    with open(fail_out, "w", encoding="utf-8") as fh:
        fh.write(failure_dossier + "\n")

    if fail_out != out_path and os.path.isfile(out_path):
        try:
            with open(out_path, "r", encoding="utf-8", errors="replace") as existing:
                head = existing.read(64)
            if head.startswith("WORKFLOW STATUS: STEP_FAILED"):
                os.remove(out_path)
        except OSError:
            pass
    return fail_out


def post_edge_json(url: str, token: str, payload: dict[str, Any], timeout_sec: int) -> tuple[int, str]:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "User-Agent": "abbey-python-client/1.5-d057",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")


def run_cli(argv: list[str]) -> int:
    token_file = os.environ.get("ABBEY_TOKEN_FILE", DEFAULT_TOKEN_FILE)
    base_url = os.environ.get("ABBEY_BASE_URL", DEFAULT_BASE_URL).rstrip("/")
    if not os.path.isfile(token_file):
        print(f"Error: token file missing at {token_file}", file=sys.stderr)
        return 1
    with open(token_file, "r", encoding="utf-8") as tf:
        token = tf.read().strip()

    try:
        args = parse_cli_args(argv)
    except ValueError as err:
        print(f"Error: {err}", file=sys.stderr)
        return 1

    if args.cr_mode:
        try:
            cr_text = load_text_or_file(args.cr_arg)
            req_text = load_text_or_file(args.req_arg)
        except FileNotFoundError as fnf:
            print(f"Error: {fnf}", file=sys.stderr)
            return 1
        if not cr_text or not req_text:
            print('Usage: abbey --cr "<cr-text-or-file>" "<requirement-text-or-file>" [--out FILE] [--repair] [--json]', file=sys.stderr)
            return 1

        wf_body: dict[str, Any] = {
            "correlationId": f"abbey-cr-{int(time.time())}",
            "cr": cr_text,
            "requirement": req_text,
            "repair": args.repair_mode,
        }
        explicit_cap = args.qwen_max_tokens if args.qwen_max_tokens is not None else args.max_tokens
        if explicit_cap is not None:
            wf_body["qwenMaxTokens"] = explicit_cap

        status, raw_body = post_edge_json(
            f"{base_url}/workflow/cr",
            token,
            wf_body,
            timeout_sec=390 if args.repair_mode else 260,
        )
        if status == 401:
            print("HTTP 401 Unauthorized — refresh cached token with: abbey --refresh-token ...", file=sys.stderr)
            return 1
        try:
            data = json.loads(raw_body)
        except json.JSONDecodeError:
            print(f"HTTP {status}: {raw_body}", file=sys.stderr)
            return 1

        if args.as_json or "workflowStatus" not in data:
            print(json.dumps(data, indent=2))
            return 0 if data.get("ok") else 2

        wf_status = data.get("workflowStatus", "UNKNOWN")
        failed_stage = data.get("failedStage")
        reef = data.get("reef", {})
        stage_line = " -> ".join(
            f"{s.get('stage')}[{s.get('status')}:{s.get('durationMs')}ms]"
            for s in data.get("stages", [])
        )
        headline = f"[{data.get('correlationId')}] WORKFLOW {wf_status}"
        if failed_stage:
            headline += f" (failedStage={failed_stage})"
        if data.get("repairUsed"):
            headline += " [1-pass repair used]"
        print(
            f"{headline} | total={data.get('totalDurationMs')}ms | "
            f"qwenTokens={data.get('qwenMaxTokens')} | Reef committed: {reef.get('committed')}"
        )
        if stage_line:
            print(f"Stages: {stage_line}")

        if data.get("ok"):
            print(f"\n=== STAGE 1: AUGMENTED REQUIREMENT ({data.get('deliverableMode')}) ===")
            print(data.get("augmentedRequirement", ""))
            for label, key in (("ACCEPTANCE CRITERIA", "acceptanceCriteria"), ("IMPLEMENTATION TRAPS AVOIDED", "implementationTraps")):
                items = data.get(key) or []
                if items:
                    print(f"\n=== {label} ===")
                    for item in items:
                        print(f"* {item}")
            gate = data.get("gateReview") or {}
            print(f"\n=== STAGE 3: GEMINI GATE VERDICT: {gate.get('verdict')} ===")
            print(gate.get("summary", ""))
            print("\n=== VERIFIED CODE ARTIFACT (QWEN) ===")
            print(data.get("codeArtifact", ""))
            if args.out_path:
                written = persist_workflow_output(args.out_path, True, data.get("codeArtifact", ""), "")
                print(f"\nSaved verified runnable code artifact to: {written}")
            return 0

        dossier = data.get("augmentedFailureReport") or f"Failed: {data.get('failureReason')}"
        print("\n" + dossier)
        if args.out_path:
            written = persist_workflow_output(args.out_path, False, "", dossier)
            print(f"\nSaved STEP_FAILED dossier to: {written} (left {args.out_path} protected)")
        return 2

    if not args.query:
        print("Usage: abbey [--no-browser] [--max-tokens N] [--json] <your question>", file=sys.stderr)
        return 1

    legs = ["qwen", "gemini", "grok"] if args.no_browser else ["qwen", "gemini", "grok", "browser"]
    fan_body: dict[str, Any] = {
        "correlationId": f"abbey-{int(time.time())}",
        "query": args.query,
        "legs": legs,
    }
    if args.max_tokens is not None:
        fan_body["maxTokens"] = args.max_tokens

    status, raw_body = post_edge_json(f"{base_url}/fanout", token, fan_body, timeout_sec=85)
    if status == 401:
        print("HTTP 401 Unauthorized — refresh cached token with: abbey --refresh-token ...", file=sys.stderr)
        return 1
    try:
        data = json.loads(raw_body)
    except json.JSONDecodeError:
        print(f"HTTP {status}: {raw_body}", file=sys.stderr)
        return 1

    if args.as_json or "branches" not in data:
        print(json.dumps(data, indent=2))
        return 0 if status == 200 else 1

    reef = data.get("reef", {})
    mt = data.get("maxTokens", "default")
    print(f"[{data.get('correlationId')}] HTTP {status} | {data.get('totalDurationMs')}ms | maxTokens={mt} | Reef committed: {reef.get('committed')}")
    for b in data.get("branches", []):
        leg = str(b.get("leg", "?")).upper()
        ok = b.get("ok", False)
        state = "OK" if ok else str(b.get("status", "ERR")).upper()
        dur = b.get("durationMs", 0)
        tcap = b.get("timeoutMs", 0)
        content = b.get("reply") if ok else b.get("error")
        print(f"\n--- {leg} ({state}, {dur}ms / cap {tcap}ms) ---\n{content}")
    return 0 if status == 200 else 1


if __name__ == "__main__":
    raise SystemExit(run_cli(sys.argv[1:]))
