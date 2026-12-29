#!/usr/bin/env python3
"""Abby Reef ThinkPad Python CLI Router for the Six Global Commands (D-059).

Personas (--persona <name>):
  - Abbey   : Direct OpenClaw Abby chat ONLY (/abby-edge/query) + local dialect help file.
  - aiall   : Multi-engine fan-out (/abby-edge/fanout), 3-stage CR gate (--cr), & Drive upload (--save-asset).
  - Qwen    : Single-leg self-hosted Colab G4 Qwen (/abby-edge/fanout, legs=["qwen"]).
  - Gem     : Single-leg Gemini (/abby-edge/fanout, legs=["gemini"]).
  - GK      : Single-leg Grok chat (/abby-edge/fanout, legs=["grok"]).
  - GKimage : Deprecated Grok image route (/abby-edge/v1/images/grok); live renders use /abby-edge/api/render/*.
"""
from __future__ import annotations

import base64
import dataclasses
import json
import mimetypes
import os
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Optional

DEFAULT_BASE_URL = "https://claw.codebabe.dev/abby-edge"
DEFAULT_TOKEN_FILE = os.path.expanduser("~/.config/abby-reef/edge.token")
VALID_PERSONAS = ("Abbey", "aiall", "Qwen", "Gem", "GK", "GKimage")
SINGLE_LEG_MAP = {"Qwen": "qwen", "Gem": "gemini", "GK": "grok"}
DIALECT_TRIGGERS = {"help", "--help", "-h", "dialect", "--dialect", "commands"}


def default_dialect_path() -> str:
    here = os.path.dirname(os.path.abspath(__file__))
    return os.path.normpath(os.path.join(here, "..", "docs", "abby-command-dialect.md"))


@dataclasses.dataclass(frozen=True)
class ParsedCliArgs:
    persona: str = "aiall"
    help_dialect: bool = False
    refresh_token: Optional[str] = None
    cr_mode: bool = False
    cr_arg: Optional[str] = None
    req_arg: Optional[str] = None
    save_asset_mode: bool = False
    asset_local_arg: Optional[str] = None
    save_drive_path: Optional[str] = None
    save_drive_leg: Optional[str] = None
    out_path: Optional[str] = None
    repair_mode: bool = False
    with_browser: bool = False
    as_json: bool = False
    max_tokens: Optional[int] = None
    qwen_max_tokens: Optional[int] = None
    aspect_ratio: Optional[str] = None
    resolution: Optional[str] = None
    image_model: Optional[str] = None
    jira_issue_key: Optional[str] = None
    jira_list: bool = False
    jira_post: bool = False
    jira_note: Optional[str] = None
    query: str = ""


def normalize_persona(raw_name: str) -> str:
    cleaned = str(raw_name or "").strip()
    for p in VALID_PERSONAS:
        if cleaned == p or cleaned.lower() == p.lower():
            return p
    raise ValueError(f"Unknown persona '{raw_name}'. Expected one of: {', '.join(VALID_PERSONAS)}")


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


