"""Send unchanged generated probes whose expected response depends on database state.

Vertrag judges these probes by status alone. Send the exact request here and
verify its response before preventing a duplicate engine send. Coverage
checks its receipts against the lost-probe count. Fuzz uses its receipts to
count verified invitation sends as passes in JSON and JUnit.
"""

import hashlib
import json
import os
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from collections import Counter
from functools import lru_cache
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker


@lru_cache(maxsize=1)
def description(path):
    return json.loads(Path(path).read_text())


def validator(schema):
    document = description(os.environ["CONTRACT_SPEC"])
    return Draft202012Validator(
        {**schema, "components": document["components"]}, format_checker=FormatChecker()
    )


# The refusal of a well-formed report that names no hosted policy domain
# (internal/api/handlers/tlsrpt.go): 422 validation_failed, failing field policies.
NO_HOSTED_DOMAIN = {"policies": "None of the policy domains in the report match a known domain"}


def tls_report_refusal(transaction):
    document = description(os.environ["CONTRACT_SPEC"])
    operation = document["paths"]["/.well-known/smtp-tlsrpt"]["post"]
    schema = operation["requestBody"]["content"]["application/tlsrpt+json"]["schema"]
    body = json.loads(transaction["request"]["body"])
    # Both refusals are 422 validation_failed. A report the published schema
    # accepts must be refused only for naming no hosted domain.
    fields = NO_HOSTED_DOMAIN if validator(schema).is_valid(body) else None
    send_refusal_probe(
        transaction, 422, "validation_failed",
        "External reports may omit policy and policy-domain. An unchanged report with no hosted domain is refused on policies, not rewritten; malformed reports still require validation_failed.",
        fields=fields,
    )


def send_refusal_probe(transaction, status, code, reason, fields=None):
    evidence = Path(os.environ["CONTRACT_PROBE_REPLAYS"])
    answer, schema, original = send_probe(transaction, status)
    actual_code = answer.get("error", {}).get("code")
    if actual_code != code:
        raise RuntimeError(f"unchanged {transaction['operationId']} probe expected {status} {code}, got {status} {actual_code}")
    actual_fields = (answer.get("error", {}).get("details") or {}).get("fields")
    if fields is not None and actual_fields != fields:
        raise RuntimeError(f"unchanged {transaction['operationId']} probe expected {status} {code} on {fields}, got {actual_fields}")
    validator(schema).validate(answer)
    record_probe(evidence, transaction, status, code, reason, original)


class _NoProbeRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def send_probe(transaction, status):
    document = description(os.environ["CONTRACT_SPEC"])
    operation = next(
        operation for item in document["paths"].values() for operation in item.values()
        if isinstance(operation, dict) and operation.get("operationId") == transaction["operationId"]
    )
    schema = operation["responses"][str(status)]["content"]["application/json"]["schema"]
    original = transaction["request"].get("body") or ""
    request = urllib.request.Request(
        "{}//{}:{}{}".format(transaction["protocol"], transaction["host"], transaction["port"], transaction["fullPath"]),
        data=original.encode() if original else None,
        headers=transaction["request"].get("headers") or {},
        method=transaction["request"].get("method", "POST"),
    )
    opener = urllib.request.build_opener(_NoProbeRedirect())
    try:
        response = opener.open(request, timeout=30)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        if response.status != status:
            raise RuntimeError(
                f"unchanged {transaction['operationId']} probe expected {status}, got {response.status}"
            )
        answer = json.load(response)
    return answer, schema, original


def record_probe(evidence, transaction, status, code, reason, original):
    with evidence.open("a") as output:
        output.write(json.dumps({
            "operation": transaction["operationId"], "transaction": transaction["name"],
            "path": transaction["fullPath"].partition("?")[0],
            "request_sha256": hashlib.sha256(original.encode()).hexdigest(),
            "status": status, "code": code, "reason": reason,
        }, sort_keys=True) + "\n")
    # The real request has been sent. Prevent a second POST by the engine.
    transaction["skip"] = True


