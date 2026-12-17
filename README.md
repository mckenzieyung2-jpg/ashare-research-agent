# A-Share Research Agent

**Research-only A-share quantitative backtesting engine, risk-gate runtime, evidence-DAG pipeline, and 48-tool AI agent skill framework.**

> **`BACKTEST / RESEARCH ONLY` · `NO REAL ORDERS` · `NO BROKER KEYS` · `NOT FINANCIAL ADVICE`**
>
> All market data ingestion, strategy backtests, shadow validations, and agent tool routes operate strictly in research and paper-simulation mode. Autonomous live order execution is intentionally unsupported.

---

## System Architecture

```mermaid
flowchart TB
    U[CLI / AI Agent Runtime<br/>index.js · openclaw_wrapper.js] --> P[Operating Protocol & Mutation Guards<br/>config/agent_operating_protocol.json]
    P --> T[48-Tool Capability Surface<br/>openclaw.skill.json]
    T --> D[Market Data & Integrity Layer<br/>data_provider · bar_integrity · bar_liquidity · daily_bar_cache]
    T --> B[Next-Bar-Open Backtest Engine<br/>backtest.js · a_share_limits.js · backtest_decision_trace.js]
    T --> R[Research Pipeline & Evidence DAG<br/>research_pipeline/ · market_ecology.js · worldlens_adapter.js]
    B --> S[Atomic JSON Store & Secret Redaction<br/>atomic_json_store.js · redact_secrets.js]
    R --> S
```

---

## Core Engineering Highlights

- **Look-Ahead-Free A-Share Backtesting (`backtest.js`, `a_share_limits.js`, `bar_integrity.js`)**
  - Signals confirmed at bar `T` close execute at bar `T+1` open (`fill_rule=next_bar_open`), exposing `signal_date` and `reference_price` with dedicated regression tests proving signal bar and fill bar separation.
  - Enforces A-share board-specific price limits (Main Board ±10%, ChiNext / STAR ±20%, BSE / Beijing Stock Exchange ±30%), liquidity gates, and `bar_cross` fill matching.
- **Auditable Evidence DAG & Decision Lifecycle (`research_pipeline/`, `research/market_ecology.js`)**
  - Freezes dataset snapshots into deterministic run signatures before fan-out, executes symbol evidence lanes in parallel, and supports checkpoint resumption.
  - Distinguishes `missing`, `measured zero`, `degraded`, `failed`, and `withheld` evidence semantics across immutable bundles (`research_evidence_bundle.v1`, `research_decision.v1`, `decision_evaluation.v1`).
- **Counterfactual Shadow Validation & Admission Gates (`worldlens_adapter.js`, `research/portfolio_shadow_validation.js`)**
  - Evaluates external signal overlays counterfactually in shadow mode with deterministic 10-day admission gates, rolling 20-day retirement gates, and hard `SELL` safety rules that cannot be overridden by positive overlays.
- **Machine-Auditable Agent Operating Protocol (`config/agent_operating_protocol.json`, `docs/AGENT_OPERATING_PROTOCOL.md`)**
  - Declarative intent routing, minimum-sufficient tool chains, read-only reconciliation previews (`apply=false`), and explicit confirmation guards for any state mutation—verified by `documentation_contract.test.js`.
- **Zero-Dependency Node.js Core & Atomic Persistence (`atomic_json_store.js`, `redact_secrets.js`)**
  - Pure Node.js (`>= 18`) core with atomic temp-file-and-rename JSON persistence and automatic credential redaction in logs/subprocesses.

---

## Documentation

| Topic | File |
| --- | --- |
| **Canonical Framework Manual (Architecture & Contracts)** | [`docs/FRAMEWORK_MANUAL.md`](docs/FRAMEWORK_MANUAL.md) |
| **Agent Operating Protocol & Mutation Guards** | [`docs/AGENT_OPERATING_PROTOCOL.md`](docs/AGENT_OPERATING_PROTOCOL.md) |
| **Tool Runtime & Skill Manifest (48 tools)** | [`SKILL.md`](SKILL.md) · [`openclaw.skill.json`](openclaw.skill.json) |
| **Market Ecology & Strategy Admission Contracts** | [`docs/MARKET_ECOLOGY_CONTRACT.md`](docs/MARKET_ECOLOGY_CONTRACT.md) · [`docs/STRATEGY_ADMISSION_PROTOCOL.md`](docs/STRATEGY_ADMISSION_PROTOCOL.md) |
| **CLI & Wrapper Reference** | [`OPENCLAW_USER_GUIDE.md`](OPENCLAW_USER_GUIDE.md) |
| **Configuration & Changelog** | [`CONFIG.md`](CONFIG.md) · [`FRAMEWORK_CHANGELOG.md`](FRAMEWORK_CHANGELOG.md) |

---

## Quick Start

Requires **Node.js >= 18** (Python 3 optional for auxiliary quantitative/plotting scripts).

```bash
# Copy safe default configuration (kept out of Git)
cp config.example.json config.json

# Run core verification suite (backtest, limits, atomic store, contracts, shadow gates)
npm run test:core

# Explore CLI research commands (uses mock fallback if offline)
node index.js data
node index.js signal 600519.SH
node index.js scan-top 10
node index.js agent-summary
```

Agent wrapper invocation:

```bash
node openclaw_wrapper.js signal '{"symbol":"600519.SH"}'
node openclaw_wrapper.js best_candidates_chat '{"top_n":3,"max_symbols":20}'
```

---

## License

MIT — Research and educational use only.
