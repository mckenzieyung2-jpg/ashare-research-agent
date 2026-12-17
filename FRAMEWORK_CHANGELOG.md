# A-share Trading Agent Framework Changelog

## v0.54.0 - Evidence DAG, sealed decisions, and settlement memory

- `research_pipeline_run` 现在先冻结 PIT 数据快照，再以运行签名执行可恢复的并行证据阶段；成功 checkpoint 不会因重试而重复运行。
- 新增不可变 `research_evidence_bundle.v1`，严格区分 succeeded、degraded、failed、withheld 与 unavailable，并以 artifact hash 引用证据。
- 新增 `research_committee_summary.v1` 单 Agent 结构化综合；所有引用必须存在于 Evidence Bundle，输出始终保持 Shadow Only。
- `research_pipeline_review` 在原 47-tool 契约内增加显式 seal、settle、evaluate 与 PIT-safe memory 动作；只有 `confirm=true` 的封存结论进入后验结算。
- 新增 `research_decision.v1`、`research_decision_settlement.v1` 与 `decision_evaluation.v1`。决策评估不模拟订单，也不修改 Human Ledger、paper state、参数或策略晋级。
- 新增机器可读 capability snapshot 与 release-check 校验，锁定 v0.54.0、47 tools、manifest/skill/wrapper hash。

## v51.3 - Compact backtest/compare stdout

- `backtest` / `compare` / `compare_basket` / `pair_backtest` 默认 `output_mode=compact`：
  保留收益、Sharpe、回撤等摘要，去掉权益曲线和决策轨迹，避免 OpenClaw exec
  retention cap 丢掉 JSON 头部。
- `openclaw_wrapper` 在能解析 JSON 时不再回传整段 stdout，避免摘要被再包一层。

## v51.2 - Strategy Admission + Market Regime Eligibility

- 新增 `strategy_admission_registry.v1`，将源码权利、确定规则、无未来
  函数、数据、A 股执行、市场状态、Walk-forward、sealed OOS、成本、
  shadow 与衰减复核固化为有序准入门。
- 新增 `strategy_regime_eligibility.v1`：六个现有策略显式声明在
  `trending_up / sideways / high_vol_down` 下的 preferred、eligible、
  suppressed 与 blocked 状态。
- 新增 `strategy_admission_router.v1`，并接入
  `strategy_router.admission_regime_selection`。未知或概率模糊的市场状态
  返回 `UNAVAILABLE`，不强行选择默认策略。
- 高波动下跌只阻止新入场，退出评估继续运行；Router 保持研究只读，
  在固定策略与动态路由 sealed-OOS 对照通过前不改变回测、参数、排名
  或订单。

## v1 - 基础框架（研究 + 纸面交易 MVP）

- 搭建本地 A 股研究框架，明确 `simulation_only` 边界。
- 提供基础信号与交易闭环：
  - `signal`（EMA/MACD/波动率）
  - `paper_buy` / `paper_sell`
  - `journal` / `review`
- 建立 `openclaw_wrapper.js + openclaw.skill.json`，形成可被 agent 调用的稳定契约。

## v2 - 多周期信号（MTF）与文本总结

- 新增 `mtf_signal`（日线趋势 + 60m 回踩/反弹确认）。
- 输出结构化检查项（`checks`、`indicators`、`rules`）并提供可读文本总结。
- 强化“不要追高”的入场约束逻辑。

## v3 - 扫描器与候选排序能力

- 新增市场扫描链路：
  - `scan` / `scan_top`
  - `best_candidates` / `best_candidates_chat`
- 引入主板非科技池过滤与风控筛选逻辑。
- 形成“趋势 + 情绪 + 风险”合成评分并输出推荐理由/风险提示。

## v4 - 数据质量治理（Data Quality Governance）

- 在数据层引入质量评估机制（评分/等级/可用性/问题列表）。
- 数据质量覆盖日线、小时线、实时数据场景，输出可诊断指标。
- 将质量分透传到：
  - `multi_timeframe_signal`（置信度/降级提示）
  - 扫描排序（低质量降权）

## v5 - 多数据源路由与 Use-Case 模板化

- 引入多源优先级 + 回退（AkShare 腾讯/东财、Baostock、Mock）。
- 新增 `data_source_profiles`（按 use-case 定义路由）：
  - `data/signal/scan/backtest/mtf/quote`
- `data_health` 增加 `use_case` 诊断入口，返回实际路由链路与健康信息。
- 将路由提示写入 `openclaw.skill.json` 的 `agent_runtime_hints`，实现 JSON-first 自动化。

## v6 - 统计套利（Pairs Trading）首版

- 引入配对交易核心能力：
  - `pair_signal`
  - `pair_backtest`
- 实现协整/均值回归代理逻辑：
  - 对冲比率
  - spread / zscore
  - half-life
  - 入场/出场/风控规则
- 输出保持研究约束，不触发真实下单。

## v7 - Pair Universe 自动选对

- 新增 `pair_universe`：
  - 从股票池自动生成配对候选
  - 批量评估 pair 关系质量
  - 输出 `top_pairs`、跳过原因、摘要统计
- 与既有质量治理体系兼容（支持低质量 pair 过滤）。

## v8 - 统计套利增强版（稳定性 + Regime Break + 动态 Beta）

