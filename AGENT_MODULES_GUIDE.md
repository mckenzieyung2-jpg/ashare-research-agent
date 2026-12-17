# A-share Trading Agent — 模块说明与 Agent 交互指南

> **BACKTEST / RESEARCH ONLY** — 非投资建议。本 skill 不接券商、不下真实单。

本文档面向 **OpenClaw Agent** 与维护者：说明各代码模块的职责，以及 Agent 应如何通过 `openclaw_wrapper.js` 调用工具、解读输出。

**契约真源（优先级从高到低）：**

1. `openclaw.skill.json` — 工具名、参数、安全边界、`agent_runtime_hints`
2. 本文档 — 模块地图与交互套路
3. `CONFIG.md` — `config.json` 字段速查
4. `FRAMEWORK_CHANGELOG.md` — 版本演进

---

## 1. Agent 唯一入口

```bash
cd ~/.openclaw/skills/ashare-trading-agent   # 或工作区 .openclaw/skills/ashare_trading_agent
node openclaw_wrapper.js <tool_name> '<json_arguments>'
```

**不要**直接 `require` 内部模块或绕过 wrapper 写 `paper_state.json`（除用户明确要求 CLI 运维）。

### 1.1 返回信封

```json
{
  "ok": true,
  "tool": "alpha_research",
  "command": "alpha-research",
  "safety": "...",
  "banner": "BACKTEST / RESEARCH ONLY",
  "not_financial_advice": true,
  "exit_code": 0,
  "stdout": "..."
}
```

- 解析结论时读 `stdout`（常为 summary 一行 + JSON）
- `ok: false` 时读 `error` / `stderr`，勿编造数据

### 1.2 输出模式 `output_mode`

| 模式 | 适用场景 |
|------|----------|
| `summary` | 对话默认：一行结论 |
| `compact` | 需要 JSON 但控制体积 |
| `full` | 审计、写报告、调试 |

```bash
node openclaw_wrapper.js alpha_research '{"symbol":"600519.SH","output_mode":"summary"}'
node openclaw_wrapper.js ml_alpha '{"symbol":"600519.SH","output_mode":"compact"}'
```

环境变量 `OPENCLAW_OUTPUT_MODE=summary` 可作全局默认。

---

## 2. 架构总览

```mermaid
flowchart TB
  subgraph entry [入口层]
    wrapper[openclaw_wrapper.js]
    cli[index.js]
  end
  subgraph data [数据层]
    dp[data_provider.js]
    rd[real_data.js / news_provider.js]
    fp[fundamentals_provider.js]
  end
  subgraph signal [信号层]
    se[signal_engine.js]
    mtf[multi_timeframe_signal.js]
    st[strategies.js]
  end
  subgraph scan [扫描层]
    ms[market_scanner.js]
    funnel[scanner_pool_funnel.js]
    bridge[research/scanner_factor_bridge.js]
  end
  subgraph research [研究层]
    ar[research/alpha_research_runner.js]
    ml[research/ml_alpha_engine.js]
    mlp[research/ml_alpha_portfolio.js]
  end
  subgraph portfolio [持仓层]
    pa[position_advisor.js]
    pe[paper_executor.js]
    hl[human_ledger.js]
  end
  wrapper --> cli
  cli --> data
  cli --> signal
  cli --> scan
  cli --> research
  cli --> portfolio
  research --> data
  scan --> data
```

---

## 3. 工具分组与模块对照

### 3.1 数据 `data` / `quote` / `data_health`

| 模块 | 作用 |
|------|------|
| `data_provider.js` | 按 `use_case` 路由日线/分钟线；质量评分；mock 策略 |
| `real_data.js` | AkShare / 东财 / Baostock / 腾讯 等 Python 子进程拉数 |
| `market_data_provider.js` | 行情抽象 |
| `python_subprocess_env.js` | 代理/NO_PROXY 环境 |

| 工具 | Agent 何时调用 | 示例 |
|------|----------------|------|
| `data` | 用户问「这只股 K 线从哪来、多少根」 | `{"symbol":"600519.SH"}` |
| `quote` | 需要最新价、涨跌幅 | `{"symbol":"600519.SH"}` |
| `data_health` | 怀疑 mock/成交量/数据源问题时 **先调** | `{"symbol":"600519.SH","use_case":"alpha_research"}` |

**Agent 提示：** `data_health` 的 `use_case` 应与后续工具一致（`scan` / `backtest` / `alpha_research` / `ml_alpha`）。

