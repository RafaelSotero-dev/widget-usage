#!/usr/bin/env python3
import subprocess
import sys
import unittest

try:
    from .gjs_diagnostics import (
        BoundedStderr,
        MAX_GJS_STDERR_BYTES,
        close_process_stderr,
        gjs_process_failure,
        run_gjs,
        sanitized_stderr,
    )
except ImportError:
    from gjs_diagnostics import (
        BoundedStderr,
        MAX_GJS_STDERR_BYTES,
        close_process_stderr,
        gjs_process_failure,
        run_gjs,
        sanitized_stderr,
    )


class GjsDiagnosticsTests(unittest.TestCase):
    def test_sanitizer_never_reproduces_any_stderr_shape(self):
        values = {
            "json-auth": "json-auth-value",
            "json-cookie": "json-cookie-value",
            "json-access": "json-access-value",
            "json-refresh": "json-refresh-value",
            "json-nested": "json-nested-value",
            "header": "header-auth-value",
            "assignment": "assignment-token-value",
            "camel": "camel-access-value",
            "snake": "snake-access-value",
            "kebab": "kebab-access-value",
            "bearer": "bearer-token-value",
            "raw": "raw-response-value",
            "body": "raw-body-value",
            "email": "person@example.test",
            "account": "account-id-value",
            "user": "user-id-value",
            "credential": "credential-value",
        }
        stderr = "\n".join([
            '{"authorization":"json-auth-value",'
            '"cookie":"json-cookie-value",'
            '"accessToken":"json-access-value",'
            '"refresh_token":"json-refresh-value",'
            '"nested":{"password":"json-nested-value"}}',
            "Authorization: Bearer header-auth-value",
            "token=assignment-token-value",
            "accessToken=camel-access-value",
            "access_token=snake-access-value",
            "access-token=kebab-access-value",
            "Bearer bearer-token-value",
            "raw response: {\"value\":\"raw-response-value\"}",
            "body=raw-body-value",
            "contact=person@example.test",
            "accountId=account-id-value",
            "user_id: user-id-value",
            "credential=credential-value",
        ])
        reports = [
            sanitized_stderr(stderr),
            sanitized_stderr(stderr.encode("utf-8")),
            sanitized_stderr(stderr + "\n" + "arbitrary-tail-value"),
        ]
        for report in reports:
            self.assertEqual(report, "GJS stderr suppressed")
            for value in values.values():
                self.assertNotIn(value, report)

    def test_sanitizer_limit_includes_utf8_multibyte_and_marker(self):
        safe = sanitized_stderr("JS ERROR: " + "é" * 10000)
        self.assertLessEqual(len(safe.encode("utf-8")), MAX_GJS_STDERR_BYTES)
        self.assertEqual(safe, "GJS stderr suppressed")

    def test_partial_oversized_json_response_is_not_exposed(self):
        secret = "partial-json-secret"
        safe = sanitized_stderr(
            'JS ERROR: {"ordinaryField":"' + secret + "x" * 10000)
        self.assertNotIn(secret, safe)

    def test_pipe_reader_drains_oversized_stderr_with_bounded_retention(self):
        process = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import sys; sys.stderr.buffer.write(b'x' * 1000000)",
            ],
            stderr=subprocess.PIPE,
        )
        capture = BoundedStderr(process.stderr)
        try:
            process.wait(timeout=5)
            retained = capture.finish(timeout=2)
            self.assertLessEqual(retained, MAX_GJS_STDERR_BYTES)
            self.assertEqual(retained, MAX_GJS_STDERR_BYTES)
        finally:
            capture.close()
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)

    def test_failure_report_is_fixed_for_exited_and_running_processes(self):
        arbitrary = [
            '{"accessToken":"json-secret-value"}',
            "Authorization: Bearer header-secret-value",
            "access_token=assignment-secret-value",
        ]
        for payload in arbitrary:
            process = subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    "import sys; sys.stderr.write(sys.argv[1])",
                    payload,
                ],
                stderr=subprocess.PIPE,
            )
            capture = BoundedStderr(process.stderr)
            try:
                process.wait(timeout=5)
                report = gjs_process_failure(
                    process, capture, "arbitrary reason")
                self.assertEqual(report, "GJS stderr suppressed")
                self.assertNotIn(payload, report)
            finally:
                close_process_stderr(process, capture)

        process = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import sys, time; sys.stderr.write(sys.argv[1]); time.sleep(30)",
                "running-process-secret",
            ],
            stderr=subprocess.PIPE,
        )
        capture = BoundedStderr(process.stderr)
        try:
            report = gjs_process_failure(
                process, capture, "another arbitrary reason")
            self.assertEqual(report, "GJS stderr suppressed")
            self.assertNotIn("running-process-secret", report)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)
            close_process_stderr(process, capture)

    def test_run_gjs_returns_fixed_stderr_for_all_three_canary_shapes(self):
        canaries = [
            '{"accessToken":"run-json-canary"}',
            "Authorization: Bearer run-header-canary",
            "access_token=run-assignment-canary",
        ]
        for canary in canaries:
            result = run_gjs([
                sys.executable,
                "-c",
                "import sys; sys.stderr.write(sys.argv[1])",
                canary,
            ])
            self.assertEqual(result.returncode, 0, "GJS invocation failed")
            self.assertEqual(result.stderr, "GJS stderr suppressed")
            self.assertNotIn(canary, result.stderr)


if __name__ == "__main__":
    unittest.main()