- 在 pairs 模块加入配置化增强：
  - 多窗口稳定性评分（`stability`）
  - 结构突变风险（`regime_break_risk`）
  - 动态对冲比率模式（`hedge_ratio_mode=rolling_ols`）
- 在 `config.json` 增加 `pairs_config` 统一调参。
- 在 `openclaw.skill.json` 明确新增输出字段语义。

## v9 - 因子质量层（轻量 Alphalens 思路）

- 新增 `factor_diagnostics.js`：
  - `IC` / `RankIC`
  - 因子衰减分数
  - `factor_health`
- 接入 `market_scanner` 与 `multi_timeframe_signal`：
  - 排序从单纯分数升级为：分数 × 数据质量 × 因子健康度
  - 置信度可被因子健康度调整

## v10 - 组合层风险控制（Portfolio Allocation）

- 新增 `portfolio_allocator.js`：
  - `equal_weight`
  - `inverse_vol`
  - `risk_parity_lite`
- 在 `agent_summary` 输出：
  - `portfolio_allocation`
  - `portfolio_risk`（HHI）
  - `allocation_mode`
  - `concentration_warning`

## v11 - 回测评估升级（Walk-Forward + 对比摘要）

- `backtest` 增加：
  - 年化收益
  - Sharpe
  - walk-forward 分段结果
- `compare` / `compare_basket` 增加 baseline-vs-new 对比摘要字段，便于策略横评。

## v12 - 持仓同步与持仓建议（Agent 可执行）

- 新增 `sync_positions`：
  - 将用户当前持仓同步到模拟账户（无需真实券商 API）。
- 新增 `position_advice`：
  - 对当前持仓做操作分析（信号、情绪、质量、目标权重、再平衡偏移）。
- 再升级为中文动作单输出：
  - `action_summary_cn`
  - `action_sheet_cn`（动作、建议手数、触发条件、复核窗口、风险说明）

## v13 - Alpha Research Layer（研究子模块目录 + 可调用 bundle）

- 新增 `research/` 目录结构：
  - `factor_lab/` — 简单因子构造（如 `momentumFactor20`、`volumeSurpriseFactor`）与多 horizon IC；封装既有 `factor_diagnostics`。
  - `regime_detection/` — 波动率区间（短/长窗波动比、滚动波动 z）与 EMA 趋势区间摘要。
  - `alpha_decay/` — IC 随前向持有期（horizon）变化的衰减轮廓与粗解读。
  - `robustness/` — 样本按时间前后半段拆分，比较 IC / RankIC 稳定性与同号性。
  - `overfit_checks/` — 时序 train/test 划分下的 IC 差距与过拟合警示。
  - `feature_correlation/` — 多列因子 Pearson 相关矩阵与高相关对列表。
- 共享 `research/utils.js`（均值、标准差、相关系数、秩、前向收益对齐等）。
- 聚合入口 `research/index.js`：`runAlphaResearchBundle` 一次输出上述 bundle。
- CLI：`node index.js alpha-research <symbol> <start_date> <end_date>`；OpenClaw 工具 `alpha_research`；`openclaw.skill.json` 中 `agent_runtime_hints.alpha_research_layer` 说明调用关系。
- 全部为历史 K 线只读统计，不改变本地 paper 状态、不下真实单。

## v14 - Alpha Research 强化（统计卫生 + 扫描/持仓/摘要接入）

- **统计与泄漏**：`research/utils` 增加 winsorize、Spearman；train/test 增加 **embargo** 间隔；`purgedCvIcSummary` 多折 CV；`alpha_decay` 增加多 horizon **多重检验提示**（Bonferroni 族 alpha 等）。
- **滚动 IC**：`research/rolling_ic.js`（`ic_ir` / `rank_ic_ir`、正 IC 占比）；扫描 **lite** 模式用其调整 `final_score`；输出 `alpha_stability_score`。
- **因子对齐**：`scanner_indicators.js` 抽取公共指标；`factor_lab.buildMtfStyleFactorInput` / `buildScannerStyleFactorInput` 与 `multi_timeframe_signal`、`market_scanner` 同源；新增 `reversalFactor5d`、`lowVolatilityScoreFactor`、`momentumOverVolFactor`。
- **Bundle 扩展**：`turnover_proxy`、`walkforward_narrative`、默认 bundle 含 **purged_cv** 与 **rolling_ic**。
- **配置**：`config.json` 新增 `alpha_research`（`scanner.mode` lite/full、`position_advice`、`winsorize` 等）；`factor_diagnostics` 可选 `winsorize_enabled`（默认关，与 v13 行为一致）。
- **扫描器**：`scanner.mode=lite|full|off`；full 对 top-K 附加完整 `alpha_research_bundle`；可选 **截面 RankIC** `summary.cross_section`（`research/cross_section`）。
- **持仓建议**：`position_advice.enabled` 时用 `resolveSymbolBarsForRange` 长窗口跑 **lite/full** alpha，写入 `alpha_research_position` / `alpha_tags`，并影响 `decideAction` 与中文触发条。
- **Agent 摘要**：`agent_summary` 增加 `alpha_stability_hints`（与最近扫描结果对齐）。
- **CLI / 工具**：`alpha-research` 支持可选 `factor_style`；`openclaw_wrapper` / `openclaw.skill.json` 同步参数与 hints。

