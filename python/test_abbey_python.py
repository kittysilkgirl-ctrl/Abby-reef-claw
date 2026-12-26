#!/usr/bin/env python3
"""1:1 Unit & BDD tests for Abby Reef Python client, Drive flags, and config redactor (D-057 / D-058)."""
from __future__ import annotations

import json
import os
import tempfile
import unittest

from abbey_client import (
    build_asset_upload_payload,
    load_text_or_file,
    parse_cli_args,
    persist_workflow_output,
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
            "export GEMINI_API_KEY=AIzaSyFakeKeyForUnitTest123456789012345\n"
            "XAI_API_KEY=xai-FakeSecretKeyForTesting123456789\n"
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
            "gateway": {"port": 18789, "apiKey": "sk-live-secret-key-abcdef1234567890"},
            "models": {"qwen": "http://user:hunter2@colab-qwen-g4:8000/v1"},
        })
        red_json = redact_json_text(raw_json)
        self.assertNotIn("sk-live-secret-key", red_json)
        self.assertNotIn("hunter2", red_json)


class TestAbbeyClientCli(unittest.TestCase):
    def test_parse_cr_args_with_save_drive_and_repair(self) -> None:
        parsed = parse_cli_args([
            "--cr", "CR-10", "Build solver",
            "--out", "./out.py",
            "--save-drive", "codegen/out.py",
            "--repair",
        ])
        self.assertTrue(parsed.cr_mode)
        self.assertEqual(parsed.cr_arg, "CR-10")
        self.assertEqual(parsed.req_arg, "Build solver")
        self.assertEqual(parsed.save_drive_path, "codegen/out.py")
        self.assertTrue(parsed.repair_mode)

    def test_parse_direct_save_asset_mode_and_binary_base64(self) -> None:
        parsed = parse_cli_args(["--save-asset", "./plot.png", "media/plot.png"])
        self.assertTrue(parsed.save_asset_mode)
        self.assertEqual(parsed.asset_local_arg, "./plot.png")
        self.assertEqual(parsed.save_drive_path, "media/plot.png")

        with tempfile.TemporaryDirectory() as tmpd:
            bin_file = os.path.join(tmpd, "sample.png")
            with open(bin_file, "wb") as fh:
                fh.write(b"\x89PNG\r\n\x1a\n\xff\xfe\x00\x01")
            payload = build_asset_upload_payload(bin_file, "media/sample.png", "cid-bin-1")
            self.assertEqual(payload["relativePath"], "media/sample.png")
            self.assertEqual(payload["mimeType"], "image/png")
            self.assertIn("contentBase64", payload)
            self.assertNotIn("content", payload)

    def test_persist_workflow_output_protects_source_file_on_failure(self) -> None:
        with tempfile.TemporaryDirectory() as tmpd:
            target_py = os.path.join(tmpd, "matrix_chain.py")
            with open(target_py, "w", encoding="utf-8") as fh:
                fh.write("WORKFLOW STATUS: STEP_FAILED\nstale prose\n")

            written_fail = persist_workflow_output(
                target_py,
                passed=False,
                code_artifact="",
                failure_dossier="WORKFLOW STATUS: STEP_FAILED\nnew dossier",
            )
            self.assertEqual(written_fail, target_py + ".failed.txt")
            self.assertFalse(os.path.exists(target_py))

            written_pass = persist_workflow_output(
                target_py,
                passed=True,
                code_artifact="def resolve_six_matrices():\n    return 42.0",
                failure_dossier="",
            )
            self.assertEqual(written_pass, target_py)
            self.assertIn("return 42.0", load_text_or_file(target_py))


if __name__ == "__main__":
    unittest.main()
