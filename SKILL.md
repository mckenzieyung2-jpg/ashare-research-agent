---
name: ashare-trading-agent
description: A-share BACKTEST/RESEARCH skill — data health, signals, MTF, scanner, alpha research, pairs, portfolio advice, paper trading. Call via openclaw_wrapper.js only.
metadata:
  {
    "openclaw":
      {
        "emoji": "📈",
        "requires": { "bins": ["node", "python3", "curl"] },
      },
  }
---

# A-share Trading Agent

## Governed parameters (v51)

- Use `parameter_optimize` to search `multi_factor` candidates with train-only selection, embargo, and frozen OOS walk-forward tests.
- Optimization outputs are always `experimental`; promotion to `validated` requires human review. `retired` sets cannot execute.
- `backtest` automatically resolves the latest validated scope match, or accepts an explicit `parameter_set_id`. Every result includes the effective parameters and SHA-256 parameter hash.
- Explicit `parameters` overrides are marked experimental runtime overrides and are never silently promoted.

## Safety Boundary

- **BACKTEST / RESEARCH ONLY** — NOT FINANCIAL ADVICE
- No real broker connection, no real orders, no API keys
- No margin / leverage / short selling
- Human review required before any real-world decision

## Skill Location & Entry

Managed path: `~/.openclaw/skills/ashare-trading-agent/`

```bash
node openclaw_wrapper.js <tool_name> '<json_arguments>'
```

Full tool schemas, groups, and runtime hints: **`openclaw.skill.json`**.
The current repository, Mac mini Runtime and Cursor manifests each expose
**48 tools**. The `research_pipeline_*` lifecycle tools are callable through the
manifest and wrapper. They create or review research artifacts only; they cannot
place orders or bypass the paper-trading boundary.

## Mandatory operating protocol

Before every tool call, classify the user's intent, object, time horizon,
existing evidence and the minimum sufficient tool chain. Read
**`docs/AGENT_OPERATING_PROTOCOL.md`** for the full routing and interpretation
contract. The auditable intent/guard map is
**`config/agent_operating_protocol.json`**.

Non-negotiable rules:

- Reuse a fresh, matching result before rerunning a heavy tool. Start with
  `summary`/`compact` and escalate only when a named evidence gap requires it.
- After every call, verify `ok/error`, provenance, timestamps, mock/degraded
  state, coverage, warnings and whether the requested conclusion fields exist.
- Do not automatically run every downstream module. Stop when the user's
  question is answered; otherwise name the next tool and the gap it would fill.
- `human_ledger` is the real human-fill fact source. `paper_state` is a local
  mirror and `ai_paper_state` is simulation. Never infer real holdings from
  Scanner, `agent_summary`, or paper state alone.
- Do not call `position_advice` in ordinary single-stock research. For real
  holdings: read `human_ledger`, preview `reconcile_positions` with
  `apply=false`, obtain explicit authorization before applying a mismatch, then
  run advice against the reconciled mirror.
- Only call `record_human_trade` when the user explicitly asks to record a fill
  and symbol, side, shares, price and date are known. Read the ledger afterward
  to verify the write.
- Market ecology and Strategy Router are shadow orchestration. MTF Entry state,
  Alpha, ML, long-growth buckets and scanner heat are evidence, not orders.
- `null`/`unavailable` is missing evidence, measured zero is zero, degraded is
  qualified evidence, and tool failure is not “no market signal.” Never fill
  absent evidence from an earlier run.

---

## Tool Groups (36 currently callable tools)

| Group | Tools |
|-------|--------|
| **data** | `data`, `quote`, `data_health` |
| **signal** | `signal`, `mtf_signal`, `sentiment` |
| **scanner** | `scan`, `scan_top`, `best_candidates`, `best_candidates_chat` |
| **research** | `backtest`, `compare`, `compare_basket`, `parameter_optimize`, `pit_universe`, `alpha_research`, `ml_alpha`, `ml_alpha_portfolio`, `long_growth_portfolio`, `correlation_matrix` |
| **pairs** | `pair_signal`, `pair_backtest`, `pair_universe` |
| **portfolio** | `sync_positions`, `reconcile_positions`, `position_advice` |
| **external context** | `worldlens_context`（同日 official，失败开放） |
| **paper_trading** | `paper_buy`, `paper_sell`, `journal`, `review` |
| **human** | `record_human_trade`, `human_ledger` |
| **summary / diagnostics** | `agent_summary`, `daily_post_market`, `full_pipeline_check` |
| **research lifecycle** | `research_pipeline_register`, `research_pipeline_list`, `research_pipeline_run`, `research_pipeline_promote`, `research_pipeline_experiments`, `research_pipeline_snapshot`, `research_pipeline_review`, `research_pipeline_incubate`, `research_pipeline_incubation_review`, `research_pipeline_decay_review`, `research_pipeline_retire` |

