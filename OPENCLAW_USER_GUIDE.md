# OpenClaw A-share Trading Agent User Guide

This guide explains how to use the local `ashare_trading_agent` skill from OpenClaw.

The skill is designed for A-share research, real-time quote checks, technical signals, scanner ranking, backtesting, and local paper trading.

It is **not** a real trading system.

## Safety First

- `BACKTEST / RESEARCH ONLY`
- `NOT FINANCIAL ADVICE`
- No real broker connection.
- No real orders.
- No broker API keys.
- No `.env` loading.
- No margin, leverage, short selling, or intraday high-frequency trading.
- `paper_buy` and `paper_sell` only write local simulation files.

Human review is required before any real-world trading decision.

## Skill Location

In this workspace:

```bash
~/.openclaw/skills/ashare_trading_agent/
```

Typical OpenClaw local skill location:

```bash
~/.openclaw/skills/ashare_trading_agent/
```

## Files OpenClaw Uses

- `openclaw.skill.json`: skill manifest. It declares tool names, parameters, outputs, and safety rules.
- `openclaw_wrapper.js`: stable wrapper entrypoint for OpenClaw.
- `index.js`: underlying CLI entrypoint used by the wrapper.
- `config.json`: data mode, risk limits, symbols, scanner pool settings.

OpenClaw should call the wrapper rather than calling internal modules directly.

## Wrapper Usage

Run from the skill folder:

```bash
node openclaw_wrapper.js <tool_name> '<json_arguments>'
```

Example:

```bash
node openclaw_wrapper.js quote '{"symbol":"600519.SH"}'
```

The wrapper returns a JSON envelope:

```json
{
  "ok": true,
  "tool": "quote",
  "command": "quote",
  "safety": "Read-only real-time quote; no paper or real orders...",
  "banner": "BACKTEST / RESEARCH ONLY",
  "not_financial_advice": true,
  "exit_code": 0,
  "stdout": "...",
  "stderr": ""
}
```

The actual tool result is inside `stdout`.

## Recommended OpenClaw Workflow

1. Check data availability:

```bash
node openclaw_wrapper.js data_health '{"symbol":"600519.SH"}'
```

2. Check real-time quote:

```bash
node openclaw_wrapper.js quote '{"symbol":"600519.SH"}'
```

3. Check technical signal:

```bash
node openclaw_wrapper.js signal '{"symbol":"600519.SH"}'
```

4. Check multi-timeframe confirmation:

```bash
node openclaw_wrapper.js mtf_signal '{"symbol":"600519.SH"}'
```

5. Check display-only sentiment:

```bash
node openclaw_wrapper.js sentiment '{"symbol":"600519.SH"}'
```

6. Scan candidates:

```bash
node openclaw_wrapper.js best_candidates_chat '{"top_n":3,"max_symbols":30}'
```

7. If you only want simulation, place a local paper trade:

```bash
node openclaw_wrapper.js paper_buy '{"symbol":"000001.SZ","shares":100}'
```

8. Review local paper state:

```bash
node openclaw_wrapper.js agent_summary '{}'
```

## Real-Time Quote

Use `quote` for near real-time A-share quote snapshots.

```bash
node openclaw_wrapper.js quote '{"symbol":"600519.SH"}'
```

The current implementation uses AkShare spot quotes via `stock_zh_a_spot`.

Returned quote fields include:

- `symbol`
- `name`
- `last`
- `open`
- `high`
- `low`
- `prev_close`
- `volume`
- `amount`
- `pct_change`
- `date`
- `time`
- `provider`
- `mode`

If the real-time provider fails, the command falls back to mock data and marks the result as `source: "mock"`.

This quote source is suitable for research and human-style monitoring, but it is not exchange-grade Level-2 or broker-grade tick data.

## Tool Reference

### `data`

Loads default symbols and reports effective data sources.

```bash
node openclaw_wrapper.js data '{}'
```

No parameters.

### `data_health`

Checks AkShare, baostock, and mock availability.

```bash
node openclaw_wrapper.js data_health '{"symbol":"600519.SH"}'
```

Parameters:

- `symbol`: optional A-share symbol. Default: `600519.SH`.

### `quote`

Fetches a near real-time quote.

```bash
node openclaw_wrapper.js quote '{"symbol":"600519.SH"}'
```

Parameters:

- `symbol`: required. Format: `000000.SH` or `000000.SZ`.

### `signal`

Computes a technical signal using EMA, MACD, and volatility. Output includes **`confidence`** (`score` 0–100, `level`, `factors`).

```bash
node openclaw_wrapper.js signal '{"symbol":"600519.SH"}'
```

Parameters:

- `symbol`: required.

Output includes `action`, `source`, `reasons`, and `indicators`.

### `mtf_signal`

Checks multi-timeframe confirmation before considering an entry or exit.

```bash
node openclaw_wrapper.js mtf_signal '{"symbol":"600519.SH"}'
```

Parameters:

- `symbol`: required.

Core idea:

- Daily bars judge the major trend direction.
- 60-minute bars advance through an Entry state machine.
- Pullback and breakout are separate setup families.
- A weighted extension-risk function can explicitly veto a new entry.

Read the v2 output in this order:

1. `execution_state.entry_state` and `setup_type`;
2. `extension_risk.veto_new_entry`;
3. `execution_state.exit_state`;
4. `market_signal.signal_direction/signal_strength`;
5. `confidence_decomposition.evidence_confidence`.

EMA20 distance is normalized by hourly ATR, not a fixed 1.5 percent band.
Pullback confirmation uses a composite rebound score; breakout confirmation
requires resistance margin, volume, strong close and no chase veto.

The top-level `action=BUY/HOLD/SELL` field is deprecated compatibility output.
This tool has no position context, so `position_action=NONE`; it cannot decide
OPEN/ADD/HOLD/REDUCE/EXIT by itself.

This tool is read-only. It does not place paper or real orders.

### `sentiment`

Returns display-only sentiment summary. News is fetched per symbol (Sina finance page scrape first, AkShare Eastmoney `stock_news_em` fallback, then mock). Optional DeepSeek scoring when `DEEPSEEK_API_KEY` or skill-local `.deepseek_api_key` is set (`config.sentiment.source` should be `deepseek`).

```bash
export DEEPSEEK_API_KEY=your_key   # optional
node openclaw_wrapper.js sentiment '{"symbol":"600519.SH"}'
```

Parameters:

- `symbol`: required.

Config (`config.json` → `sentiment`): `news_priority`, `cache_ttl_minutes`, `deepseek_on_scan` (`always` | `cache_only` | `off` for scanner cost control).

This does not affect paper execution.

### `scan`

Scans a filtered A-share main-board pool and writes `scanner_results.json`.

```bash
node openclaw_wrapper.js scan '{"max_symbols":30,"detail_level":"detailed"}'
```

Parameters:

- `max_symbols`: optional integer, 1 to 200. Default: `config.scanner.default_max_symbols` (20).
- `detail_level`: optional, `compact` or `detailed`. Default: `detailed`.
- `pre_sort_by`: optional pre-scan funnel rank — `pct_chg` (momentum), `amount` (liquidity), `turnover`. Default: `pct_chg`.
- `min_amount`: optional daily amount floor in CNY before deep scan. Default: `50000000`.
- `max_symbols_per_sector`: optional; cap per industry in funnel (default `3`).
- `exclude_tech_names`: optional boolean (default `true`); set `false` to allow main-board tech-name stocks.
- `require_volume_surprise`: optional boolean (default `true`); candidates must have `volume_ratio > 1.5`.

### `scan_top`

Scans and returns top-ranked rows.

```bash
node openclaw_wrapper.js scan_top '{"limit":10,"max_symbols":30,"detail_level":"compact","scan_mode":"momentum","sort_by":"rank_score","pre_sort_by":"amount","min_amount":80000000}'
```

Parameters:

- `limit`: optional integer, 1 to 100. Default: `10`.
- `max_symbols`: optional integer, 1 to 200. Default: `max(limit, 20)`.
- `detail_level`: optional, `compact` or `detailed`.
- `scan_mode`: optional. `default`, `momentum`, `value`, `breakout`, `volume_price`.
- `sort_by`: optional. `final_score`, `rank_score`, `recent_return_5d`, `volume_ratio`, `volatility`, `mode_score`.
- `pre_sort_by` / `min_amount`: same pre-scan funnel as `scan` (bulk spot snapshot before factor scoring).

Pre-scan funnel vs deep rank: `pre_sort_by` chooses which symbols enter the expensive `buildScanRow` pass; `sort_by` still controls final ranked output after factor scoring. Elasticity filters (`max_market_cap`, `min_turnover_pct`) and sector caps run in the funnel; deep scan adds BB/RSI momentum + ATR zombie filter.

### `best_candidates`

Returns ranked candidate picks with reasons and cautions.

```bash
node openclaw_wrapper.js best_candidates '{"top_n":5,"max_symbols":30}'
```

Parameters:

- `top_n`: optional integer, 1 to 50. Default: `5`.
- `max_symbols`: optional integer, 1 to 200. Default: `max(top_n, 20)`.

### `best_candidates_chat`

Returns a chat-friendly recommendation summary.

```bash
node openclaw_wrapper.js best_candidates_chat '{"top_n":3,"max_symbols":30}'
```

Parameters:

- `top_n`: optional integer, 1 to 20. Default: `3`.
- `max_symbols`: optional integer, 1 to 200. Default: `max(top_n, 20)`.

Use this when OpenClaw needs a natural-language answer for the user.

### `paper_buy`

Simulates a buy in the local paper account.

```bash
node openclaw_wrapper.js paper_buy '{"symbol":"000001.SZ","shares":100}'
```

Parameters:

- `symbol`: required.
- `shares`: required integer. Must be at least `100` and a multiple of `100`.

This only updates local simulation files.

### `paper_sell`

Simulates a sell in the local paper account.

```bash
node openclaw_wrapper.js paper_sell '{"symbol":"000001.SZ","shares":100}'
```

Parameters:

- `symbol`: required.
- `shares`: required positive integer.

The local T+1-like guard still applies.

### `journal`

Reads the local paper trade journal.

```bash
node openclaw_wrapper.js journal '{}'
```

No parameters.

### `review`

Summarizes local paper trading activity.

```bash
node openclaw_wrapper.js review '{}'
```

No parameters.

PnL-related fields are simulation placeholders.

### `agent_summary`

Builds a compact agent-facing summary (text + JSON).

```bash
node openclaw_wrapper.js agent_summary '{}'
```

Key JSON fields (v25+): `current_positions.human_real_positions` / `agent_incubated_positions`, `recent_trades.human_ledger` / `agent_paper`, `dual_track`, `portfolio_allocation`. Legacy flat fields: `recent_trades_legacy`, `current_positions.merged_positions`.

Paper trades (`paper_buy`/`paper_sell`) update `ai_paper_state.json`; human mirror stays in `paper_state.json` via `sync_positions`.

See `FRAMEWORK_CHANGELOG.md` for version history.

### `backtest`

Runs one strategy on one symbol over a date range.

```bash
node openclaw_wrapper.js backtest '{"symbol":"000001.SZ","start_date":"2026-02-01","end_date":"2026-04-30","strategy":"ema_macd_vol"}'
```

Parameters:

- `symbol`: required.
- `start_date`: required, `YYYY-MM-DD`.
- `end_date`: required, `YYYY-MM-DD`.
- `strategy`: optional. Supported: `ema_macd_vol`, `ma_cross_10_30`, `momentum_20`, `mean_reversion`, `breakout`, `multi_factor`.

Backtest metrics include Sharpe, Sortino, Calmar, profit factor, win/loss streaks, and Alpha/Beta vs buy-and-hold baseline.

### `compare`

Compares registered strategies on one symbol.

```bash
node openclaw_wrapper.js compare '{"symbol":"000001.SZ","start_date":"2026-02-01","end_date":"2026-04-30"}'
```

Parameters:

- `symbol`: required.
- `start_date`: required.
- `end_date`: required.

### `compare_basket`