---

### 3.2 技术信号 `signal` / `mtf_signal` / `sentiment`

| 模块 | 作用 |
|------|------|
| `signal_engine.js` | 日线 EMA/MACD/波动 → BUY/SELL/HOLD |
| `multi_timeframe_signal.js` | 日线趋势 + 60 分钟 Entry 状态机、ATR 距离、Pullback/Breakout、追高 veto 与 Exit 状态 |
| `strategies.js` | 可注册策略（含 `multi_factor`） |
| `indicators.js` | EMA/RSI/MACD/ATR 等 |
| `sentiment_engine.js` | 新闻拉取与打分入口 |
| `headline_scoring.js` | 规则化 headline 权重 |
| `llm_sentiment_deepseek.js` | 可选 LLM 情绪（扫描常 `cache_only`） |

| 工具 | Agent 何时调用 | 示例 |
|------|----------------|------|
| `signal` | 单股技术面概览 | `{"symbol":"600519.SH"}` |
| `mtf_signal` | 用户问「什么时候买/回踩/止盈」 | `{"symbol":"600519.SH"}` |
| `sentiment` | 需要新闻标题与情绪分（展示用） | `{"symbol":"600519.SH"}` |

**Agent 提示：** 强弱判断优先 `mtf_signal`；`signal` 更轻量。情绪已嵌入 `alpha_research`，单股深研不必重复调 `sentiment` 除非用户只要新闻。

**MTF v2 必读顺序：**

1. `execution_state.entry_state`：`INVALID/WATCH/EXTENDED/PULLBACK/SETUP/TRIGGERED`；`ENTERED` 只留给持仓感知层；
2. `setup_type` 与 `setup_quality`：区分 pullback 和 breakout；
3. `extension_risk.score/level/veto_new_entry`：高于 75 明确禁止新追价；
4. `execution_state.exit_state`：`SAFE/WARNING/TRIGGERED`；
5. `market_signal.signal_direction/signal_strength`；
6. `confidence_decomposition.evidence_confidence`。

`action=BUY/HOLD/SELL` 是兼容字段，不能再作为 Gabriella 的主结论。纯
`mtf_signal` 没有持仓、成本和风险预算，所以 `position_action=NONE`；真实
`OPEN/ADD/HOLD/REDUCE/EXIT` 只能由持仓感知层决定。

---

### 3.3 扫描 `scan` / `scan_top` / `best_candidates*`

| 模块 | 作用 |
|------|------|
| `market_scanner.js` | 主扫描编排、打分、tech_mode |
| `scanner_pool_funnel.js` | 预筛选池、市值/行业/成交量漏斗 |
| `scanner_filter_rules.js` | 过滤规则 |
| `scanner_modes.js` | momentum/value/breakout 等模式打分 |
| `scan_pipeline.js` | fetch/compute 并行流水线 |
| `tech_classifier.js` | 科技股分类与阈值放宽 |
| `sentiment_adapter.js` | ETF/龙虎榜科技情绪附加 |
| `research/scanner_factor_bridge.js` | `factor_orientation`、IC 权重 |

| 工具 | Agent 何时调用 | 示例 |
|------|----------------|------|
| `scan_top` | 「今天有什么候选」「扫一下市场」 | `{"limit":5,"max_symbols":20,"depth":"fast","output_mode":"compact"}` |
| `best_candidates` | 需要带理由的 Top N | `{"top_n":5}` |
| `best_candidates_chat` | 对话友好长说明 | 同上 |

**Agent 必读扫描行字段：** `final_score`（**历史/alpha/技术趋势确认分**，不是买入决策分）、`early_signal_score`（早期异动分）、`tape_heat_score`（量价热度/拥挤度，不等于还能涨）、`realtime_overlay`（实时行情，`included_in_alpha=false`，不参与 backtest/IC）、`realtime_overlay_score`（实时辅助注意力分）、`attention_score`（**研究优先级**，不是买入建议）、`chase_risk_score` / `chase_risk_level`、`realtime_overheat_penalty`、`candidate_stage`、…

**四层输出（`scan_top`）：** `strong_candidates` / `watch_candidates` / `rejected_candidates` / `diagnostics`。另有三类研究分层（**不是买入建议**）：`confirmation_candidates`（按 final_score / 研究质量，稳健深研）、`early_watch_candidates`（按 early_signal_score，早期异动雷达）、`extended_candidates`（已走强、追高风险高，仅观察回撤）。`chase_risk_level=high|limit_up_blocked` 时**禁止**写「建议买入」，只能写「已异动，等待回撤/次日确认」；`next_tool` 应为 `wait_for_pullback` 或 `mtf_signal`。