## v16 - 新浪新闻情绪 + DeepSeek + 多模态 ISO 对齐

- **`news_provider.js`**：新浪个股页 HTML 抓取（主源）、AkShare `stock_news_em`（东财备选）、mock；**按标的** `news_cache/{symbol}.json` 缓存。
- **`llm_sentiment_deepseek.js`**：DeepSeek 聚合情绪 + **`headline_scores`** 写回每条新闻；支持 `DEEPSEEK_API_KEY` / `.deepseek_api_key`。
- **`sentiment_engine.js`**：统一 `getSentiment`（async）；`source` 如 `sina_deepseek` / `eastmoney_deepseek`；`deepseek_on_scan`（`always` | `cache_only` | `off`）。
- **`multimodal_alpha`**：`YYYY-MM-DD` 对齐 `bar.date`（保留 `T-N` mock）。
- **async**：`scanner_factor_bridge`、`market_scanner` 扫描、`index.js` sentiment、`agent_summary`、`position_advisor` 全面 `await getSentiment`。
- **`rsync_to_managed_skill.sh`**：排除 `news_cache/`、密钥与旧全局缓存文件。

## v15 - 多模态 Alpha（技术 + 微观结构 + 事件 + 文本情绪）

- **`research/multimodal_alpha.js`**：从 OHLCV 构造 **微观结构情绪**（CLV + 成交量 z）、**事件冲击**（短收益 × 放量）；从 `sentiment_engine` 头条的 `T-N` 映射构造 **因果文本情绪状态**（带衰减）；与原有 scanner 技术因子 **加权融合**。
- **`research/scanner_factor_bridge.js`**：`buildFactorInputForScanner` 供 `market_scanner` 与 `cross_section` 共用。
- **`factor_lab.buildScannerStyleFactorInput(bars, { multimodal })`**：可选第二参数；导出 `buildScannerStyleTechnicalFactorInput`。
- **配置**：`alpha_research.scanner.multimodal_alpha`（`enabled`、`weights`、`text_sentiment_scale`、`headline_decay_per_bar`、`text_lookback_days`）；扫描行在开启时附加 `alpha_multimodal`（末根 K 分解）。

## v17 - P0+P1 框架完善（指标库 / 策略 / 回测 / 扫描模式 / 置信度 / 价格相关）

- **`indicators.js`**：统一 EMA/RSI/BB/ATR/ADX/MACD/OBV/Stochastic/Williams/CCI；`scanner_indicators.js` 复用。
- **策略扩展**：`momentum_20`、`mean_reversion`、`breakout`、`multi_factor`（`config.strategies` 权重/阈值）。
- **`backtest_metrics.js`**：Sortino、Profit Factor、Calmar、平均盈亏、连胜连败、Alpha/Beta（相对同标的 buy-and-hold）。
- **`scanner_modes.js`**：扫描模式 `default|momentum|value|breakout|volume_price`；`sort_by` 与 filters（价/换手/行业排除）；value 模式轻量 PE/PB（AkShare EM，失败降级 momentum 子集）。
- **`signal_engine`**：`confidence: { score, level, factors }`（数据质量 + 指标共振 + 波动惩罚）；MTF 摘要展示 factors。
- **`correlation.js`**：价格收益 Pearson/Spearman 相关矩阵 + 低/负相关候选对；CLI `correlation-matrix`、工具 `correlation_matrix`。
- **配置**：`config.scanner`、`config.indicators`、`config.strategies` 块；`openclaw.skill.json` / wrapper 同步新策略与扫描参数。

## v18 - 统计卫生与 A 股交易约束硬化

- **`factor_neutralization.js`**：截面行业 demean + 流通市值 OLS 残差中性化；`config.scanner.neutralize_enabled` 开关。
- **`scanner_modes.fetchSymbolMeta`**：AkShare EM 拉行业/市值；`symbol_meta_cache.json`。
- **`a_share_limits.js`**：T+1 `availableToSellShares` / `sameDayLockedShares`；一字涨跌停无量流动性截断。
- **`scanner_filter_rules.js`**：上市 ≥250 交易日、ST/退市名过滤；Baostock `ipo_date`；pairs 共用。
- **`daily_post_market.js`**：盘后 `daily_context_packet.json`（扫描 + 配对 + 情绪）；CLI `post-market`、工具 `daily_post_market`。
- **配置**：`execution_constraints`、`scanner.filter_rules`、`scanner.neutralization`。

## v19 - Scanner 动量漏斗（全市场初筛）

- **`scanner_pool_funnel.js`**：一次 `stock_zh_a_spot_em` bulk 快照 → `min_amount` 流动性过滤 → `pre_sort_by` 降序 → `max_symbols` 截断；60s 进程内快照缓存。
- **废除 symbol 盲排**：`normalizePool` 不再按代码排序；`runMarketScan` 不再 `slice(0, N)` 盲切。
- **`resolveStockPool` async 漏斗出口**：scan / pair-universe / daily_post_market 共用同一初筛池。
- **降级**：快照失败时 `scan_pool_fallback: hs300`（Baostock）→ `stock_pool.sample.json` → fixed pool。
- **配置**：`scanner.default_max_symbols`、`pre_sort_by`、`min_amount`、`scan_pool_fallback`。
- **Agent**：`pre_sort_by` / `min_amount` 暴露于 scan / scan_top / best_candidates / pair_universe / daily_post_market。

