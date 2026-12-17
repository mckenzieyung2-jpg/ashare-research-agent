# Gabriella A-share Tool and Frontend Routing Manual

This is the live operating contract for `ashare-trading-agent` v0.51.0. All commands run from `~/.openclaw/skills/ashare-trading-agent`:

```bash
node openclaw_wrapper.js <tool_name> '<json_arguments>'
```

Use only manifest tool names. Prefer compact outputs. Every result is ingested from the OpenClaw main session by the local bridge and displayed in the frontend module listed below.

## Frontend Modules

| Module | Purpose |
|---|---|
| `overview` | Connectivity, data health, quotes and whole-system diagnostics |
| `universe` | Candidate discovery, PIT universe and long-growth pools |
| `ecology` | Signals, sentiment, cross-sectional regime and pair relationships |
| `workbench` | Symbol-level Alpha evidence and research interpretation |
| `strategy` | ML, backtests, comparisons and governed parameter selection |
| `portfolio` | Human ledger, simulated positions and research-only advice |
| `pipeline` | Hypothesis lifecycle, experiments, reviews and retirement |

## Complete Tool Matrix

| Tool | Frontend | Purpose | Required / canonical arguments |
|---|---|---|---|
| `data` | overview | Load default daily market data | `{}` |
| `quote` | overview | Real-time quote | `{"symbol":"600519.SH"}` |
| `data_health` | overview | Verify provider, schema and mock policy | `{"symbol":"600519.SH","use_case":"quote|scan|mtf|backtest|alpha_research"}` |
| `agent_summary` | overview | Whole-agent research summary | `{}` |
| `full_pipeline_check` | overview | End-to-end read-only diagnostics | optional `symbol` |
| `scan` | universe | Detailed candidate scan | optional `max_symbols`, `depth` |
| `scan_top` | universe | Ranked compact opportunity pool | `{"limit":5,"max_symbols":20,"depth":"fast"}` |
| `best_candidates` | universe | Deterministic top candidates | optional `top_n`, `max_symbols` |
| `best_candidates_chat` | universe | Conversational candidate summary | optional `top_n`, `max_symbols` |
| `pit_universe` | universe | Point-in-time universe snapshot | `{"as_of":"YYYY-MM-DD"}`; optional `refresh` |
| `long_growth_portfolio` | universe | 6m-2y core/satellite/watchlist research | `{"source":"scan_top","limit":8,"output_mode":"compact"}` or `symbols[]` |
| `signal` | ecology | Single-timeframe technical signal | required `symbol` |
| `mtf_signal` | ecology | Multi-timeframe execution state | required `symbol` |
| `sentiment` | ecology | Headline sentiment evidence | required `symbol` |
| `pair_signal` | ecology | Current pair relationship | required `symbol_a`, `symbol_b` |
| `pair_universe` | ecology | Discover candidate pairs | optional `top_n`, `max_symbols` |
| `correlation_matrix` | ecology | Aligned return correlations | required `symbols[]`; optional `days` |
| `daily_post_market` | ecology | Post-market scanner/pair report | optional `max_symbols`, `scan_top_k`, `pairs_top_k` |
| `alpha_research` | workbench | Factor IC, multimodal and evidence chain | required `symbol`; use `output_mode:"compact"` |
| `ml_alpha` | strategy | 5-day continuous-return ML forecast | required `symbol`; use `output_mode:"compact"` |
| `ml_alpha_portfolio` | strategy | Research-only portfolio ML aggregation | required `symbols[]`; optional `allocation` |
| `backtest` | strategy | Causal T+1 backtest | required `symbol`, `start_date`, `end_date`; optional `strategy` |
| `compare` | strategy | Compare registered strategies for one symbol | required `symbol`, dates |
| `compare_basket` | strategy | Compare across multiple symbols | required `symbols[]`, dates |
| `pair_backtest` | strategy | Historical pair backtest | required `symbol_a`, `symbol_b`, dates |
| `parameter_optimize` | strategy | Train-only selection and frozen OOS governance | required `symbol`, dates; strategy is `multi_factor` |
| `paper_buy` | portfolio | Local simulated buy only | required `symbol`, `shares` in 100-share lots |
| `paper_sell` | portfolio | Local simulated sell only | required `symbol`, `shares` |
| `sync_positions` | portfolio | Replace simulated position snapshot | required `positions[]`; optional `cash` |
| `reconcile_positions` | portfolio | Compare human ledger to simulated state | `{"apply":false}` unless human explicitly approves write |
| `record_human_trade` | portfolio | Record a human-reported fill | required `symbol`, `action`, `shares`, `price` |
| `human_ledger` | portfolio | Read human source-of-truth ledger | optional symbol/date filters and `limit` |
| `position_advice` | portfolio | Research advice from current position facts | `{}` |
| `journal` | portfolio | Read simulated research journal | `{}` |
| `review` | portfolio | Review simulated activity | `{}` |
| `research_pipeline_register` | pipeline | Register a new hypothesis | required `title`, `family` |
| `research_pipeline_list` | pipeline | List hypothesis registry | `{}` |
| `research_pipeline_run` | pipeline | Run experiment for a hypothesis | required `hypothesis_id`; provide `symbol` or `symbols[]` |
| `research_pipeline_promote` | pipeline | Promote reviewed experiment | required `hypothesis_id`, `experiment_id` |
| `research_pipeline_experiments` | pipeline | List experiments | optional `hypothesis_id` |
| `research_pipeline_snapshot` | pipeline | Read an existing artifact snapshot | required `snapshot_id`; never creates snapshots |
| `research_pipeline_review` | pipeline | Review hypothesis evidence | required `hypothesis_id` |
| `research_pipeline_incubate` | pipeline | Move experiment to incubation | required `hypothesis_id`, `experiment_id` |
| `research_pipeline_incubation_review` | pipeline | Review incubating hypothesis | required `hypothesis_id`; `apply_retire:false` by default |
| `research_pipeline_decay_review` | pipeline | Review evidence decay | required `hypothesis_id`; `apply_retire:false` by default |
| `research_pipeline_retire` | pipeline | Retire hypothesis after human decision | required `hypothesis_id`; optional `reason` |

## Standard Execution Flows

1. Single stock: `data_health(use_case=alpha_research)` → `quote` → `mtf_signal` → `alpha_research(compact)` → optional `backtest`.
2. Opportunity universe: `data_health(use_case=scan)` → `scan_top(compact)` → `alpha_research` only for `research_queue` symbols.
3. ML/OOS: `data_health(use_case=alpha_research)` → `ml_alpha(compact)` → `backtest` or `parameter_optimize` when requested.
4. Human holdings: `human_ledger` → `reconcile_positions(apply=false)` → `position_advice`. Never infer fills or mutate the ledger.
5. Hypothesis lifecycle: `register` → `run` → `experiments` → `review` → human-approved `promote/incubate/retire`.

## Failure Rules

- `Tool is not declared in manifest`: stop and select a manifest tool; never retry the internal name.
- `snapshot_id is required`: snapshots are read-only lookups; obtain an ID from pipeline artifacts first.
- Validation errors: correct the exact required argument once.
- Provider/degraded errors: preserve `stderr`, provider provenance and missing evidence in the frontend result.
- Large universes: never print full member arrays into chat. PIT returns a bounded preview while the complete snapshot remains in runtime storage.