**热度/追高解释：** `tape_heat_score` 高只说明量价活跃或拥挤，不说明未来继续上涨。若 `intraday_return_pct >= 5.5`、`chase_risk_level=high`、`candidate_stage=extended` 或出现 `realtime_overheat_penalty`，Gabriella 必须把它写成“已经走强/追高风险上升/等待回撤”，不得写成“热度强所以推荐”。

**realtime_overlay（scan_top 专用）：** 基础扫描完成后，仅对 Top N（默认 `quote_top_n=30`）拉 quote（`real_data.js`，`timeout_ms=3000`，`concurrency=4`）。失败不中断 scan，标记 `quote_status=unavailable`。配置：`scanner.realtime_overlay.enabled|quote_top_n|timeout_ms|concurrency|cache_ttl_seconds`。

**Gabriella 报告结构：** ① 市场环境 ② 趋势确认候选 ③ 早期异动候选 ④ 追高风险候选 ⑤ research_queue ⑥ 风险提示。**禁止**「评分最高所以首选」「BUY 所以推荐」「无风险提示」。

**分层验证（性能）：** 默认交互式扫描为全池 `lite_screen` → Top ~12 `factor_diagnostics` → Top ~4 `full_validation`。每行含 `validation_layer`。`scan_top` 不调用 `ml_alpha`。需要更完整覆盖时，用户可显式传 `{"depth":"balanced","pre_pool_size":300,"deep_scan_size":80}`。

**research_queue（下一步深研优先级，非买入）：** 综合 confirmation / early_watch / extended 生成。字段：`candidate_stage`、`final_score`、`early_signal_score`、`chase_risk_score`、`chase_risk_level`、`next_tool`（`alpha_research|mtf_signal|wait_for_pullback`）、`why_research`、`why_not_buy_now`、`blocking_risks`。CLI/wrapper：`research_queue_limit=3`（默认 5）。

**默认 compact 输出（`scan_top` / `best_candidates`）：** 默认 `output_mode=compact`，只返回 summary、`research_queue`、compact 候选行、`universe_meta.scan_performance`。**禁止** agent 优先读取 full `results`、`alpha_scanner.rolling_ic.series`、`alpha_research_bundle`、`checks`、`indicators`。需要排查时显式传 `{"output_mode":"full"}` 或 `{"debug":true}`。

**扫描总结读取顺序：** ① `research_queue` ② `confirmation_candidates` ③ `early_watch_candidates` ④ `extended_candidates` ⑤ `strong_candidates` / `watch_candidates` ⑥ `summary` ⑦ `universe_meta.scan_performance`。BUY/HOLD 仅为框架信号，**不得**写成交易指令。

**超时/被杀判断（禁止误报）：** 仅当 wrapper 返回 `timed_out=true`，或 `ok=false` 且 `exit_code != 0` / `stderr_filtered` 明确含 `Killed`、`SIGKILL`、`timeout`，或 OpenClaw runtime `timedOut=true` 时，才允许说「扫描超时/被杀」。**不得**因 wall_ms 60–180s、`ok=true`、`scanner_results.json` 已生成、或输出体积大就说超时。耗时较长时应说：「扫描完成，但耗时较长，主要瓶颈是数据拉取。下面是 compact 结果。」**禁止** scan 成功后改用 `best_candidates` 替代已完成的 `scan_top`。

**mock/板块指数规则：** 如果任何板块指数、行业指数、新闻或辅助行情字段出现 `mock`、`is_mock=true`、`degraded=true`、`mock_fallback_blocked`，Gabriella 必须先说明「该板块/指数数据不可用或为模拟/降级数据」。禁止基于 mock 板块写「板块强势」「行业确认」「市场主线」。这时只能用 `scan_top` 的真实 `snapshot_source`、个股 K 线、`realtime_overlay.quote_status=ok` 和 `research_queue` 做候选排序。

**扫描深度 `scanner.depth`：** `fast`（跳过部分 alpha 校验，`alpha_validation_level=fast_limited`）| `balanced`（默认）| `full`。CLI/wrapper 可用 `depth=` / `scanner_depth=`；当 depth 为 `balanced` 或 `full` 时，`alpha_research.scanner.fast_scan=true` **不会**降级为 fast（仅 depth 未设或显式 `fast` 时 fast_scan 生效）。