## v20 - Scanner 弹性严苛度与行业分散

- **行业集中度上限**：`pickWithSectorCap` — 单行业最多 `max_symbols_per_sector`（默认 3），顺延取下一名。
- **弹性硬过滤**：`max_market_cap` / `min_market_cap` / `min_turnover_pct` 在漏斗 Stage 3.5 剔除巨无霸与僵尸股。
- **bulk 快照增列**：行业、总市值、流通市值；缺失行业 bounded `prefetchSymbolMeta` 补全。
- **scoreTrend 升级**：布林上轨突破或 RSI 55–70 + `volume_ratio > 1.5` 量价共振；`classifyCandidate` 受 `require_volume_surprise` 控制。
- **deep scan ATR 过滤**：`min_atr_pct` 剔除低波动僵尸票。
- **`filter_rules.exclude_tech_names`**：默认 true；Agent 可设 `false` 放开主板科技名标的。

## v23 - 人类主观交易账本（Phase 1）

- **`human_ledger.json`**：结构化人类主观成交流水（`meta` + `trades[]`），替代 Agent `memory.md` 非结构化记录。
- **`human_ledger.js`**：校验、追加、过滤读取、原子写盘；与 `paper_state.json` 并行，不自动改写镜像持仓。
- **CLI / OpenClaw**：`record-human-trade`、`human-ledger`；工具 `record_human_trade`、`human_ledger`。
- **推荐工作流**：用户报告实盘成交 → `record_human_trade`；持仓分析 → 仍用 `sync_positions` + `position_advice`。
- **Phase 2 预留**：双轨分离（`paper_state` 人类镜像 + `ai_paper_state` Agent 预模拟）。

## v24 - 信号中枢降维与自适应波动率

- **`signal_engine.js`**：复用 `indicators.macd` / `rollingStddev`；末端 O(1) 指针读取；废除 `vol > 0.04` 绝对阈值，改为 60 日波动中枢 + ratio/z-score 自适应风控。
- **`buildConfidence`**：Tanh 非线性平滑（数据质量锚定 + 共振/波动扰动），替代硬编码 ±18/±12。
- **`config.signal_engine.volatility`**：`baseline_lookback`、`ratio_threshold`、`zscore_threshold`。
- **`indicators.js`**：导出 `rollingStddev` 供信号层复用。

## v25 - Agent 看板并发网关与人机双轨确权

- **`agent_summary.js`**：`runPoolConcurrent` 最大并发 5；情绪/信号并行拉取；单点 `try/catch` 降级不崩溃。
- **`dual_drive_coordinator.js`**：`paper_state` → HUMAN 镜像；`ai_paper_state` → AGENT 孵化；合并行业分布与近期流水拆分。
- **Payload**：`current_positions.human_real_positions` / `agent_incubated_positions`；`recent_trades.human_ledger` / `agent_paper`；保留 `recent_trades_legacy` 与主键向下兼容。
- **风控提醒**：行业集中度熔断文案 + 一字涨跌停流动性锁死监控。

## v26 - 因子诊断因果对齐与算力降维

- **`factor_diagnostics.js`**：`buildSeriesFromBars` 成对压入 + 索引保真 winsorize；`splitLongShortMeans` 单次 `mean(x)` O(N)；IC 符号自适应 `spread`/`decay`；统计函数统一复用 `research/utils.js`。

## v27 - 资产配置迭代截断与配对套利硬化

- **`portfolio_allocator.js`**：`iterativeCapAllocation` 溢出再分配迭代收敛；逆波动权重改用 `atrPct`（ATR/close）替代 raw return vol。
- **`pairs_trading.js`**：强制 `rolling_ols` + O(N) 滑动 Beta；统计函数统一 `research/utils.js`；IC 符号自适应 `spread_return`/`rank_score`。

## v28 - 研究层因子对齐口径统一（P0）

- **`research/utils.js`**：`buildSeriesFromBars` 升为 canonical 成对清洗实现；`alignFactorToForwardReturns` 薄封装委托，废除「先 winsorize 全量 factor 再对齐」旧路径。
- **`factor_diagnostics.js`**：复用 `research/utils.buildSeriesFromBars`，与 `rolling_ic` / `overfit_checks` / `robustness` / `factor_lab` IC 口径一致。

## v29 - P1 双轨写入与 atr_pct 管道

- **`paper_executor.js`**：`paper_buy`/`paper_sell` 写入 `ai_paper_state.json`；`paper_state.json` 仍为人类镜像（`sync-positions`）。
- **`dual_drive_coordinator.js`**：Agent 状态 IO 委托 `paper_executor.loadAgentState`；导出 `buildSectorRiskReminders`。
- **`market_scanner.js`**：扫描行 `indicators` 增加 `close` / `atr` / `atr_pct`。
- **`portfolio_allocator.js`**：返回 `allocated_weight_sum` / `remainder_cash_weight`。
- **`position_advisor.js`**：人类持仓确权、并发情绪、atrPct 指标、总权益目标权重调仓、行业风控提醒。
- **`daily_post_market.js`**：双轨 account schema（v2 packet）、agent slice 对齐 `agent_summary` payload。

