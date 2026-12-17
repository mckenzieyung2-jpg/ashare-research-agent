# Dependency contract

Gabriella's JavaScript runtime uses Node.js built-ins only. `package.json` and
`package-lock.json` therefore describe a zero-install Node runtime and provide
stable test and release commands.

Python dependencies are split by responsibility:

- `requirements-core.txt`: market data and tabular processing required by the
  normal research/scanner paths.
- `requirements-ml.txt`: optional ML research stack.
- `requirements.txt`: complete production research runtime.
- `requirements-dev.txt`: production runtime plus tests.

Version ranges deliberately block unreviewed major-version upgrades while
remaining portable across the Mac executor and the fuller Mac mini runtime.
Do not replace or rebuild either machine's `.venv` during synchronization.

To inspect an existing repository-local environment without modifying it:

```bash
bash scripts/check-environment.sh
```

To create a fresh environment on a new machine, only after confirming no
reusable environment exists:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Dependency installation is an operator action. Release and synchronization
scripts never install packages or copy virtual environments.