**两层池：** 默认 `pre_pool_size=120` 分散预筛 → `deep_scan_size=30` 深扫；大池研究可传 `pre_pool_size=300` / `deep_scan_size=80`。CLI/wrapper 可传 `pre_pool_size=` / `deep_scan_size=`；见 `universe_meta.funnel.pre_pool_count` / `deep_scan_count`。

**漏票排查：** `config.json` → `scanner.watchlist_symbols` 强制进池；查看 `universe_meta.funnel.watchlist_pinned` / `pinned_reasons`。

---

### 3.4 研究 / 回测 `backtest` / `compare*` / `alpha_research` / `correlation_matrix`

| 模块 | 作用 |
|------|------|
| `backtest.js` | 单策略 walk-forward 回测 |
| `backtest_metrics.js` | 收益、回撤、夏普 |
| `execution_costs.js` | 佣金、印花税、滑点 |
| `correlation.js` | 多标的收益相关性 |
| `research/alpha_research_runner.js` | Alpha Research 总入口 |
| `research/factor_lab/` | O(N) 因子序列 |
| `research/factor_orientation.js` | 自动反转动量（负 IC） |
| `research/multimodal_alpha.js` | 技术+情绪+体制融合 |
| `research/regime_detection/` | 市场体制 |
| `research/overfit_checks/` | 过拟合、purged CV |
| `research/feature_correlation/` | 因子共线性 |
| `fundamentals_provider.js` | PE/PB/ROE 快照 |

| 工具 | Agent 何时调用 | 示例 |
|------|----------------|------|
| `backtest` | 验证某策略历史表现 | `{"symbol":"600519.SH","start_date":"2024-01-01","end_date":"2024-12-31","strategy":"multi_factor"}` |
| `compare` | 同股多策略对比 | 同上 + 无 strategy；单次拉 bars + indicator cache |
| `compare_basket` | 多股同策略 | `{"symbols":["600519.SH","000001.SZ"],...}` |
| `alpha_research` | 因子质量、IC、体制、过拟合 | `{"symbol":"600519.SH","output_mode":"summary"}` |
| `correlation_matrix` | 组合分散化、配对前置 | `{"symbols":["600519.SH","000858.SZ"],"days":120}` |
| `long_growth_portfolio` | 半年到2年科技成长组合：核心/卫星/观察/剔除分层 | `{"source":"scan_top","limit":8,"holding_period":"6m_2y","theme":"tech_growth"}` |

### 3.4.1 长期科技成长组合 `long_growth_portfolio`

**定位：** 半年到2年持仓研究，不是短线扫描，也不是自动买卖。它在 `scan_top` / 用户给定 `symbols` 之后，对科技成长、行业龙头、业绩支撑、估值纪律、商业逻辑做组合分层。

**调用方式：**

```bash
node openclaw_wrapper.js long_growth_portfolio '{"source":"scan_top","limit":8,"output_mode":"compact"}'
node openclaw_wrapper.js long_growth_portfolio '{"symbols":["600522.SH","600498.SH","000063.SZ"],"limit":3,"output_mode":"compact"}'
```

**Agent 阅读顺序：**

1. `portfolio_summary`：先判断这批候选是否适合组成长期组合
2. `core_candidates`：核心仓，必须有龙头/业绩/估值/商业逻辑证据
3. `satellite_candidates`：卫星仓，弹性更强但仓位更小
4. `watchlist`：逻辑不差但缺财报、估值或入场条件
5. `reject_list`：只有题材、证据缺口大、财务不支撑或估值透支
6. `risk_summary`：组合层面的估值、行业暴露、证据缺口风险

**字段解释：**

