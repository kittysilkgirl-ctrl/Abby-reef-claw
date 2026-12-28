#!/usr/bin/env python3
"""1:1 Unit & BDD tests for Six Global Commands, Local Dialect Help & Config Redactor (D-057 .. D-059)."""
from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

from abbey_client import (
    build_asset_upload_payload,
    load_text_or_file,
    parse_cli_args,
    persist_workflow_output,
    run_cli,
)
from reef_config_redactor import PLACEHOLDER, redact_env_text, redact_json_text, redact_systemd_text


class TestReefConfigRedactor(unittest.TestCase):
    def test_env_redacts_secrets_and_preserves_ports_and_models(self) -> None:
        sample = (
            "# Live env\n"
            "ABBY_EDGE_PORT=8790\n"
            "ABBY_QWEN_MODEL=qwen4-35b-a3b\n"
            "ABBY_EDGE_TOKEN=super-secret-edge-token-999\n"
            "ABBY_DRIVE_REFRESH_TOKEN=1//0FakeRefreshTokenValue123456\n"
            f"export GEMINI_API_KEY={'AI' + 'zaSyFakeKeyForUnitTest123456789012345'}\n"
            f"XAI_API_KEY={'xai-' + 'FakeSecretKeyForTesting123456789'}\n"
            "SURREAL_PASS=my-surreal-root-pass\n"
            "VLLM_BASE_URL=http://colab-qwen-g4:8000/v1\n"
        )
        redacted = redact_env_text(sample)
        self.assertIn("ABBY_EDGE_PORT=8790", redacted)
        self.assertIn("ABBY_QWEN_MODEL=qwen4-35b-a3b", redacted)
        self.assertIn(f"ABBY_EDGE_TOKEN={PLACEHOLDER}", redacted)
        self.assertIn(f"ABBY_DRIVE_REFRESH_TOKEN={PLACEHOLDER}", redacted)
        self.assertNotIn("1//0FakeRefreshTokenValue123456", redacted)

    def test_systemd_and_json_redaction(self) -> None:
        sysd = 'Environment="OPENCLAW_GATEWAY_TOKEN=tok_live_123"\nEnvironment="ABBY_MAX_SSE=4"\n'
        red_sysd = redact_systemd_text(sysd)
        self.assertNotIn("tok_live_123", red_sysd)
        self.assertIn("ABBY_MAX_SSE=4", red_sysd)

        raw_json = json.dumps({
            "gateway": {"port": 18789, "apiKey": "sk-" + "live-secret-key-abcdef1234567890"},
            "models": {"qwen": "http://user:hunter2@colab-qwen-g4:8000/v1"},
        })
        red_json = redact_json_text(raw_json)
        self.assertNotIn("sk-live-secret-key", red_json)
        self.assertNotIn("hunter2", red_json)