---

## Workflows

**单股分析:** `data_health` → 按问题选择 `quote` / `mtf_signal` / `alpha_research`；只有明确的真实持仓复核才进入 Human Ledger 对账与 `position_advice`。

**候选股筛选:** `scan_top`（默认 compact + `research_queue`）→ 对 queue 内标的 `alpha_research summary` → `agent_summary`

**市场生态（shadow）:** `scan_top` / `best_candidates` 同时返回 `market_ecology.v1` 与 `strategy_router.v1`，描述散户温度、追涨/恐慌/衰竭、游资龙头强度、接力意愿与题材集中度。该层只做研究编排和可视化，不改变 scanner 分数、Alpha/回测、参数集或订单；缺少跨日/板事件证据时必须保留 unavailable。

**策略准入与市场状态:** `strategy_router.admission_regime_selection` 使用 `strategy_admission_registry.v1` 把现有策略按 `trending_up / sideways / high_vol_down` 标成 `PREFERRED / ELIGIBLE / SUPPRESSED / BLOCKED / UNAVAILABLE`。概率主导度不足 0.55 或标签未知时必须返回 unavailable。该结果只选择研究候选；固定策略与动态 Router 的 OOS 对照通过前，不得自动改回测策略、参数、Scanner 分数或订单。退出评估在任何 regime 下都保持启用。

**长期科技成长组合:** `long_growth_portfolio`（半年到2年、科技成长、行业龙头、业绩支撑、商业逻辑、分仓）→ 只对 `core_candidates` / `satellite_candidates` 再做 `alpha_research summary`。这是独立工具，不会出现在旧的 `scanner_results.json` 里。

**scan_top 输出：** 默认 `output_mode=compact`（小 JSON + `research_queue`）。日常扫描优先 `{"limit":5,"max_symbols":20,"depth":"fast"}`。先读 `analysis_scope`：当前分数是技术/市场活跃度筛选，不是公司质量或基本面结论；再对候选运行 `alpha_research` 和 `mtf_signal`。必须先读 `interpretation_guard`：`can_say_killed_or_timeout=false` 时**禁止**说「扫描超时/被杀」；`has_mock_or_degraded_data=true` 时禁止用 mock/降级板块数据确认市场主线。

**tape/chase rule:** `tape_heat_score` means activity/crowding, not upside. If `intraday_return_pct >= 5.5`, `chase_risk_level=high`, `candidate_stage=extended`, or `realtime_overheat_penalty` is present, report “already extended, wait for pullback/next confirmation,” never “hot so buy.”

**MTF execution-state v2:** `mtf_signal` 的主语义是
`market_signal`（方向/强度）+ `execution_state`（Entry/Exit 状态）+
`confidence_decomposition`（证据可信度），不是旧 `action=BUY/HOLD/SELL`。
读取顺序：`execution_state.entry_state` → `setup_type/setup_quality` →
`extension_risk.veto_new_entry` → `execution_state.exit_state` →
`market_signal` → `confidence_decomposition`。固定 `near EMA20 <= 1.5%`
不再参与决策；改用 `distance_to_ema20_atr`。旧 `action` 仅兼容下游，已 deprecated。

**真实持仓复核:** `human_ledger` → `reconcile_positions {"apply":false}` → 展示差异并取得明确授权后才可 apply → `position_advice`。真实成交只有在用户明确要求记录且字段完整时才调用 `record_human_trade`。

## Output modes (v39)

CLI 支持 `summary` | `compact` | `full`（默认 full）。环境变量 `OPENCLAW_OUTPUT_MODE=summary` 也可全局生效。

```bash
node index.js alpha-research 600519.SH summary
node openclaw_wrapper.js alpha_research '{"symbol":"600519.SH","output_mode":"summary"}'
```

- **summary** — 一行文字结论（alpha 含 IC/情绪/警告/PE/PB/orient）
- **compact** — 精简 JSON（去掉 rolling IC 等大数组；含 `factor_orientation`、`liquidity_metrics`）
- **full** — 完整 JSON

## Alpha Research v41+ 字段