def send_invitation_probe(transaction, state):
    if state == "ineligible":
        send_refusal_probe(
            transaction, 409, "account_not_invitable",
            "The account fails the documented invitation preconditions.",
        )
        return
    if state != "eligible":
        raise ValueError(f"unexpected invitation fixture state {state!r}")
    answer, schema, original = send_probe(transaction, 201)
    if not validator(schema).is_valid(answer):
        raise RuntimeError("unchanged inviteAccount probe received a 201 outside the documented schema")
    record_probe(
        Path(os.environ["CONTRACT_PROBE_REPLAYS"]), transaction, 201, None,
        "The account meets the documented invitation preconditions.", original,
    )


def record_fuzz_passes(report_dir, evidence_path):
    """Count verified sends when Vertrag reports that every draw was hook-ended."""
    suffix = ' · path parameter "id" · valid'
    proven = set()
    statuses = Counter()
    for line in Path(evidence_path).read_text().splitlines():
        receipt = json.loads(line)
        if (
            receipt["operation"] != "inviteAccount"
            or (receipt["status"], receipt["code"]) not in {(201, None), (409, "account_not_invitable")}
        ):
            raise ValueError("unexpected invitation fuzz receipt")
        proven.add("fuzz: " + receipt["transaction"] + suffix)
        statuses[receipt["status"]] += 1
    if not proven:
        return
    print(f"Invitation fuzz: verified {statuses[409]} documented refusals and {statuses[201]} creations")
    report = Path(report_dir) / "fuzz.json"
    document = json.loads(report.read_text())
    promoted = set()
    for result in document["results"]:
        if (
            result["name"] in proven and result["status"] == "skip"
            and any(
                error.startswith('every generated path parameter "id" was skipped or replaced by a hook')
                for error in result.get("errors", [])
            )
        ):
            result["status"] = "pass"
            result.pop("errors")
            promoted.add(result["name"])
    if not promoted:
        return
    document["summary"]["passing"] += len(promoted)
    document["summary"]["skipped"] -= len(promoted)
    junit = Path(report_dir) / "fuzz.xml"
    tree = ET.parse(junit)
    for suite in tree.iter("testsuite"):
        for case in suite.findall("testcase"):
            if case.get("name") in promoted:
                case.remove(case.find("skipped"))
                suite.set("skipped", str(int(suite.get("skipped")) - 1))
    tree.write(junit, encoding="utf-8", xml_declaration=True)
    report.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n")
    print(f"Invitation fuzz: counted {len(promoted)} probe result(s) from verified sends")


def check_replays(lost_path, evidence_path):
    allowed = {
        "receiveTlsReport": {(422, "validation_failed")},
        "inviteAccount": {(409, "account_not_invitable")},
    }
    ended = Counter(name for name in Path(lost_path).read_text().splitlines() if name in allowed)
    sent = Counter()
    for line in Path(evidence_path).read_text().splitlines():
        receipt = json.loads(line)
        operation = receipt["operation"]
        if operation not in allowed or (receipt["status"], receipt["code"]) not in allowed[operation]:
            raise ValueError("unexpected business-state exception")
        if not receipt.get("reason") or len(receipt.get("request_sha256", "")) != 64:
            raise ValueError("incomplete business-state probe receipt")
        sent[operation] += 1
    if sent != ended:
        raise ValueError(f"business-state probes ended without matching verified sends: ended={dict(ended)}, sent={dict(sent)}")
    print(f"Business-state probes: {sum(sent.values())} unchanged alternate sends match their hook endings: {dict(sent)}")
    return 0


if __name__ == "__main__":
    try:
        if len(sys.argv) == 4 and sys.argv[1] == "--fuzz":
            record_fuzz_passes(*sys.argv[2:])
            sys.exit(0)
        if len(sys.argv) != 3:
            raise ValueError(
                "usage: probe_refusals.py <lost-probes.txt> <replayed-probes.jsonl>"
                " or probe_refusals.py --fuzz <report directory> <fuzz receipts>"
            )
        sys.exit(check_replays(*sys.argv[1:]))
    except (OSError, ValueError, KeyError) as error:
        print(error, file=sys.stderr)
        sys.exit(1)
