"""docs/metric-inventory.tsv must match the code, the alert rules and the promtool tests (#2117 AC01).

The inventory lists every metric and alert #1579 asks for. A row that says
"present" has to be true: the metric is in its implementation file, has a Go
test file, and each alert is in the rules file with a promtool case that fires
and one that stays quiet. Every alert in the rules file must be listed. Rows
that say missing, partly or decision-open must name their gap.
"""

import csv
from pathlib import Path
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[2]
STATES = {"present", "partly", "missing", "decision-open"}
RULES = ROOT / "helm/restmail/files/alerting-rules.yml"


def rows():
    with (ROOT / "docs/metric-inventory.tsv").open(newline="") as f:
        return list(csv.DictReader(f, delimiter="\t"))


def paths(cell):
    return [p for p in (cell or "").split(",") if p]


def rule_alerts():
    groups = yaml.safe_load(RULES.read_text())["groups"]
    return [r["alert"] for g in groups for r in g["rules"] if "alert" in r]


def promtool_cases():
    firing, quiet = {}, {}
    for path in sorted((ROOT / "helm/restmail/tests").glob("*-alerts-test.yml")):
        rel = str(path.relative_to(ROOT))
        for test in yaml.safe_load(path.read_text())["tests"]:
            for case in test.get("alert_rule_test") or []:
                side = firing if case.get("exp_alerts") else quiet
                side.setdefault(case["alertname"], set()).add(rel)
    return firing, quiet


class MetricInventory(unittest.TestCase):
    def test_rows_are_well_formed(self):
        seen = set()
        for row in rows():
            self.assertNotIn(row["id"], seen, "duplicate id")
            seen.add(row["id"])
            self.assertIn(row["kind"], {"metric", "alert"}, row["id"])
            self.assertIn(row["state"], STATES, row["id"])
            if row["state"] != "present":
                self.assertTrue(row.get("remaining gap"), f"{row['id']}: {row['state']} needs a gap")

    def test_every_listed_file_exists(self):
        for row in rows():
            for col in ("implementation", "go proof", "promtool proof"):
                for p in paths(row[col]):
                    self.assertTrue((ROOT / p).is_file(), f"{row['id']}: {col} {p} not found")

    def test_present_metrics_are_implemented_and_tested(self):
        for row in rows():
            if row["kind"] != "metric" or row["state"] != "present":
                continue
            name = row["name"]
            sources = "".join((ROOT / p).read_text() for p in paths(row["implementation"]))
            self.assertIn(f'"{name}"', sources, f"{row['id']}: {name} is not defined")
            self.assertTrue(paths(row["go proof"]), f"{row['id']}: present metric has no Go test")

    def test_present_alerts_are_in_the_rules_and_fire_and_recover(self):
        in_rules = set(rule_alerts())
        firing, quiet = promtool_cases()
        for row in rows():
            if row["kind"] != "alert" or row["state"] != "present":
                continue
            name, proof = row["name"], set(paths(row["promtool proof"]))
            self.assertIn(name, in_rules, f"{row['id']}: {name} is not in alerting-rules.yml")
            self.assertTrue(proof & firing.get(name, set()), f"{row['id']}: no promtool case fires {name} in {sorted(proof)}")
            self.assertTrue(proof & quiet.get(name, set()), f"{row['id']}: no promtool case keeps {name} quiet in {sorted(proof)}")

    def test_every_rule_in_the_rules_file_is_listed(self):
        listed = {r["name"] for r in rows() if r["kind"] == "alert"}
        self.assertEqual(sorted(set(rule_alerts()) - listed), [], "alerts missing from docs/metric-inventory.tsv")

    def test_the_per_domain_label_question_stays_a_decision(self):
        by_id = {r["id"]: r for r in rows()}
        self.assertEqual(by_id["m-per-domain"]["state"], "decision-open")


if __name__ == "__main__":
    unittest.main()