class TestSixPersonasD059(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tok_path = os.path.join(self.tmp.name, "edge.token")
        with open(self.tok_path, "w", encoding="utf-8") as fh:
            fh.write("mock-edge-tok\n")
        self.dialect_path = os.path.join(self.tmp.name, "abby-command-dialect.md")
        with open(self.dialect_path, "w", encoding="utf-8") as fh:
            fh.write("# Abby Reef — Global Command Dialect (D-059)\n- Abbey\n- GKimage\n")
        self.prev_tok = os.environ.get("ABBEY_TOKEN_FILE")
        os.environ["ABBEY_TOKEN_FILE"] = self.tok_path

    def tearDown(self) -> None:
        if self.prev_tok is None:
            os.environ.pop("ABBEY_TOKEN_FILE", None)
        else:
            os.environ["ABBEY_TOKEN_FILE"] = self.prev_tok
        self.tmp.cleanup()

    def test_abbey_help_prints_local_dialect_without_network(self) -> None:
        calls: list[tuple[str, dict]] = []

        def fake_post(url: str, tok: str, body: dict, timeout: int) -> tuple[int, str]:
            calls.append((url, body))
            return 200, "{}"

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = run_cli(["--persona", "Abbey", "help"], post_fn=fake_post, dialect_file=self.dialect_path)
        self.assertEqual(rc, 0)
        self.assertEqual(len(calls), 0)
        self.assertIn("Global Command Dialect (D-059)", buf.getvalue())

    def test_abbey_routes_strictly_to_query_and_rejects_ai_flags(self) -> None:
        with self.assertRaises(ValueError):
            parse_cli_args(["--persona", "Abbey", "--cr", "CR-1", "Req"])
        with self.assertRaises(ValueError):
            parse_cli_args(["--persona", "Abbey", "--save-drive", "notes/a.txt", "hi"])

        calls: list[tuple[str, dict]] = []

        def fake_post(url: str, tok: str, body: dict, timeout: int) -> tuple[int, str]:
            calls.append((url, body))
            return 200, json.dumps({"reply": "Hey girl, Abby here.", "fallbackUsed": False})

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = run_cli(["--persona", "Abbey", "who are you"], post_fn=fake_post, dialect_file=self.dialect_path)
        self.assertEqual(rc, 0)
        self.assertTrue(calls[0][0].endswith("/query"))
        self.assertEqual(buf.getvalue().strip(), "Hey girl, Abby here.")

    def test_single_leg_personas_and_aiall_legs(self) -> None:
        for persona, expected_leg in (("Qwen", "qwen"), ("Gem", "gemini"), ("GK", "grok")):
            calls: list[tuple[str, dict]] = []

            def fake_post(url: str, tok: str, body: dict, timeout: int) -> tuple[int, str]:
                calls.append((url, body))
                return 200, json.dumps({"branches": [{"leg": expected_leg, "ok": True, "reply": f"hello from {expected_leg}"}]})

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = run_cli(["--persona", persona, "ping"], post_fn=fake_post)
            self.assertEqual(rc, 0)
            self.assertTrue(calls[0][0].endswith("/fanout"))
            self.assertEqual(calls[0][1]["legs"], [expected_leg])
            self.assertEqual(buf.getvalue().strip(), f"hello from {expected_leg}")

        aiall_calls: list[dict] = []

        def fake_aiall(url: str, tok: str, body: dict, timeout: int) -> tuple[int, str]:
            aiall_calls.append(body)
            return 200, json.dumps({
                "correlationId": "aiall-1",
                "totalDurationMs": 12,
                "branches": [{"leg": "qwen", "ok": True, "status": "ok", "durationMs": 5, "timeoutMs": 100, "reply": "ok"}],
                "reef": {"committed": True},
            })

        with redirect_stdout(io.StringIO()):
            self.assertEqual(run_cli(["--persona", "aiall", "hi"], post_fn=fake_aiall), 0)
            self.assertEqual(run_cli(["--persona", "aiall", "--with-browser", "hi"], post_fn=fake_aiall), 0)
        self.assertEqual(aiall_calls[0]["legs"], ["qwen", "gemini", "grok"])
        self.assertEqual(aiall_calls[1]["legs"], ["qwen", "gemini", "grok", "browser"])

    def test_gkimage_prints_rendered_download_url(self) -> None:
        calls: list[tuple[str, dict]] = []

        def fake_post(url: str, tok: str, body: dict, timeout: int) -> tuple[int, str]:
            calls.append((url, body))
            return 200, json.dumps({"ok": True, "url": "https://imgen.x.ai/renders/neon-oxford.jpg"})

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = run_cli(["--persona", "GKimage", "--aspect", "16:9", "neon Oxford"], post_fn=fake_post)
        self.assertEqual(rc, 0)
        self.assertTrue(calls[0][0].endswith("/v1/images/grok"))
        self.assertEqual(calls[0][1]["aspectRatio"], "16:9")
        self.assertEqual(buf.getvalue().strip(), "https://imgen.x.ai/renders/neon-oxford.jpg")

    def test_gkimage_surfaces_http_410_deprecation(self) -> None:
        def fake_post(url: str, tok: str, body: dict, timeout: int) -> tuple[int, str]:
            return 410, json.dumps({
                "ok": False,
                "error": "grok_media_deprecated",
                "message": "Grok image and video generation is deprecated.",
                "successor": "/abby-edge/api/render/command",
            })

        err = io.StringIO()
        with redirect_stderr(err):
            rc = run_cli(["--persona", "GKimage", "neon Oxford"], post_fn=fake_post)
        self.assertEqual(rc, 1)
        self.assertIn("HTTP 410", err.getvalue())
        self.assertIn("/abby-edge/api/render/command", err.getvalue())

    def test_binary_asset_and_workflow_file_protection(self) -> None:
        bin_file = os.path.join(self.tmp.name, "sample.png")
        with open(bin_file, "wb") as fh:
            fh.write(b"\x89PNG\r\n\x1a\n\xff\xfe\x00\x01")
        payload = build_asset_upload_payload(bin_file, "media/sample.png", "cid-bin-1")
        self.assertIn("contentBase64", payload)

        target_py = os.path.join(self.tmp.name, "matrix_chain.py")
        with open(target_py, "w", encoding="utf-8") as fh:
            fh.write("WORKFLOW STATUS: STEP_FAILED\nstale prose\n")
        written_fail = persist_workflow_output(target_py, False, "", "WORKFLOW STATUS: STEP_FAILED\nnew")
        self.assertEqual(written_fail, target_py + ".failed.txt")
        self.assertFalse(os.path.exists(target_py))
        written_pass = persist_workflow_output(target_py, True, "def f(): return 1", "")
        self.assertIn("return 1", load_text_or_file(written_pass))

    def test_gem_jira_audit_and_abbey_jira_list(self) -> None:
        gem_calls: list[tuple[str, dict]] = []

        def fake_gem_post(url: str, tok: str, body: dict, timeout: int) -> tuple[int, str]:
            gem_calls.append((url, body))
            return 200, json.dumps({
                "ok": True,
                "verdict": "NEEDS_WORK",
                "commentText": "[Gem • Abby Reef Architect Review | Verdict: NEEDS_WORK | Corr: gem-jira-1]\nTL;DR\nNeeds a CSRF check.",
            })

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = run_cli(
                ["--persona", "Gem", "--jira", "GW-6", "--note", "Check CSRF on cookie POST"],
                post_fn=fake_gem_post,
            )
        self.assertEqual(rc, 0)
        self.assertTrue(gem_calls[0][0].endswith("/v1/jira/issues/GW-6/gem-review"))
        self.assertEqual(gem_calls[0][1]["postToJira"], False)
        self.assertIn("Check CSRF", gem_calls[0][1]["supplementaryContext"])
        self.assertIn("NEEDS_WORK", buf.getvalue())

        posted: list[dict] = []

        def fake_gem_post_true(url: str, tok: str, body: dict, timeout: int) -> tuple[int, str]:
            posted.append(body)
            return 200, json.dumps({"ok": True, "commentText": "posted", "verdict": "PASS"})

        with redirect_stdout(io.StringIO()):
            self.assertEqual(run_cli(["--persona", "Gem", "--jira", "GW-6", "--post"], post_fn=fake_gem_post_true), 0)
        self.assertEqual(posted[0]["postToJira"], True)

        def fake_get(url: str, tok: str, timeout: int) -> tuple[int, str]:
            self.assertIn("/v1/jira/issues?project=GW", url)
            return 200, json.dumps({
                "ok": True,
                "issues": [
                    {"key": "GW-7", "status": "In Progress", "summary": "Live Jira panel"},
                    {"key": "GW-6", "status": "To Do", "summary": "Earlier ticket"},
                ],
            })

        list_buf = io.StringIO()
        with redirect_stdout(list_buf):
            rc_list = run_cli(["--persona", "Abbey", "--jira-list"], get_fn=fake_get, dialect_file=self.dialect_path)
        self.assertEqual(rc_list, 0)
        self.assertIn("- GW-7 [In Progress] Live Jira panel", list_buf.getvalue())
        self.assertIn("- GW-6 [To Do] Earlier ticket", list_buf.getvalue())
        self.assertNotIn("|", list_buf.getvalue())


if __name__ == "__main__":
    unittest.main()