- `long_growth_score`：长期质量分，来自增长质量、行业地位、业绩支撑、估值纪律、商业逻辑。
- `entry_timing_score`：入场节奏分，只决定是否分批/等待回撤，不改变长期质量。
- `expected_cagr` / `expected_cagr_pct`：未来两年利润复合增速的保守模型假设，不是股价收益保证。
- `profit_base` / `profit_forecast_2y`：有可用利润基数时才输出两年利润预测；没有利润基数时必须写 `forecast_gaps`，不能编造利润。
- `profit_forecast_confidence` / `forecast_assumptions`：说明预测置信度和假设来源，例如净利润增速、营收增速、ROE、现金流质量、估值压力。
- `kill_conditions`：硬卖出/移出长期组合条件，用于判断商业逻辑是否被证伪。
- `reduce_conditions`：降仓或收缩风险敞口条件，弱于 `kill_conditions`。
- `evidence` / `evidence_gaps`：必须引用；缺字段时说“证据缺口”，不要编造财务事实。
- `suggested_initial_weight` / `max_weight`：研究仓位上限，不是下单指令。
- `source_scan.realtime_overlay_included_in_alpha=false`：实时行情只影响追高风险和入场节奏，不参与长期 alpha / backtest。

**Gabriella 报告顺序：** 组合结论 → 核心仓 → 卫星仓 → 观察名单 → 剔除名单 → 卖出纪律/Kill Conditions → 总风险 → 下一步动作。

核心仓和卫星仓必须讲清楚：为什么能赚更多钱、预期 CAGR 是多少、两年利润预测是否有基数支撑、哪些条件出现就必须退出。若 `profit_forecast_confidence=low`，只能写“低置信度假设”，不能把预测包装成确定性结论。

**禁止：**

- 不得写“评分最高所以买入”。
- 不得把 `bucket=core` 写成买入指令。
- 不得只写加仓条件而不写 `kill_conditions`。
- 不得把 `expected_cagr` 写成股价目标收益率。
- 不得用 `backtest` 证明商业逻辑；backtest 只能验证入场节奏。
- 不得把实时涨跌幅写进 `long_growth_score`。
- fundamentals 不可用时必须说明 `evidence_gaps`，不要把概念当作业绩支撑。

**东财缓存安全：**

- `symbol_meta_cache.json` 里可能存在早期 `eastmoney_direct_fallback` / `akshare_em` 缓存；这些默认不可信，不得作为估值、行业、市值、基本面或长期成长证据。
- `scan_top` 的定位是快速候选排序。它可以用 Sina/Tencent 快照、K线、实时 overlay 和因子验证，但不能把缺失基本面说成已验证。
- 需要基本面结论时，先跑 `alpha_research` 或 `long_growth_portfolio`，并读取 `fundamentals_snapshot.source`、`evidence_gaps`、`forecast_gaps`。
- 如果输出里没有可信 fundamentals source，Gabriella 必须明确说“本轮扫描主要是技术/资金流/因子排序，不是基本面确认”。

**`alpha_research` Agent 阅读顺序：**

1. `factor_orientation.selected` / `inverted` / `orientation_unstable`
2. `factor_orientation.rank_ic`（用 oriented，不是 raw 动量）
3. `volume_enrichment.source`、`share_volume_usable_ratio`
4. `fundamentals_snapshot`（若有）
5. `alpha_research_bundle.factor_diagnostics.factor_health`

**展示 vs 因子验证：** 仅当 `sentiment_summary.included_in_factor === true` 时，情绪字段参与因子序列/Alpha 验证；默认 `technical_primary` 模式下为 `false`（展示用）。`fundamentals_snapshot.included_in_factor` 恒为 `false`（基本面快照不参与 IC/robustness）。勿把展示字段当作 Alpha 依据。

**研究流水线：** `runAlphaResearchBundleStaged` 先跑 diagnostics/decay/robustness/overfit，再按需跑 rolling IC、purged CV、feature correlation。`research_quality_score`：soft_reject 上限 55，hard_reject 上限 35。`factor_orientation` 自动 invert/reversal 需 `abs(raw_rank_ic) >= invert_threshold` 或 OOS 稳定。

---

### 3.5 ML Alpha `ml_alpha` / `ml_alpha_portfolio`（v0.44+）

| 模块 | 作用 |
|------|------|
| `research/ml_feature_builder.js` | 因果特征矩阵 + `future_return_5d` 标签 |
| `research/ml_lgbm_runner.py` | LightGBM 训练（stdin JSON）；可选 Optuna |
| `research/ml_alpha_engine.js` | 时序切分、walk-forward、基准、防泄漏报告 |
| `research/ml_alpha_portfolio.js` | 多标的横截面汇总与 analytic 权重 |

| 工具 | Agent 何时调用 | 示例 |
|------|----------------|------|
| `ml_alpha` | 用户问「预测未来 5 日收益」「LightGBM」 | `{"symbol":"600519.SH","output_mode":"summary"}` |
| `ml_alpha_portfolio` | 多股预测排名、组合研究权重 | `{"symbols":["600519.SH","000001.SZ","002594.SZ"],"allocation":"momentum"}` |