## v30 - factor_lab O(N) 与文档清理

- **`research/factor_lab/index.js`**：`buildMtfStyleFactorInput` / `buildScannerStyleTechnicalFactorInput` / `volumeSurpriseFactor` / `lowVolatilityScoreFactor` 降为 O(N)；复用 `indicators.ema` / `rollingStddev`。
- **`research/factor_lab/factor_lab.test.js`**：naive 参考对齐 + 契约 + 2000 bar 性能守卫；`node index.js test-factor-lab`。
- **清理**：删除 `research/index_副本.js` 与 `*.bak-20260508-guardrail` 快照；更新 `OPENCLAW_USER_GUIDE` agent_summary 契约说明。

## v31 - 算法质量门禁与全链路校验

- **`research/factor_acceptance_gate.js`**：统一 IC/RankIC/rolling_ic/decay/overfit 接受/拒绝与 `confidence_level` / `usable_horizon`。
- **`research/research_quality_score.js`**：0–100 综合研究可信度（data/IC/decay/overfit/sample）。
- **`research/regime_gate.js`**：`trending_up` / `sideways` / `high_vol_down` 权重与 scan/backtest/summary/advisor 接入。
- **`market_scanner.js`**：`final_score = base × data_quality × factor_health × regime × liquidity × alpha_stability`；拒绝因子不进排序。
- **`portfolio_allocator.js`**：sector cap、correlation penalty、ATR risk budget、`allocation_reason`。
- **`full_pipeline_check.js`** + `node index.js full-pipeline-check` → `full_pipeline_check_report.json`。

## v32 - Quant Research Hardening Phase

- **`research/utils.js`**：`rank()` 改为 average-rank for ties（确定性）；RankIC / spearman 对 binary / 低方差因子更稳。
- **`research/factor_acceptance_gate.js`**：特征共线性双向检查（`pair.a` 或 `pair.b` 匹配因子名）。
- **`research/factor_lineage.js`**：因子血缘 metadata（`source_module`、`normalization_mode`、`horizon`、`factor_family`、`dependencies`）。
- **`research/regime_gate.js`**：概率 regime（`bull_prob` / `sideways_prob` / `high_vol_prob`）+ expectation-based `regimeWeight`；保留 hard `regime` 标签向后兼容。
- **`research/regime_stratified_validation.js`**：按 bull / sideways / high_vol_down 分层 IC / RankIC / Sharpe / hit_ratio。
- **`research/scanner_factor_bridge.js`**：scan 路径仅 `from_scan: true`（尊重 `deepseek_on_scan: cache_only`）。
- **`news_provider.js` / `sentiment_engine.js`**：过期 cache 返回 `cache_stale` + `cache_age_minutes` 警告。
- **`research/bars_session.js`**：alpha / validation / backtest 共享 bars payload，减少重复 IO。
- **`research/research_validation_report.js`** + `node index.js research-validation` → `research_validation_report.json`。
- **`full_pipeline_check.js`**：新增 validation stage（7/7）；data/backtest 复用 `bars_session`。
- **测试**：`node index.js test-research`（44 tests）。

## v33 - 因子健壮性与策略模块 hardening

- **`research/utils.js`**：`rank()` average-rank for ties（已有 v32；测试覆盖 [1,1,2,3] 等）。
- **`research/robustness/`**：保留 first/second half；新增 `multi_segment_stability`（3/4 段 IC/RankIC/sign、`sign_consistency_ratio`、`max_segment_ic_gap`）；verdict 扩展为 `stable|unstable_sign|unstable_segment|insufficient_segments`。
- **`research/rolling_ic.js`**：多窗口 `[20,40,60]` + `by_window` 聚合；保留 `window` 单窗兼容。
- **`strategies.js`**：`breakout`/`momentum_20` fake breakout 与 buffer exit 写入 `details.warnings`（移除 `console.warn`）；`multi_factor` 输出 `weights` + `raw_inputs` + `normalization`。
- **`signal_engine.js`**：EMA/MACD/vol 使用前 `Number.isFinite` 校验；指标未就绪 → `HOLD` + `indicator_not_ready`；confidence 含 `indicator_validity`；indicators 禁止 NaN。
- **门禁**：`factor_acceptance_gate` / `research_quality_score` 接受 `stable` 与 legacy `ok`。

## v34 - MTF 策略稳健性与解释性

- **`multi_timeframe_signal.js`**：日线趋势门升级（`strong_uptrend` / `weak_uptrend` / `downtrend` + EMA60/MACD）；60m 双入场 `pullback_entry` / `breakout_entry`；分级 `exit_signal`（none/warning/reduce/sell）；`getPivotSwingLow` + ATR buffer breakdown；`confidence_components` 加权合成；保留 legacy `action` / `checks` / `indicators`。

## v35 - 数据源硬化（data_provider.js）