- `factor_orientation` — `selected`/`inverted`/`rank_ic_raw`/`orientation_unstable`
- `volume_enrichment.source` — `eastmoney_volume_merged` > `baostock_volume_merged` > `amount_turnover_inferred`
- `share_volume_usable_ratio` / `liquidity_metrics`
- `ic_weight_adjustment` — 弱 IC 时 multimodal 权重动态调整
- 扫描结果含 `factor_orientation`、`rank_ic`、`oriented_signal`（与 alpha_research 同向）

## Scanner 漏票排查 (v39)

- 配置 `scanner.watchlist_symbols`（如 `000027.SZ` 深圳能源）会 **强制进入预扫描池**
- 默认 `pre_sort_by: composite`（涨幅+成交额混合），`max_symbols_per_sector: 5`，`min_market_cap: 2B`
- 扫描 meta 查看 `universe_meta.funnel.watchlist_pinned` / `watchlist_missing`

## 配置说明

详见 **`CONFIG.md`**（config.json 字段速查）。

---

## Workflows (legacy detail)

| Tool | Key args |
|------|----------|
| `data` | optional default symbol |
| `quote` | `symbol` |
| `data_health` | `symbol`, **`use_case`** (see below) |
| `signal` / `mtf_signal` / `sentiment` | `symbol` |
| `scan_top` | `limit`, `max_symbols`, `scan_mode`, `depth`, `pre_pool_size`, `deep_scan_size` |
| `best_candidates` | `top_n`, `max_symbols` |
| `backtest` | `symbol`, `start_date`, `end_date`, `strategy` |
| `compare` | `symbol`, `start_date`, `end_date` |
| `compare_basket` | `symbols[]`, `start_date`, `end_date` |
| `alpha_research` | `symbol`, optional `start_date`/`end_date`, `factor_style` |
| `long_growth_portfolio` | `source=scan_top` or `symbols[]`, `limit`, `output_mode` |
| `pair_signal` / `pair_backtest` | `symbol_a`, `symbol_b`, dates for backtest |
| `pair_universe` | `top_n`, `max_symbols` |
| `sync_positions` | `positions[]`, optional `cash` |
| `position_advice` | reads synced `paper_state` (call `sync_positions` first) |
| `paper_buy` / `paper_sell` | `symbol`, `shares` |
| `record_human_trade` | `symbol`, `action`, `shares`, `price` |
| `agent_summary` | optional focus symbol |

---

## `data_health` — `use_case`

Pass **`use_case`** matching the downstream tool so source priority and mock policy match reality:

| use_case | When to use |
|----------|-------------|
| `backtest` | Before `backtest`, `compare`, `alpha_research` |
| `scan` | Before `scan` / `scan_top` / `best_candidates` |
| `mtf` | Before `mtf_signal` |
| `signal` | Before `signal` |
| `quote` | Before `quote` |
| `data` | General daily bar load |

**v35 mock policy:** `backtest`, `alpha_research`, `scan`, `mtf` **do not** silently fallback to mock. Check response fields:

- `mock_fallback_blocked`, `is_mock`, `degraded`
- `amount_vs_volume_warning` (Tencent: amount ≠ volume; `volume_usable_ratio` may be 0)
- `provider_field_schema`, `fallback_attempts`, `selected_source_reason`

Only `use_case=dev` or explicit allow can use mock when real providers fail.

---

## New Output Fields (agent must explain to user)

### Scanner (`scan` / `scan_top` / `best_candidates`)

**`score_components`** (all scan modes):

- `base_final_score` — composite before mode blend
- `mode_score` — mode-specific score
- `rank_score` — use for ranking when `sort_by=rank_score`
- `mode_reason` — e.g. `momentum_blend_40_60`, `value_multifactor_full`

**`value_score_components`** (when `scan_mode=value`):

- `valuation_score` — PE/PB
- `quality_score` — ROE, cashflow quality, dividend
- `growth_score` — revenue / profit growth
- `industry_relative_score` — vs industry peers in scan universe
- `confidence` — lower when `missing_fields` non-empty
- `missing_fields` — e.g. `roe`, `revenue_growth`; **do not** treat as high-conviction value if confidence low
- `value_fallback: true` — fundamentals unavailable; fell back to momentum proxy

### Long Growth Portfolio (`long_growth_portfolio`)

Use this when the user asks for 半年到2年持仓、科技成长、行业龙头、有业绩支撑、商业逻辑、分仓、核心仓/卫星仓/观察名单.