**边界（必须遵守）：**

- 预测目标是 **连续收益率回归**，不是 BUY/SELL 分类
- 输出含 `simulation_only: true`；**无** `action: BUY/SELL`
- `model_quality_score` 是模型质量分，**不是上涨概率**
- 必须先读 `quality_gate`：只有 `quality_status=accepted_shadow` 才能进入研究排序或 analytic 权重；`rejected` / `insufficient_evidence` 必须明确说“模型不可用”，预测值只作为失败证据展示
- 无论质量门是否通过，`backtest_decision_eligible`、`scanner_score_eligible`、`live_or_paper_execution_eligible` 都恒为 `false`
- 原始行情的 `data_quality` 与 ML 的 `model_quality_score` 是两个概念；数据源可信不代表模型具备样本外预测力
- 训练默认禁用：当前 PE/PB 回填历史、最近新闻回填历史（见 `leakage_check`）
- `current_fundamentals_overlay` / `current_sentiment_overlay` 仅 latest 展示

**Agent 阅读顺序：**

1. `quality_gate.quality_status`、`validation_failures`、`missing_evidence`
2. `metrics.test`（RMSE/MAE/R²）+ `direction_metrics`（辅助）
3. `benchmark.simple_baselines` + `ml_beats_baselines`
4. `model_quality_score`、`leakage_check`
5. 仅当门控为 `accepted_shadow` 时，再读 `prediction_report.predicted_return_5d`、区间与 `walk_forward_summary.aggregate_feature_importance`

**Python 依赖：** `pip install -r requirements-ml.txt`（含 lightgbm；Optuna 可选）。

---

### 3.6 配对交易 `pair_*`

| 模块 | 作用 |
|------|------|
| `pairs_trading.js` | 价差、对冲比、半衰期 |
| `correlation.js` | 候选配对筛选 |

| 工具 | 示例 |
|------|------|
| `pair_universe` | `{"top_n":10,"max_symbols":30}` |
| `pair_signal` | `{"symbol_a":"600519.SH","symbol_b":"000858.SZ"}` |
| `pair_backtest` | 带 `start_date` / `end_date` |

**流程：** `pair_universe` → `pair_signal` → `pair_backtest`（研究用，非实盘）。

---

### 3.7 持仓与建议 `sync_positions` / `reconcile_positions` / `position_advice`

| 模块 | 作用 |
|------|------|
| `position_advisor.js` | 综合信号+质量+持仓给建议 |
| `position_manager.js` | 持仓状态 |
| `position_reconcile.js` | 从 human_ledger 推导 paper 持仓 |
| `risk_governor.js` | 风险约束 |
| `portfolio_allocator.js` | 配置型分配逻辑 |

| 工具 | Agent 何时调用 |
|------|----------------|
| `sync_positions` | 用户手动同步持仓快照 |
| `reconcile_positions` | 有真实成交记录后对齐 paper |
| `position_advice` | 「持仓怎么办」「要不要减仓」 |

**Agent 提示：** 有 `human_ledger` 成交时优先 `reconcile_positions`，再 `position_advice`。

---

### 3.8 模拟交易 `paper_*` / `journal` / `review`

| 模块 | 作用 |
|------|------|
| `paper_executor.js` | 本地模拟买卖 |
| `trade_journal.js` | 交易日记 |
| `strategy_review.js` | 复盘 |

| 工具 | 说明 |
|------|------|
| `paper_buy` / `paper_sell` | 仅写本地 `paper_state.json`，非券商 |
| `journal` / `review` | 历史模拟交易回顾 |

**Agent 提示：** 用户说「我实盘买了」用 `record_human_trade`，不是 `paper_buy`。

---

### 3.9 人类账本 `record_human_trade` / `human_ledger`

| 模块 | 作用 |
|------|------|
| `human_ledger.js` | 真实成交记录（用户自述） |

用于复盘与 `reconcile_positions`，不连接券商 API。

---

### 3.10 摘要与诊断 `agent_summary` / `daily_post_market` / `full_pipeline_check`

| 工具 | 作用 |
|------|------|
| `agent_summary` | 账户/研究状态一览 |
| `daily_post_market` | 盘后 context packet（扫描+配对+情绪） |
| `full_pipeline_check` | 端到端冒烟：data → alpha_research → scan |

