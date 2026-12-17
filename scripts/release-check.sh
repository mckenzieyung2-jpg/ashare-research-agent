#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

cd "$ROOT"

node -e "const m=require('./openclaw.skill.json'); if(m.entrypoint.file!=='openclaw_wrapper.js') process.exit(1)"
test -f openclaw_wrapper.js
node --test backtest.test.js
node --test capability_contract.test.js research_pipeline/tradingagents_baseline.test.js
node --test research/signal_review/signal_review.test.js
bash scripts/check-environment.sh

echo "OK: Gabriella release checks passed."