- **Tencent 字段映射修复**：`stock_zh_a_hist_tx` 不再把 `amount`（成交额）误写入 `volume`；输出保留 `volume` / `amount` / `volume_source` / `amount_source` / `volume_usable`。
- **研究场景禁止静默 mock**：`resolveAllowMockFallback` + `allowMockFallback`；`backtest|alpha_research|scan|mtf` 默认禁止 mock；失败返回 `degraded` / `mock_fallback_blocked`；所有 resolve 返回含 `is_mock`。
- **`evaluateIntradayQuality`**：60m 专用质量评估；`resolveSymbolHourlyData` 改用它。
- **本地交易日历**：`dateRange` / `addCalendarDays` 统一本地 YMD 语义（`calendarTodayYmd`）。
- **日线质量增强**：重复日期、非单调、high<low、异常收益、交易日 stale 判定、`volume_usable_ratio` 惩罚。
- **`getDataProviderHealth` 增强**：`selected_source_reason`、`fallback_attempts`、`mock_fallback_blocked`、`provider_field_schema`、`amount_vs_volume_warning`。
- **测试**：新增 `data_provider.test.js`（6 cases）。

## v36 - Scanner / Position Advisor 稳健性

- **`scanner_modes.js`**：value 多维打分（估值/质量/成长/行业分位）、`missing_fields`+`confidence`；可配置 fundamentals TTL（默认 6h/24h）、`fetched_at_iso`/`stale`；`fetchSymbolMetaAsync` + limited-concurrency 注释；`score_components` 输出。
- **`position_advisor.js`**：alpha research 内存缓存（lite 默认）；`decideAction` 评分制 + `decision_components`；liquidity warnings 结构化（无 console.warn）；`calendarTodayYmd` 日期；顶层 `position_warnings`。
- **`market_scanner.js`**：透传 `score_components` / `value_score_components`（仅字段转发）。
- **测试**：`scanner_position.test.js`。

## v37 - OpenClaw 文档与 manifest 对齐

- **`SKILL.md`**：工具分组、workflow、典型参数、`data_health` use_case、v35/v36 新输出字段说明。
- **`manifest.json`**：28 工具与 `openclaw.skill.json` 对齐。
- **`openclaw.skill.json`**：`data_provider_v35`、`v36_scanner_value`、`v36_position_advice` hints；安全说明更新 mock 策略。

## v42 - P1/P2 硬化（orientation / fundamentals / pipeline）

- **`research/scanner_factor_bridge.js`**：`resolveFactorOrientation` + `ic_weight_adjustment`；输出 `oriented_signal` / `factor_orientation`。
- **`market_scanner.js`**：扫描行含 `rank_ic`、`inverted`；弱 IC 可选 downweight（`scanner.low_rank_ic_downweight_*`）。
- **`factor_orientation.js`**：purged CV / walk-forward OOS 检查；`orientation_unstable` 标记。
- **成交量**：东财 merge 重试；`infer_share_volume_from_amount` 可配置；baostock login None 安全处理。
- **feature_correlation**：inverted 时排除 `raw_momentum`（避免 r=±1）；用 `oriented_primary` + `multimodal_fused`。
- **基本面 bulk**：东财 clist 增 f9/f23/f37（PE/PB/ROE）；`scanner_pool_funnel` backfill。
- **multimodal 权重**：scanner 与 alpha_research 对齐（text≈0.4）。
- **`full_pipeline_check.js`**：v41 断言 `factor_orientation`、`share_volume_usable_ratio`、fundamentals。
- **文档**：`SKILL.md` / `CONFIG.md` / `openclaw.skill.json` 同步。
- **`openclaw.skill.json` v0.42**：新增 `reconcile_positions`、`full_pipeline_check`；`alpha_research.output_mode`；`factor_orientation`/`volume_enrichment` agent hints；scanner `pre_sort_by=composite`；wrapper 对齐。

## v45 - ML Alpha 集成 LightGBM 增强能力

- **Optuna**：`ml_lgbm_runner.py` 可选超参搜索（验证集相关性目标）；`config.ml_alpha.use_optuna`。
- **特征重要性**：walk-forward 跨窗口 `aggregate_feature_importance`；单标的 `top_features`。
- **组合研究**：`research/ml_alpha_portfolio.js` + CLI `ml-alpha-portfolio` + OpenClaw `ml_alpha_portfolio`。
- **权重策略**：`equal` / `risk_parity`（inverse test RMSE）/ `momentum`（正向预测收益）；仅研究分析，非下单。
- **依赖**：`requirements-ml.txt` 增 `optuna`（可选）。

## v44.1 - ML Alpha 防泄漏与统计硬化

- **基本面**：默认 `historical_training_use_fundamentals=false`；禁止当前 PE/PB 回填历史；`current_fundamentals_overlay` 仅报告用。
- **情绪**：默认 `historical_training_use_sentiment=false`；训练用 technical-only `multimodal_fused`；`current_sentiment_overlay` 仅 latest 报告。
- **walk-forward**：每段 train 内切 20% validation + embargo；输出 `train_n/val_n/test_n/best_iteration`。
- **基准**：新增 `zero_return`、`historical_mean_return`、`naive_momentum`；`ml_beats_baselines` 对比。
- **方向指标**：test 集 `direction_accuracy`、`precision_positive`、`recall_positive` 等（辅助，不替代回归）。
- **`model_quality_score`**：替代 `confidence` 语义；保留 `confidence` 兼容 + `confidence_is_quality_score=true`。
- **`leakage_check`**：输出训练是否使用当前基本面/新闻、时序切分、embargo、无 shuffle。

## v44 - ML Alpha Engine

