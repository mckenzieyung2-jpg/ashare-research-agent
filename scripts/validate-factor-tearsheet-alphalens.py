#!/usr/bin/env python3
"""Offline oracle check. Alphalens Reloaded is a dev-only dependency."""

import json
import subprocess
import sys
from pathlib import Path

import pandas as pd
from alphalens import performance


ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "research" / "fixtures" / "factor_tearsheet_oracle.json"
TOLERANCE = 1e-10


def main() -> int:
    fixture = json.loads(FIXTURE.read_text())
    internal = json.loads(subprocess.check_output(
        ["node", str(ROOT / "scripts" / "emit-factor-oracle-metrics.js"), str(FIXTURE)], text=True
    ))
    rows = fixture["rows"]
    frame = pd.DataFrame(rows)
    frame["date"] = pd.to_datetime(frame["date"], utc=True)
    frame = frame.sort_values(["date", "factor", "symbol"])
    frame["factor_quantile"] = frame.groupby("date").cumcount() + 1
    factor_data = frame.set_index(["date", "symbol"])[["factor", "forward_return", "factor_quantile"]]
    factor_data = factor_data.rename(columns={"forward_return": "1D"})

    oracle_ic = performance.factor_information_coefficient(factor_data)["1D"]
    oracle_quantiles, _ = performance.mean_return_by_quantile(factor_data, demeaned=False)
    oracle_quantile_map = oracle_quantiles["1D"].to_dict()

    errors = []
    for row in internal["daily_rank_ic"]:
        value = float(oracle_ic.loc[pd.Timestamp(row["date"], tz="UTC")])
        if abs(value - row["rank_ic"]) > TOLERANCE:
            errors.append(f"rank_ic:{row['date']}:{row['rank_ic']}!={value}")
    for row in internal["mean_return_by_quantile"]:
        value = float(oracle_quantile_map[row["quantile"]])
        if abs(value - row["mean_forward_return"]) > TOLERANCE:
            errors.append(f"quantile:{row['quantile']}:{row['mean_forward_return']}!={value}")

    output = {
        "schema": "factor_tearsheet_alphalens_diff.v1",
        "oracle": "alphalens-reloaded",
        "fixture": str(FIXTURE.relative_to(ROOT)),
        "tolerance": TOLERANCE,
        "daily_rank_ic_count": len(oracle_ic),
        "quantile_count": len(oracle_quantile_map),
        "passed": not errors,
        "errors": errors,
    }
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(main())
