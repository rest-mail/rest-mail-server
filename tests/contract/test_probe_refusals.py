"""Business-state exceptions send the original request and verify the real refusal."""

import json
import os
import tempfile
import threading
import unittest
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import probe_refusals
from jsonschema import ValidationError


class RefusalServer(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        self.server.paths.append(self.path)
        self.server.received.append(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        answer = json.dumps(self.server.answer).encode()
        self.send_response(self.server.status)
        if self.server.status == 303:
            self.send_header("Location", "/unexpected")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(answer)))
        self.end_headers()
        self.wfile.write(answer)


class RefusalProbes(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.evidence = self.directory / "replays.jsonl"
        error = {
            "type": "object", "required": ["error"],
            "properties": {"error": {
                "type": "object", "required": ["code", "message"],
                "properties": {"code": {"type": "string"}, "message": {"type": "string"}},
            }},
        }
        report = {
            "type": "object", "required": ["organization-name", "policies"],
            "properties": {
                "organization-name": {"type": "string", "minLength": 1},
                "policies": {"type": "array", "minItems": 1, "items": {"type": "object"}},
            },
        }
        invitation = {
            "type": "object", "required": ["data"],
            "properties": {"data": {"type": "object", "required": ["token"]}},
        }
        spec = {"components": {"schemas": {"Report": report, "Error": error}}, "paths": {
            "/.well-known/smtp-tlsrpt": {"post": {
                "operationId": "receiveTlsReport",
                "requestBody": {"content": {"application/tlsrpt+json": {"schema": {"$ref": "#/components/schemas/Report"}}}},
                "responses": {"422": {"content": {"application/json": {"schema": {"$ref": "#/components/schemas/Error"}}}}},
            }},
            "/api/v1/admin/mailboxes/{id}/invitation": {"post": {
                "operationId": "inviteAccount",
                "responses": {
                    "201": {"content": {"application/json": {"schema": invitation}}},
                    "409": {"content": {"application/json": {"schema": {"$ref": "#/components/schemas/Error"}}}},
                },
            }},
        }}
        spec_path = self.directory / "openapi.json"
        spec_path.write_text(json.dumps(spec))
        self.environment = patch.dict(os.environ, {"CONTRACT_SPEC": str(spec_path), "CONTRACT_PROBE_REPLAYS": str(self.evidence)})
        self.environment.start()
        self.addCleanup(self.environment.stop)
        probe_refusals.description.cache_clear()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), RefusalServer)
        self.server.received = []
        self.server.paths = []
        self.server.status = 422
        self.server.answer = {"error": {
            "code": "validation_failed", "message": "Request body failed validation",
            "details": {"fields": {"policies": "None of the policy domains in the report match a known domain"}},
        }}
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def transaction(self, body):
        return {
            "operationId": "receiveTlsReport", "name": "report > 201 > application/json",
            "protocol": "http:", "host": "127.0.0.1", "port": str(self.server.server_address[1]),
            "fullPath": "/.well-known/smtp-tlsrpt",
            "request": {"method": "POST", "headers": {"Content-Type": "application/tlsrpt+json"}, "body": body},
        }

    def test_a_domainless_report_is_sent_byte_for_byte_and_recorded(self):
        body = '{ "organization-name": "reporter", "policies": [{}] }'
        transaction = self.transaction(body)
        probe_refusals.tls_report_refusal(transaction)
        self.assertEqual(self.server.received, [body.encode()])
        self.assertEqual(transaction["request"]["body"], body)
        self.assertTrue(transaction["skip"])
        evidence = json.loads(self.evidence.read_text())
        self.assertEqual((evidence["status"], evidence["code"]), (422, "validation_failed"))
        self.assertIn("External reports", evidence["reason"])

    def test_invalid_shape_requires_validation_failed_on_any_field(self):
        transaction = self.transaction('{"policies": [{}]}')
        self.server.answer = {"error": {"code": "not_a_refusal", "message": "wrong"}}
        with self.assertRaises(RuntimeError):
            probe_refusals.tls_report_refusal(transaction)
        self.assertNotIn("skip", transaction)
        self.assertFalse(self.evidence.exists())
        self.server.answer = {"error": {"code": "validation_failed", "message": "Request body failed validation",
                                        "details": {"fields": {"organization-name": "Required field"}}}}
        probe_refusals.tls_report_refusal(transaction)
        self.assertTrue(transaction["skip"])

    def test_a_valid_report_must_be_refused_only_for_its_policy_domains(self):
        for fields in ({"organization-name": "Required field"}, None,
                       {"policies": "None of the policy domains in the report match a known domain", "report-id": "Required field"}):
            with self.subTest(fields=fields):
                self.server.answer = {"error": {"code": "validation_failed", "message": "Request body failed validation"}}
                if fields is not None:
                    self.server.answer["error"]["details"] = {"fields": fields}
                transaction = self.transaction('{"organization-name":"reporter","policies":[{}]}')
                with self.assertRaises(RuntimeError):
                    probe_refusals.tls_report_refusal(transaction)
                self.assertNotIn("skip", transaction)
                self.assertFalse(self.evidence.exists())

    def test_wrong_status_code_or_response_schema_never_becomes_an_exception(self):
        for status, answer in (
            (201, {"data": {"token": "token-that-must-not-be-logged"}}),
            (500, {"error": {"code": "internal_error", "message": "failed"}}),
            (422, {"error": {"code": "validation_failed", "message": "wrong refusal"}}),
            (422, {"error": {"code": "no_matching_domains", "message": "not the API's code"}}),
            (422, {"error": {"code": "validation_failed", "details": {"fields": {"policies": "None of the policy domains in the report match a known domain"}}}}),
        ):
            with self.subTest(status=status, answer=answer):
                self.server.status, self.server.answer = status, answer
                transaction = self.transaction('{"organization-name":"reporter","policies":[{}]}')
                with self.assertRaises((RuntimeError, ValidationError)) as failure:
                    probe_refusals.tls_report_refusal(transaction)
                self.assertNotIn("token-that-must-not-be-logged", str(failure.exception))
                self.assertNotIn("skip", transaction)
                self.assertFalse(self.evidence.exists())

    def test_the_invitation_minimum_id_is_actually_sent_for_its_409(self):
        transaction = self.transaction("")
        transaction.update(operationId="inviteAccount", fullPath="/api/v1/admin/mailboxes/1/invitation")
        self.server.status = 409
        self.server.answer = {"error": {"code": "account_not_invitable", "message": "Already holds credentials"}}
        probe_refusals.send_refusal_probe(transaction, 409, "account_not_invitable", "The fixture administrator holds credentials")
        self.assertEqual(self.server.received, [b""])
        self.assertTrue(transaction["skip"])

    def invitation(self):
        transaction = self.transaction("")
        transaction.update(
            operationId="inviteAccount",
            name="/api/v1/admin/mailboxes/{id}/invitation > Invite an account to choose its first password > 201 > application/json",
            fullPath="/api/v1/admin/mailboxes/2/invitation",
        )
        return transaction

    def test_a_credentialed_generated_target_must_return_the_documented_409(self):
        transaction = self.invitation()
        self.server.status = 409
        self.server.answer = {"error": {"code": "account_not_invitable", "message": "Already holds credentials"}}
        probe_refusals.send_invitation_probe(transaction, "ineligible")
        self.assertEqual(self.server.paths, [transaction["fullPath"]])
        receipt = json.loads(self.evidence.read_text())
        self.assertEqual((receipt["status"], receipt["code"]), (409, "account_not_invitable"))

    def test_an_eligible_generated_target_must_return_201(self):
        transaction = self.invitation()
        self.server.status = 201
        self.server.answer = {"data": {"token": "result-secret"}}
        probe_refusals.send_invitation_probe(transaction, "eligible")
        self.assertEqual(self.server.paths, [transaction["fullPath"]])
        evidence = self.evidence.read_text()
        self.assertEqual(json.loads(evidence)["status"], 201)
        self.assertNotIn("result-secret", evidence)
        self.server.answer = {"data": {}}
        with self.assertRaisesRegex(RuntimeError, "outside the documented schema"):
            probe_refusals.send_invitation_probe(self.invitation(), "eligible")
        self.assertEqual(self.evidence.read_text(), evidence)

    def test_unexpected_invitation_responses_fail_without_a_receipt(self):
        for state, status, answer in (
            ("eligible", 200, {"data": {"token": "result-secret"}}),
            ("eligible", 303, {}),
            ("ineligible", 201, {"data": {"token": "result-secret"}}),
            ("ineligible", 409, {"error": {"code": "wrong_conflict", "message": "Wrong"}}),
            ("ineligible", 500, {"error": {"code": "internal_error", "message": "Failed"}}),
        ):
            with self.subTest(state=state, status=status, answer=answer):
                transaction = self.invitation()
                self.server.status, self.server.answer = status, answer
                with self.assertRaisesRegex(RuntimeError, f"got {status}") as failure:
                    probe_refusals.send_invitation_probe(transaction, state)
                self.assertNotIn("result-secret", str(failure.exception))
                self.assertNotIn("skip", transaction)
                self.assertFalse(self.evidence.exists())

    def test_verified_fuzz_sends_count_as_passes_without_overriding_failures(self):
        self.evidence.write_text("")
        probe_refusals.record_fuzz_passes(self.directory, self.evidence)
        transaction = self.invitation()
        self.server.status = 409
        self.server.answer = {"error": {"code": "account_not_invitable", "message": "Already holds credentials"}}
        probe_refusals.send_invitation_probe(transaction, "ineligible")
        valid = 'fuzz: ' + transaction["name"] + ' · path parameter "id" · valid'
        invalid = valid.removesuffix("valid") + "invalid"
        skipped = 'every generated path parameter "id" was skipped or replaced by a hook before it was sent'
        report, junit = self.directory / "fuzz.json", self.directory / "fuzz.xml"
        suite = ET.Element("testsuite", {"skipped": "1"})
        ET.SubElement(ET.SubElement(suite, "testcase", {"name": valid}), "skipped")
        ET.SubElement(ET.SubElement(suite, "testcase", {"name": invalid}), "failure")
        ET.ElementTree(suite).write(junit, encoding="utf-8")
        report.write_text(json.dumps({
            "summary": {"passing": 0, "skipped": 1, "failing": 1},
            "results": [
                {"name": valid, "status": "skip", "errors": [skipped]},
                {"name": invalid, "status": "fail", "errors": ["unexpected response"]},
            ],
        }))
        probe_refusals.record_fuzz_passes(self.directory, self.evidence)
        probe_refusals.record_fuzz_passes(self.directory, self.evidence)
        document = json.loads(report.read_text())
        self.assertEqual(document["summary"], {"passing": 1, "skipped": 0, "failing": 1})
        self.assertEqual([row["status"] for row in document["results"]], ["pass", "fail"])
        self.assertIn('skipped="0"', junit.read_text())
        self.assertNotIn("<skipped", junit.read_text())

    def test_the_gate_requires_a_receipt_for_every_ended_business_probe(self):
        transaction = self.transaction('{"organization-name":"reporter","policies":[{}]}')
        probe_refusals.tls_report_refusal(transaction)
        lost = self.directory / "lost.txt"
        lost.write_text("receiveTlsReport\ncreatePipeline\n")
        self.assertEqual(probe_refusals.check_replays(lost, self.evidence), 0)
        lost.write_text("receiveTlsReport\nreceiveTlsReport\n")
        with self.assertRaises(ValueError):
            probe_refusals.check_replays(lost, self.evidence)
        lost.write_text("")
        with self.assertRaises(ValueError):
            probe_refusals.check_replays(lost, self.evidence)

    def test_another_status_cannot_be_added_to_the_exception_receipts(self):
        receipt = {"operation": "receiveTlsReport", "status": 500, "code": "internal_error", "reason": "invalid", "request_sha256": "0" * 64}
        self.evidence.write_text(json.dumps(receipt) + "\n")
        lost = self.directory / "lost.txt"
        lost.write_text("receiveTlsReport\n")
        with self.assertRaises(ValueError):
            probe_refusals.check_replays(lost, self.evidence)


if __name__ == "__main__":
    unittest.main()