def parse_cli_args(raw_args: list[str], default_persona: str = "aiall") -> ParsedCliArgs:
    persona = normalize_persona(default_persona)
    help_dialect = False
    refresh_token: Optional[str] = None
    cr_mode = False
    cr_arg: Optional[str] = None
    req_arg: Optional[str] = None
    save_asset_mode = False
    asset_local_arg: Optional[str] = None
    save_drive_path: Optional[str] = None
    save_drive_leg: Optional[str] = None
    out_path: Optional[str] = None
    repair_mode = False
    with_browser = False
    as_json = False
    max_tokens: Optional[int] = None
    qwen_max_tokens: Optional[int] = None
    aspect_ratio: Optional[str] = None
    resolution: Optional[str] = None
    image_model: Optional[str] = None
    jira_issue_key: Optional[str] = None
    jira_list = False
    jira_post = False
    jira_note: Optional[str] = None
    words: list[str] = []

    i = 0
    while i < len(raw_args):
        a = raw_args[i]
        if a == "--persona":
            if i + 1 >= len(raw_args):
                raise ValueError("--persona requires a command name")
            persona = normalize_persona(raw_args[i + 1])
            i += 1
        elif a.startswith("--persona="):
            persona = normalize_persona(a.split("=", 1)[1])
        elif a in ("--help", "-h", "--dialect"):
            help_dialect = True
        elif a == "--refresh-token":
            if i + 1 >= len(raw_args):
                raise ValueError("--refresh-token requires a token value")
            refresh_token = raw_args[i + 1].strip()
            i += 1
        elif a == "--cr":
            cr_mode = True
            if i + 1 < len(raw_args) and not raw_args[i + 1].startswith("--"):
                cr_arg = raw_args[i + 1]
                i += 1
        elif a.startswith("--cr="):
            cr_mode = True
            cr_arg = a.split("=", 1)[1]
        elif a == "--save-asset":
            save_asset_mode = True
            if i + 2 >= len(raw_args):
                raise ValueError("--save-asset requires <local-file-or-text> <drive-relative-path>")
            asset_local_arg = raw_args[i + 1]
            save_drive_path = raw_args[i + 2]
            i += 2
        elif a == "--save-drive":
            if i + 1 >= len(raw_args):
                raise ValueError("--save-drive requires a relative path inside 'Abby Reef — Assets'")
            save_drive_path = raw_args[i + 1]
            i += 1
        elif a.startswith("--save-drive="):
            save_drive_path = a.split("=", 1)[1]
        elif a == "--save-leg":
            if i + 1 >= len(raw_args):
                raise ValueError("--save-leg requires a leg name (qwen, gemini, grok, browser)")
            save_drive_leg = raw_args[i + 1].strip().lower()
            i += 1
        elif a.startswith("--save-leg="):
            save_drive_leg = a.split("=", 1)[1].strip().lower()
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
        elif a == "--with-browser":
            with_browser = True
        elif a == "--no-browser":
            with_browser = False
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
        elif a in ("--aspect", "--aspect-ratio"):
            if i + 1 >= len(raw_args):
                raise ValueError("--aspect requires a ratio such as 16:9, 9:16, or 1:1")
            aspect_ratio = raw_args[i + 1].strip()
            i += 1
        elif a.startswith("--aspect=") or a.startswith("--aspect-ratio="):
            aspect_ratio = a.split("=", 1)[1].strip()
        elif a == "--resolution":
            if i + 1 >= len(raw_args):
                raise ValueError("--resolution requires 1k or 2k")
            resolution = raw_args[i + 1].strip()
            i += 1
        elif a.startswith("--resolution="):
            resolution = a.split("=", 1)[1].strip()
        elif a == "--model":
            if i + 1 >= len(raw_args):
                raise ValueError("--model requires a model slug")
            image_model = raw_args[i + 1].strip()
            i += 1
        elif a.startswith("--model="):
            image_model = a.split("=", 1)[1].strip()
        elif a == "--jira":
            if i + 1 >= len(raw_args):
                raise ValueError("--jira requires an issue key such as AR-6")
            jira_issue_key = raw_args[i + 1].strip().upper()
            i += 1
        elif a.startswith("--jira="):
            jira_issue_key = a.split("=", 1)[1].strip().upper()
        elif a == "--jira-list":
            jira_list = True
        elif a == "--post":
            jira_post = True
        elif a == "--note":
            if i + 1 >= len(raw_args):
                raise ValueError("--note requires text")
            jira_note = raw_args[i + 1]
            i += 1
        elif a.startswith("--note="):
            jira_note = a.split("=", 1)[1]
        else:
            words.append(a)
        i += 1

    if cr_mode:
        if persona != "aiall":
            raise ValueError("--cr belongs to aiall (Abbey talks strictly to Abby on OpenClaw)")
        if cr_arg is None and words:
            cr_arg = words.pop(0)
        if req_arg is None and words:
            req_arg = " ".join(words).strip()

    if save_asset_mode and persona != "aiall":
        raise ValueError("--save-asset belongs to aiall (Abbey talks strictly to Abby on OpenClaw)")

    if persona == "Abbey" and (save_drive_path or with_browser or aspect_ratio or resolution or image_model or jira_issue_key or jira_post or jira_note):
        raise ValueError("Abbey talks strictly to Abby on OpenClaw — use aiall, Qwen, Gem, GK, or GKimage for AI flags")
    if jira_issue_key and persona != "Gem":
        raise ValueError("--jira belongs to Gem")
    if (jira_post or jira_note) and not jira_issue_key:
        raise ValueError("--post and --note require Gem --jira AR-X")
    if jira_list and persona != "Abbey":
        raise ValueError("--jira-list belongs to Abbey")

    query = " ".join(words).strip()
    if persona == "Abbey" and query.lower() in DIALECT_TRIGGERS:
        help_dialect = True

    return ParsedCliArgs(
        persona=persona,
        help_dialect=help_dialect,
        refresh_token=refresh_token,
        cr_mode=cr_mode,
        cr_arg=cr_arg,
        req_arg=req_arg,
        save_asset_mode=save_asset_mode,
        asset_local_arg=asset_local_arg,
        save_drive_path=save_drive_path,
        save_drive_leg=save_drive_leg,
        out_path=out_path,
        repair_mode=repair_mode,
        with_browser=with_browser,
        as_json=as_json,
        max_tokens=max_tokens,
        qwen_max_tokens=qwen_max_tokens,
        aspect_ratio=aspect_ratio,
        resolution=resolution,
        image_model=image_model,
        jira_issue_key=jira_issue_key,
        jira_list=jira_list,
        jira_post=jira_post,
        jira_note=jira_note,
        query=query,
    )