- **`research/ml_feature_builder.js`**：14 特征 + `future_return_5d` 标签；因果 per-bar 序列（技术/情绪/体制/PE/PB）。
- **`research/ml_lgbm_runner.py`**：stdin JSON LightGBM Regressor；metrics / feature importance / latest prediction。
- **`research/ml_alpha_engine.js`**：`chronologicalSplit`（embargo）、walk-forward、`multi_factor` 基准校准、`prediction_report`、`runMlAlphaEngine`。
- **`config.json`**：`ml_alpha` 块（切分比例、LightGBM 超参、`min_samples`）。
- **CLI / OpenClaw**：`ml-alpha` / `ml_alpha`；`output_mode` summary|compact|full；`skip_sentiment`。
- **依赖**：`requirements-ml.txt`（lightgbm, scikit-learn, numpy）。
- **测试**：`research/ml_alpha_engine.test.js` 注册到 `test-research`。
- **`openclaw.skill.json` v0.44**：`agent_runtime_hints.ml_alpha_engine`；回归预测非买卖标签。

## v43 - Tech Stock Mode MVP

- **`config.json`**：`filter_rules.exclude_tech_names=false`；新增 `scanner.tech_mode`（enabled/atr_threshold/min_cap/sentiment_boost/volatility_penalty_factor）。
- **`tech_classifier.js`**：子行业分类（半导体/软件/新能源/生物医药/硬件）；`resolveEffectiveMinAtrPct` / `resolveEffectiveMinCap`。
- **`scanner_filter_rules.js` / `scanner_pool_funnel.js`**：科技股不再默认剔除；漏斗对 tech 股使用 10 亿市值门槛。
- **`market_scanner.js`**：tech 波动惩罚减半；情绪分 × boost；ATR 僵尸过滤按 tech 阈值；行输出 `tech_category` / `tech_sentiment_extras`。
- **`scanner_modes.js`**：fundamentals 增 `revenue_ttm` → PS/PEG；`scoreTechValuationComponent`；tech 股 value/default 估值权重调整。
- **`sentiment_adapter.js`**：AkShare `fund_etf_spot_em` + `stock_lhb_stock_detail_em`；TTL 缓存；扫描 graceful degrade。
- **OpenClaw**：v0.43.0；`scan*` 参数 `tech_mode`；`tech_classifier.test.js`。

## v41 - Alpha Research IC 方向与成交量硬化

- **`research/factor_orientation.js`**：`auto|normal|inverted`；在 momentum / momentum_inverted / reversal_5d 中自动选最高 Rank IC；输出 `factor_orientation`。
- **IC 驱动权重**：`|Rank IC| < 0.05` 时 technical cap 0.18；负 IC 时进一步压低技术、抬高 text/event。
- **成交量合并**：Tencent 成功后自动 merge 东财 `成交量`（`eastmoney_volume_merged`）。
- **feature_correlation 去重**：`technical_primary` 用 `multimodal_fused` + `raw_momentum` 替代 r=1 的 `technical_scanner`。
- **基本面**：bulk snapshot 优先 → cache → AkShare EM 重试。
- **CLI**：`alpha-research 000027.SZ summary` 正确识别 output mode。

## v40 - Alpha Research 数据质量 / 因子 / 输出

- **流动性指标**：`liquidity_usable` + `liquidity_usable_ratio`（Tencent amount 计为可用）；`volume_usable_ratio` 对齐 liquidity。
- **基本面**：`fundamentals_provider.js` 重试 + stale cache + 东财 bulk fallback；空字段 compact 省略。
- **Rank IC**：默认 `factor_values_mode: technical_primary`（IC 用纯技术因子，multimodal 仅展示/权重）。
- **auto_extend**：wrapper 传原始日期，由 CLI 一次 resolve，保留 `auto_extended_end_to_latest`。
- **Multimodal**：text 权重 0.4；regime 动态权重；event/microstructure `arm_details` 透明化。
- **输出**：默认 `summary` 一行结论；`buildAlphaResearchOneLiner`。

## v39 - 扫描/情绪/持仓/输出体验硬化

- **Scanner 漏票**：`watchlist_symbols` 强制进预扫描池；默认 `pre_sort_by: composite`；放宽 cap/sector/ATR；`000027.SZ` 示例。
- **扫描并行加速 (P0)**：`scan_pipeline.js` fetch→compute 流水线重叠；默认 fetch=12 compute=8；benchmark/meta 预取并行；`fast_scan` 跳过逐股 sentiment；`scan_performance.pipeline_timing` 输出耗时。
- **数据质量**：`acceptable` 需 score≥75（B 级）；`usable_with_penalty`≥60；修复 C 级 acceptable 矛盾。
- **Sentiment**：`headline_scoring.js` 规则打分（来源权重、时效衰减、高管离任等重罚）；`score_breakdown` + `cache_refresh_hint`；alpha-research 已含情绪无需单独命令。
- **输出模式**：`summary|compact|full`（CLI + wrapper `output_mode`）；`buildAlphaResearchTextSummary`。
- **持仓**：`reconcile-positions [apply]` 从 `human_ledger` 推导并同步 `paper_state`。
- **回测/模拟对齐**：`execution_costs.js` 动态滑点；paper 交易含佣金/印花税/T+1 提醒。
- **文档**：`CONFIG.md`；`SKILL.md` 工作流与 output modes 更新。
- **测试**：`framework_v39.test.js`。