Compares registered strategies across multiple symbols.

```bash
node openclaw_wrapper.js compare_basket '{"symbols":["600519.SH","000001.SZ"],"start_date":"2026-02-01","end_date":"2026-04-30"}'
```

Parameters:

- `symbols`: required non-empty array.
- `start_date`: required.
- `end_date`: required.

### `correlation_matrix`

Pairwise **price return** correlation (Pearson + Spearman) for pairs-trading research.

```bash
node openclaw_wrapper.js correlation_matrix '{"symbols":["600519.SH","000001.SZ","002594.SZ"],"days":120}'
```

Parameters:

- `symbols`: required array (minimum two symbols).
- `days`: optional lookback, default `120`.

Returns `{ ok, tool, data, error, metadata }` with correlation matrix and low/negative correlation candidate pairs.

### `daily_post_market`

Builds `daily_context_packet.json` for OpenClaw agent cold-start (scanner top-K + pairs + sentiment alerts).

```bash
node openclaw_wrapper.js daily_post_market '{"max_symbols":30,"scan_top_k":5,"pairs_top_k":10}'
```

## Data Modes

Configured in `config.json`:

- `real_preferred`: real data first, mock fallback.
- `real_only`: strict real data only, no mock fallback.
- `mock`: force mock data.

Daily bars currently prefer:

```text
AkShare Tencent source -> baostock -> mock
```

Real-time quote currently uses:

```text
AkShare spot quote -> mock fallback
```

Multi-timeframe confirmation currently uses:

```text
Daily bars: AkShare Tencent -> baostock -> mock
60-minute bars: AkShare stock_zh_a_hist_min_em(period="60") -> mock hourly fallback
```

## Symbol Format

Use normalized A-share symbols:

- Shanghai: `600519.SH`
- Shenzhen: `000001.SZ`

The wrapper validates this format before calling the CLI.

## Scanner Pool

The scanner can use multiple stock-pool sources:

1. AkShare stock list.
2. `stock_pool_cache.json`.
3. Configured local pool file from `config.json`.
4. Built-in fixed fallback list.

The default local pool file is:

```text
stock_pool.sample.json
```

For broader scans, expand this file or replace it with your own pool file and update `scanner_pool_file` in `config.json`.

## Troubleshooting

### `source` is `mock`

The real provider failed or `data_mode` is set to `mock`.

Check provider health:

```bash
node openclaw_wrapper.js data_health '{"symbol":"600519.SH"}'
```

### AkShare Fails

Common causes:

- Network issue.
- Upstream endpoint changed.
- Public quote endpoint rate-limited or blocked.
- Python environment missing `akshare`.

The skill falls back to mock unless `data_mode` is `real_only`.

### baostock Is Slow

baostock is installed in local `.venv` and used as a fallback for daily bars. It may be slower or less reliable depending on network conditions.

It is not currently the preferred source because recent local tests showed AkShare Tencent daily bars were faster and more stable.

### OpenClaw Gets JSON In `stdout`

This is expected. The wrapper returns a JSON envelope, and the underlying CLI result is stored as a string in `stdout`.

OpenClaw should parse the wrapper JSON first, then parse or display `stdout` depending on the tool.

## Example User Prompts For OpenClaw

- "Check real-time quote for 600519.SH."
- "Show me the technical signal and sentiment for 000001.SZ."
- "Use multi-timeframe confirmation on 600519.SH and explain whether this is a pullback entry or a chase."
- "Scan the top 30 A-share candidates and summarize the top 3."
- "Run a backtest for 000001.SZ from 2026-02-01 to 2026-04-30."
- "Paper buy 100 shares of 000001.SZ if risk checks pass."
- "Give me an agent summary of current paper account state."

## Recommended Guardrails For Agents

- Always show `NOT FINANCIAL ADVICE`.
- Always disclose when `source` is `mock`.
- Do not call `paper_buy` or `paper_sell` without explicit user intent.
- Prefer `quote`, `signal`, `sentiment`, and `best_candidates_chat` before any paper trade.
- Treat scanner and sentiment results as research signals only.
- Never describe paper trades as real filled orders.
