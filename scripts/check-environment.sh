#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOCAL_VENV_PY="$ROOT/.venv/bin/python3"
MANAGED_VENV_PY="$HOME/.openclaw/skills/ashare-trading-agent/.venv/bin/python3"
VENV_PY="${GABRIELLA_VENV_PY:-$LOCAL_VENV_PY}"

if [[ -z "${GABRIELLA_VENV_PY:-}" ]] && [[ -x "$MANAGED_VENV_PY" ]]; then
  if [[ ! -x "$VENV_PY" ]] || ! "$VENV_PY" -c 'import akshare, baostock, numpy, pandas, requests' >/dev/null 2>&1; then
    VENV_PY="$MANAGED_VENV_PY"
  fi
fi

if [[ ! -x "$VENV_PY" ]]; then
  echo "MISSING: $VENV_PY"
  echo "Set GABRIELLA_VENV_PY or create a local environment only after confirming no reusable .venv exists."
  exit 1
fi

echo "Reusing: $VENV_PY"
"$VENV_PY" --version
"$VENV_PY" - <<'PY'
import importlib

required = ("akshare", "baostock", "numpy", "pandas", "requests")
optional_ml = ("lightgbm", "sklearn", "optuna")

for name in required:
    module = importlib.import_module(name)
    print(name, getattr(module, "__version__", "version-unreported"))

for name in optional_ml:
    try:
        module = importlib.import_module(name)
        print(name, getattr(module, "__version__", "version-unreported"))
    except ModuleNotFoundError:
        print(f"OPTIONAL_MISSING: {name} (only required for ML tools)")
PY

if [[ -f "$ROOT/requirements.txt" ]]; then
  "$VENV_PY" -m pip check
fi

echo "Environment check passed; existing .venv was not modified."