---

## 4. 意图路由速查（Agent）

| 用户意图 | 优先工具 | 备注 |
|----------|----------|------|
| 数据可靠吗 | `data_health` | 带 `use_case` |
| 技术面 / 买卖点时机 | `mtf_signal` | 次之 `signal` |
| 扫候选股 | `scan_top` → `best_candidates` |  shortlisted 后 `alpha_research` |
| 因子好不好 / IC / 过拟合 | `alpha_research` | `output_mode=summary` |
| 预测 5 日收益 / ML | `ml_alpha` | 回归，非买卖标签；**仅用户显式请求**，不在 scan/alpha_research 热路径 |
| 多股 ML 排名 | `ml_alpha_portfolio` | `allocation` 仅分析权重 |
| 策略历史表现 | `backtest` / `compare` | |
| 配对交易 | `pair_universe` → `pair_signal` | |
| 持仓怎么办 | `position_advice` | 先 `sync`/`reconcile` |
| 我买了/卖了（真实） | `record_human_trade` | |
| 系统概览 | `agent_summary` | |

更完整路由见 `openclaw.skill.json` → `agent_runtime_hints.intent_routing`。

---

## 5. 推荐工作流

### 5.1 单股深度研究

```
data_health → alpha_research (summary) → [可选] ml_alpha (summary) → mtf_signal
```

若 `factor_orientation.orientation_unstable` 为 true，降调方向性结论。

### 5.2 候选股筛选

```
scan_top → best_candidates → 对 Top3 分别 alpha_research summary → agent_summary
```

### 5.3 多股 ML 横截面

```
ml_alpha_portfolio (momentum 或 equal) → 读 cross_section 与 aggregate_feature_importance
```

### 5.4 持仓复盘

```
record_human_trade → reconcile_positions → position_advice → journal
```

---

## 6. 配置与部署

| 文件 | 作用 |
|------|------|
| `config.json` | 数据源、扫描池、ml_alpha、walkforward、费率 |
| `CONFIG.md` | 配置字段中文速查 |
| `rsync_to_managed_skill.sh` | 同步到 `~/.openclaw/skills/ashare-trading-agent/`（排除 paper_state 等） |

同步后若在 managed 目录跑 ML：

```bash
cd ~/.openclaw/skills/ashare-trading-agent
.venv/bin/pip install -r requirements-ml.txt
```

---

## 7. Agent 禁止事项

1. 将 `ml_alpha` / `alpha_research` 输出说成「建议买入/卖出」
2. 在 ML `quality_gate` 未通过、`orientation_unstable` 或 `data_health` 差时给高置信度方向判断
3. 引用扫描器 raw 动量而忽略 `oriented_signal`
4. 假设 skill 已连接券商或能自动下单
5. 直接修改 `paper_state.json` / `trades.jsonl`（应走工具）

---

## 8. 版本与扩展阅读

| 版本 | 要点 |
|------|------|
| v0.43 | `tech_mode` 科技股扫描 |
| v0.44 | `ml_alpha` LightGBM 回归 |
| v0.44.1 | ML 防泄漏、基线、方向指标 |
| v0.45 | Optuna、组合 `ml_alpha_portfolio`、特征重要性聚合 |

- 变更明细：`FRAMEWORK_CHANGELOG.md`
- OpenClaw 工具 schema：`openclaw.skill.json`（当前 **v0.45.0**）
- 用户向长指南：`OPENCLAW_USER_GUIDE.md`

---

## 9. 快速命令索引

```bash
# 数据
node openclaw_wrapper.js data_health '{"symbol":"600519.SH","use_case":"ml_alpha"}'

# 因子研究
node openclaw_wrapper.js alpha_research '{"symbol":"600519.SH","output_mode":"summary"}'

# ML 单标的
node openclaw_wrapper.js ml_alpha '{"symbol":"600519.SH","output_mode":"summary"}'

# ML 组合
node openclaw_wrapper.js ml_alpha_portfolio '{"symbols":["600519.SH","000001.SZ","002594.SZ"],"allocation":"momentum","output_mode":"compact"}'

# 扫描
node openclaw_wrapper.js scan_top '{"limit":10,"max_symbols":30}'

# 回测
node openclaw_wrapper.js backtest '{"symbol":"600519.SH","start_date":"2024-01-01","end_date":"2024-12-31","strategy":"multi_factor"}'

# 测试（开发）
node index.js test-research
```