def persist_workflow_output(out_path: str, passed: bool, code_artifact: str, failure_dossier: str) -> str:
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


def build_asset_upload_payload(local_or_text: str, drive_rel_path: str, correlation_id: str) -> dict[str, Any]:
    expanded = os.path.expanduser(local_or_text[1:] if local_or_text.startswith("@") else local_or_text)
    guessed_mime, _ = mimetypes.guess_type(drive_rel_path)
    payload: dict[str, Any] = {
        "correlationId": correlation_id,
        "relativePath": drive_rel_path,
        "sourceRoute": "aiall_cli_direct",
    }
    if guessed_mime:
        payload["mimeType"] = guessed_mime

    if "\n" not in local_or_text and os.path.isfile(expanded):
        with open(expanded, "rb") as fh:
            raw_bytes = fh.read()
        try:
            payload["content"] = raw_bytes.decode("utf-8")
        except UnicodeDecodeError:
            payload["contentBase64"] = base64.b64encode(raw_bytes).decode("ascii")
    else:
        payload["content"] = local_or_text
    return payload


def get_edge_json(url: str, token: str, timeout_sec: int) -> tuple[int, str]:
    req = urllib.request.Request(
        url,
        method="GET",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
            "User-Agent": "abbyreef-cli/1.8-d061",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")


def post_edge_json(url: str, token: str, payload: dict[str, Any], timeout_sec: int) -> tuple[int, str]:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "User-Agent": "abbyreef-cli/1.8-d061",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")


def _print_drive_asset_summary(drive_asset: Optional[dict[str, Any]]) -> None:
    if not drive_asset:
        return
    if drive_asset.get("ok"):
        dedup_note = " (deduplicated)" if drive_asset.get("deduplicated") else ""
        print(
            f"\nDrive Asset Saved{dedup_note}: {drive_asset.get('driveUri')}\n"
            f"  View URL: {drive_asset.get('viewUrl')}\n"
            f"  SHA-256:  {drive_asset.get('sha256')}"
        )
    else:
        print(f"\nDrive Asset Save Failed: {drive_asset.get('error')} (rule={drive_asset.get('rule')})")


def print_dialect_help(dialect_file: Optional[str] = None) -> int:
    target = dialect_file or os.environ.get("ABBY_DIALECT_FILE") or default_dialect_path()
    if not os.path.isfile(target):
        print(f"Error: command dialect file missing at {target}", file=sys.stderr)
        return 1
    with open(target, "r", encoding="utf-8") as fh:
        print(fh.read().rstrip())
    return 0


def run_cli(
    argv: list[str],
    default_persona: str = "aiall",
    post_fn: Callable[[str, str, dict[str, Any], int], tuple[int, str]] = post_edge_json,
    dialect_file: Optional[str] = None,
    get_fn: Callable[[str, str, int], tuple[int, str]] = get_edge_json,
) -> int:
    try:
        args = parse_cli_args(argv, default_persona=default_persona)
    except ValueError as err:
        print(f"Error: {err}", file=sys.stderr)
        return 1

    if args.help_dialect:
        return print_dialect_help(dialect_file)

    token_file = os.environ.get("ABBEY_TOKEN_FILE", DEFAULT_TOKEN_FILE)
    if args.refresh_token:
        os.makedirs(os.path.dirname(token_file), mode=0o700, exist_ok=True)
        with open(token_file, "w", encoding="utf-8") as tf:
            tf.write(args.refresh_token + "\n")
        os.chmod(token_file, 0o600)
        print(f"Updated edge token at {token_file} (0600).")
        return 0

    base_url = os.environ.get("ABBEY_BASE_URL", DEFAULT_BASE_URL).rstrip("/")
    if not os.path.isfile(token_file):
        print(f"Error: token file missing at {token_file}", file=sys.stderr)
        return 1
    with open(token_file, "r", encoding="utf-8") as tf:
        token = tf.read().strip()

    # 1. Abbey — Strictly OpenClaw Abby (/query), zero AI fan-out or fallback
    if args.persona == "Abbey":
        if args.jira_list:
            status, raw_body = get_fn(f"{base_url}/v1/jira/issues?project=AR&limit=25", token, 30)
            try:
                data = json.loads(raw_body)
            except json.JSONDecodeError:
                print(f"HTTP {status}: {raw_body}", file=sys.stderr)
                return 1
            if args.as_json:
                print(json.dumps(data, indent=2))
                return 0 if status == 200 else 1
            if status != 200:
                print(f"Jira list error (HTTP {status}): {data.get('error', raw_body)}", file=sys.stderr)
                return 1
            issues = data.get("issues") or []
            if not issues:
                print("- No active AR tickets.")
                return 0
            for issue in issues:
                key = issue.get("key") or "AR-?"
                status_name = issue.get("status") or "Unknown"
                summary = issue.get("summary") or ""
                print(f"- {key} [{status_name}] {summary}")
            return 0
        if not args.query:
            print('Usage: Abbey "<message>"  (or: Abbey help)', file=sys.stderr)
            return 1
        q_body = {
            "correlationId": f"abbey-chat-{int(time.time())}",
            "query": args.query,
        }
        status, raw_body = post_fn(f"{base_url}/query", token, q_body, 65)
        try:
            data = json.loads(raw_body)
        except json.JSONDecodeError:
            print(f"HTTP {status}: {raw_body}", file=sys.stderr)
            return 1
        if args.as_json:
            print(json.dumps(data, indent=2))
            return 0 if status == 200 else 1
        if status != 200:
            print(f"Abby error (HTTP {status}): {data.get('error', raw_body)}", file=sys.stderr)
            return 1
        print(data.get("reply", ""))
        return 0

    # 2. GKimage — Grok Image Renderer (/v1/images/grok) returning direct download URL
    if args.persona == "GKimage":
        if not args.query:
            print('Usage: GKimage [--aspect 16:9|9:16|1:1] [--resolution 1k|2k] "<image prompt>"', file=sys.stderr)
            return 1
        img_body: dict[str, Any] = {
            "correlationId": f"gkimage-{int(time.time())}",
            "prompt": args.query,
        }
        if args.aspect_ratio:
            img_body["aspectRatio"] = args.aspect_ratio
        if args.resolution:
            img_body["resolution"] = args.resolution
        if args.image_model:
            img_body["model"] = args.image_model

        status, raw_body = post_fn(f"{base_url}/v1/images/grok", token, img_body, 75)
        try:
            data = json.loads(raw_body)
        except json.JSONDecodeError:
            print(f"HTTP {status}: {raw_body}", file=sys.stderr)
            return 1
        if args.as_json:
            print(json.dumps(data, indent=2))
            return 0 if status == 200 and data.get("ok") else 1
        if status == 410:
            successor = data.get("successor") or "/abby-edge/api/render/command"
            print(
                f"GKimage is deprecated (HTTP 410): {data.get('message') or data.get('error') or 'grok_media_deprecated'}. Use {successor}.",
                file=sys.stderr,
            )
            return 1
        if status != 200 or not data.get("ok"):
            detail = f" ({data.get('detail')})" if data.get("detail") else ""
            print(f"GKimage error (HTTP {status}): {data.get('error', 'failed')}{detail}", file=sys.stderr)
            return 1
        print(data.get("url", ""))
        return 0

    # 3. aiall --save-asset
    if args.save_asset_mode:
        cid = f"aiall-asset-{int(time.time())}"
        payload = build_asset_upload_payload(args.asset_local_arg or "", args.save_drive_path or "", cid)
        status, raw_body = post_fn(f"{base_url}/v1/assets/drive", token, payload, 90)
        try:
            data = json.loads(raw_body)
        except json.JSONDecodeError:
            print(f"HTTP {status}: {raw_body}", file=sys.stderr)
            return 1
        if args.as_json or not data.get("ok"):
            print(json.dumps(data, indent=2))
            return 0 if data.get("ok") else 2
        _print_drive_asset_summary(data)
        print(f"  Reef committed: {data.get('reef', {}).get('committed')}")
        return 0

    # 4. aiall --cr (3-stage Gemini -> Qwen -> Gemini CR pipeline)
    if args.cr_mode:
        try:
            cr_text = load_text_or_file(args.cr_arg)
            req_text = load_text_or_file(args.req_arg)
        except FileNotFoundError as fnf:
            print(f"Error: {fnf}", file=sys.stderr)
            return 1
        if not cr_text or not req_text:
            print(
                'Usage: aiall --cr "<cr-or-file>" "<req-or-file>" [--out FILE] [--save-drive REL_PATH] [--repair] [--json]',
                file=sys.stderr,
            )
            return 1

        wf_body: dict[str, Any] = {
            "correlationId": f"aiall-cr-{int(time.time())}",
            "cr": cr_text,
            "requirement": req_text,
            "repair": args.repair_mode,
        }
        if args.save_drive_path:
            wf_body["saveToDrive"] = {"relativePath": args.save_drive_path}
        explicit_cap = args.qwen_max_tokens if args.qwen_max_tokens is not None else args.max_tokens
        if explicit_cap is not None:
            wf_body["qwenMaxTokens"] = explicit_cap

        status, raw_body = post_fn(
            f"{base_url}/workflow/cr",
            token,
            wf_body,
            390 if args.repair_mode else 260,
        )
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
            _print_drive_asset_summary(data.get("driveAsset"))
            if args.out_path:
                written = persist_workflow_output(args.out_path, True, data.get("codeArtifact", ""), "")
                print(f"\nSaved verified runnable code artifact to: {written}")
            return 0

        dossier = data.get("augmentedFailureReport") or f"Failed: {data.get('failureReason')}"
        print("\n" + dossier)
        _print_drive_asset_summary(data.get("driveAsset"))
        if args.out_path:
            written = persist_workflow_output(args.out_path, False, "", dossier)
            print(f"\nSaved STEP_FAILED dossier to: {written} (left {args.out_path} protected)")
        return 2

    # 5. Gem --jira GW-X ticket audit
    if args.persona == "Gem" and args.jira_issue_key:
        gem_body: dict[str, Any] = {
            "correlationId": f"gem-jira-{int(time.time())}",
            "postToJira": bool(args.jira_post),
        }
        note = (args.jira_note or args.query or "").strip()
        if note:
            gem_body["supplementaryContext"] = note
            gem_body["codeOrDiffSnippet"] = note
        status, raw_body = post_fn(
            f"{base_url}/v1/jira/issues/{args.jira_issue_key}/gem-review",
            token,
            gem_body,
            75,
        )
        try:
            data = json.loads(raw_body)
        except json.JSONDecodeError:
            print(f"HTTP {status}: {raw_body}", file=sys.stderr)
            return 1
        if args.as_json:
            print(json.dumps(data, indent=2))
            return 0 if status == 200 and data.get("ok") else 1
        if status != 200 or not data.get("ok"):
            print(f"Gem Jira audit error (HTTP {status}): {data.get('error', raw_body)}", file=sys.stderr)
            return 1
        print(data.get("commentText") or data.get("tldr") or "")
        return 0

    # 6. Single-leg (Qwen, Gem, GK) or multi-leg (aiall) /fanout
    if not args.query:
        print(f'Usage: {args.persona} "<prompt>"  (run "Abbey help" for full command dialect)', file=sys.stderr)
        return 1

    single_leg = SINGLE_LEG_MAP.get(args.persona)
    if single_leg:
        legs = [single_leg]
    else:
        legs = ["qwen", "gemini", "grok", "browser"] if args.with_browser else ["qwen", "gemini", "grok"]

    fan_body: dict[str, Any] = {
        "correlationId": f"{args.persona.lower()}-{int(time.time())}",
        "query": args.query,
        "legs": legs,
    }
    if single_leg == "qwen" and args.qwen_max_tokens is not None:
        fan_body["branches"] = {"qwen": {"prompt": args.query, "maxTokens": args.qwen_max_tokens}}
    elif args.max_tokens is not None:
        fan_body["maxTokens"] = args.max_tokens

    if args.save_drive_path:
        fan_body["saveToDrive"] = {
            "relativePath": args.save_drive_path,
            "leg": single_leg or (args.save_drive_leg or ""),
        }

    status, raw_body = post_fn(f"{base_url}/fanout", token, fan_body, 95)
    try:
        data = json.loads(raw_body)
    except json.JSONDecodeError:
        print(f"HTTP {status}: {raw_body}", file=sys.stderr)
        return 1

    if args.as_json or "branches" not in data:
        print(json.dumps(data, indent=2))
        return 0 if status == 200 else 1

    if single_leg:
        branch = (data.get("branches") or [{}])[0]
        if not branch.get("ok"):
            print(f"{args.persona} error: {branch.get('error', 'branch_failed')}", file=sys.stderr)
            return 1
        print(branch.get("reply", ""))
        _print_drive_asset_summary(data.get("driveAsset"))
        return 0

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
    _print_drive_asset_summary(data.get("driveAsset"))
    return 0 if status == 200 else 1


if __name__ == "__main__":
    invoked = os.path.basename(sys.argv[0])
    inferred = invoked if invoked in VALID_PERSONAS else "aiall"
    raise SystemExit(run_cli(sys.argv[1:], default_persona=inferred))
