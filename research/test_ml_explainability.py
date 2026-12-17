#!/usr/bin/env python3
"""Unit tests for LightGBM pred_contrib explainability reconstruction."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUNNER = ROOT / "research" / "ml_lgbm_runner.py"
VENV_PY = ROOT / ".venv" / "bin" / "python3"
PYTHON = str(VENV_PY if VENV_PY.exists() else sys.executable)


def _synthetic_rows(n=220, n_features=6):
    rows = []
    for i in range(n):
        row = {"date": f"2024-{(i % 12) + 1:02d}-{(i % 28) + 1:02d}", "future_return_5d": 0.001 * ((i % 7) - 3)}
        for f in range(n_features):
            row[f"f{f}"] = float((i + f) % 11) / 10.0 - 0.5
        rows.append(row)
    return rows


class PredContribTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            import lightgbm  # noqa: F401
            import numpy  # noqa: F401
            import sklearn  # noqa: F401
        except ImportError:
            raise unittest.SkipTest("lightgbm/sklearn/numpy not installed in this Python")

    def _run(self, payload):
        proc = subprocess.run(
            [PYTHON, str(RUNNER)],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            timeout=120,
            cwd=str(ROOT),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        line = proc.stdout.strip().splitlines()[-1]
        return json.loads(line)

    def test_contribution_reconstructs_prediction(self):
        feature_names = [f"f{i}" for i in range(6)]
        rows = _synthetic_rows()
        n = len(rows)
        payload = {
            "feature_names": feature_names,
            "rows": rows,
            "splits": {
                "train": list(range(0, 140)),
                "validation": list(range(145, 175)),
                "test": list(range(180, n - 1)),
            },
            "lightgbm": {"n_estimators": 40, "num_leaves": 15, "learning_rate": 0.05, "seed": 7},
            "latest_index": n - 1,
            "explain": True,
            "symbol": "TEST.SH",
            "use_optuna": False,
            "save_model": False,
        }
        out = self._run(payload)
        self.assertTrue(out.get("ok"), out)
        exp = out.get("explainability") or {}
        self.assertTrue(exp.get("available"), exp)
        local = exp["local_latest"]
        self.assertTrue(local.get("available"))
        pred = local["predicted_return"]
        baseline = local["baseline_value"]
        contrib_sum = local["contribution_sum"]
        recon = baseline + contrib_sum
        self.assertLess(abs(recon - pred), 1e-5)
        self.assertLess(local["reconstruction_error"], 1e-5)
        for item in local["top_positive_drivers"]:
            self.assertGreater(item["contribution"], 0)
            self.assertEqual(item["direction"], "positive")
        for item in local["top_negative_drivers"]:
            self.assertLess(item["contribution"], 0)
            self.assertEqual(item["direction"], "negative")
        # Direction is contribution-based, not feature-sign-based.
        for item in local["contributions"]:
            if item["contribution"] > 0:
                self.assertEqual(item["direction"], "positive")
            elif item["contribution"] < 0:
                self.assertEqual(item["direction"], "negative")

    def test_explain_disabled_is_explicit(self):
        feature_names = [f"f{i}" for i in range(4)]
        rows = _synthetic_rows(n=180, n_features=4)
        payload = {
            "feature_names": feature_names,
            "rows": rows,
            "splits": {
                "train": list(range(0, 100)),
                "validation": list(range(105, 130)),
                "test": list(range(135, 170)),
            },
            "lightgbm": {"n_estimators": 20, "seed": 1},
            "latest_index": 170,
            "explain": False,
            "use_optuna": False,
        }
        out = self._run(payload)
        self.assertTrue(out.get("ok"))
        exp = out.get("explainability") or {}
        self.assertFalse(exp.get("available"))
        self.assertEqual(exp.get("reason"), "explain_disabled")


if __name__ == "__main__":
    unittest.main()