```bash
node openclaw_wrapper.js long_growth_portfolio '{"source":"scan_top","limit":8,"output_mode":"compact"}'
node openclaw_wrapper.js long_growth_portfolio '{"symbols":["600522.SH","600498.SH"],"limit":2,"output_mode":"compact"}'
```

Read order:

- `portfolio_summary`
- `core_candidates`
- `satellite_candidates`
- `watchlist`
- `reject_list`
- `risk_summary`

Each stock may include:

- `expected_cagr` / `expected_cagr_pct` — conservative expected annual profit CAGR, not a guaranteed return.
- `profit_base` / `profit_forecast_2y` — two-year profit projection when a usable profit base exists; if missing, report the gap instead of inventing a number.
- `profit_forecast_confidence` / `forecast_assumptions` — explain the model assumptions in plain language.
- `kill_conditions` — hard exit conditions for removing the stock from the long-growth portfolio.
- `reduce_conditions` — softer derisking conditions; do not confuse with hard sell rules.

Rules:

- `long_growth_score` is long-term quality, not a buy signal.
- `entry_timing_score` only affects entry pacing.
- Reports must include expected CAGR/profit forecast confidence and kill conditions for core/satellite names.
- Kill conditions override bucket labels: if the business thesis is falsified, do not keep calling it a core holding.
- `fundamentals_snapshot.source=akshare_ths_financial_abstract` means basic data came from 同花顺, not Eastmoney.
- Eastmoney is disabled by default in fundamentals hot path; do not tell the user the module depends on Eastmoney.
- If `evidence_gaps` is large, say the evidence chain is incomplete instead of inventing business/fundamental facts.
- Do not look for this module inside old `scanner_results.json`; call the tool directly.

### Eastmoney Cache Safety

- `symbol_meta_cache.json` may contain historical `eastmoney_direct_fallback` / `akshare_em` entries from earlier failed or partial Eastmoney fetches.
- By default, scanner/fundamentals code must not trust Eastmoney-derived meta cache for scoring, valuation, industry, market cap, or long-growth evidence.
- `scan_top` is allowed to use fast quote/K-line/realtime overlay data for candidate ranking, but missing fundamentals must stay as gaps until `alpha_research` or `long_growth_portfolio` verifies them through non-Eastmoney providers.
- If a report mentions fundamentals, cite the actual `fundamentals_snapshot.source`; if the source is absent, say the scan is technical/flow driven rather than fundamental validated.

### `position_advice`

Per position **`decision_components`**:

- `trend_score`, `sentiment_score`, `risk_score`, `alpha_score`, `regime_score`
- `final_decision_score` — drives `suggested_action` before hard rules
- `hard_rule` — when present, explains override

**Action thresholds** (`final_decision_score`):

| Score | `suggested_action` |
|-------|---------------------|
| ≤ -60 | `REDUCE_OR_EXIT` |
| -60 … -25 | `REDUCE_RISK` |
| -25 … 15 | `HOLD_OBSERVE` |
| 15 … 45 | `HOLD_WAIT_CONFIRM` |
| > 45 | `HOLD_OR_ADD_ON_PULLBACK` |

**Hard rules (override score):** SELL signal → `REDUCE_OR_EXIT`; data quality < 70 → `REDUCE_RISK`; high-vol-down regime suppresses add-on-pullback.

**`position_warnings`** (top-level) and **`action_sheet_cn.warnings`** (per symbol):

- `limit_up_locked` — BUY blocked (涨停)
- `limit_down_locked` — SELL blocked (跌停)

### Data resolve (`backtest` / research paths)

- `is_mock`, `volume_usable`, `amount_vs_volume_warning` on bar payloads when relevant

---

## Examples

```bash
node openclaw_wrapper.js data_health '{"symbol":"600519.SH","use_case":"backtest"}'
node openclaw_wrapper.js mtf_signal '{"symbol":"600519.SH"}'
node openclaw_wrapper.js scan_top '{"limit":5,"max_symbols":20,"depth":"fast","output_mode":"compact"}'
node openclaw_wrapper.js best_candidates_chat '{"top_n":3}'
node openclaw_wrapper.js alpha_research '{"symbol":"600519.SH","factor_style":"scanner"}'
node openclaw_wrapper.js sync_positions '{"positions":[{"symbol":"600519.SH","shares":100,"avg_price":1650}],"cash":50000}'
node openclaw_wrapper.js position_advice '{}'
node openclaw_wrapper.js agent_summary '{}'
node openclaw_wrapper.js record_human_trade '{"symbol":"600519.SH","action":"BUY","shares":100,"price":1650.5,"note":"主观买入"}'
```