## v38 - Alpha Research 数据与因子硬化

- **`alpha_research` 数据路由**：`data_source_profiles.alpha_research` 优先 `akshare_tencent`；`useCase: alpha_research`；`auto_extend_end_to_latest: true`。
- **`research/alpha_research_runner.js`**：统一入口；输出 `sentiment_summary`、`multimodal_snapshot`、`fundamentals_snapshot`、`data_warnings`。
- **情绪整合**：`buildAlphaResearchFactorInput` 拉 sentiment headlines 注入 multimodal scanner 因子。
- **成交量**：Tencent 无 share volume 时用 `amount` 作 liquidity proxy（factor_lab + multimodal）；`zero_volume_rows` 仅计 liquidity 缺失行，另报 `share_volume_zero_rows`。
- **`factor_diagnostics`**：`factor_health` 基于 signed `rank_ic`（`inverted_*` 标签）；修复 Rank IC 负但显示 strong。
- **runner 双解析修复**：`dateRange` 一次解析，避免 extend 后二次 resolve 丢失 `auto_extended_end_to_latest`。
- **基本面**：可选 `fundamentals_snapshot`（PE/PB/ROE 等）。
- **测试**：`research/alpha_research.test.js`。

## v50.1 - 回测 Regime 因果化（P0 去未来信息）

- **`backtest.js`**：移除用完整回测区间一次性判定市场状态的逻辑；每个交易信号仅使用截至该信号收盘时可见的历史前缀计算 Regime。
- **执行时序**：保持 `T` 日收盘生成信号、`T+1` 日开盘模拟成交；Regime 门禁与仓位倍率冻结在信号时点，不读取成交日之后的数据。
- **审计字段**：买入记录新增 `regime_at_signal`、`regime_as_of_date`；汇总新增 `calculation_mode=causal_prefix` 与 `execution_regime_timing=signal_bar_close`。
- **回归测试**：注入可观测 Regime resolver，断言首次信号只收到截至信号日的 30 根 bar，防止全样本泄漏重新进入主路径。
- **兼容性**：工具 manifest 未变化；Ciceye 仍维持 26 个开放研究工具与 7 个阻断执行工具。

## v51 - Governed Parameter Lifecycle

- 新增 `parameter_registry.json` / `parameter_registry.js`：参数集具备 `validated`、`experimental`、`retired` 状态，以及稳定 SHA-256 hash、版本、scope 和 trained-until 元数据。
- `backtest` 默认自动加载匹配 scope 的最新 validated 参数集；实验参数必须显式授权，retired 参数始终拒绝；运行结果返回完整 `parameter_set` / `parameter_provenance`。
- 新增 `parameter_optimize`：在每个训练窗内搜索候选参数，经过 embargo 后冻结参数在 OOS 测试窗执行；不再把既有权益曲线分段冒充重新拟合式 Walk-forward。
- 优化结果始终生成 `experimental` candidate；只输出人工晋级建议，不自动覆盖 validated 参数或触发交易。
- Ciceye bridge 增加参数优化工具、参数 provenance 表格与 UI 标签，显示参数集 ID、状态和 hash。

## 当前状态（Latest）

### v52 - WorldLens external shock module

- 新增只读 `worldlens_context` 和 `worldlens_adapter.js`，只接受同日 09:10 official、checksum/schema/model/coverage/mock 校验通过的 `worldlens.decision-context.v1`。
- 加入成员/申万行业/版本化别名映射、多板块加权、3 秒硬超时、300 秒原子缓存和失败开放；缺失永不转成零分。
- 前 10 个 Outcome 日 shadow；质量门通过后最多 15% 进入 Scanner `decision_rank_score` 与 Position research score。原 `final_score`、candidate、Alpha gate、SELL 与硬风控不变。
- 加入 20 日滚动退役、连续 3 日健康告警、反事实审计和无同日 Outcome 输入的因果边界。
- Runtime 差异审查确认 Mac mini 还包含源码基线之外的 research_pipeline wrapper/manifest 能力；发布必须定向合并，禁止用旧源码全量覆盖 Runtime。

### v51.1 - MTF Execution State v2

- 将方向、Entry、Exit、Position Action 与 Confidence 解耦；旧
  `BUY/HOLD/SELL` 仅作 deprecated 兼容字段。
- Entry 从布尔门升级为 `INVALID/WATCH/EXTENDED/PULLBACK/SETUP/TRIGGERED`
  状态机；`ENTERED` 留给持仓感知层。
- EMA20 接近度改为 ATR 标准化距离；固定 1.5% 阈值不再参与决策。
- Pullback 使用复合 rebound score；Breakout 要求有效 ATR 突破幅度、
  量能、强收盘和非追高状态。
- 新增加权 `extension_risk`，达到 75 时明确 veto 新入场。
- `signal_direction`、`signal_strength`、`evidence_confidence` 分别输出；
  `position_advisor` 优先使用 v2 字段。

- 已具备：统计卫生（rank ties）、因子治理（lineage + 双向共线性）、概率 regime、分层验证、scan cache-only 情绪、共享 bars、统一 validation report。
- 安全边界保持：`BACKTEST / RESEARCH ONLY`，`NOT FINANCIAL ADVICE`，不接真实下单。
