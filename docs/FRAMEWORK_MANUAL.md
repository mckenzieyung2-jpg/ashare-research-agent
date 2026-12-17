# Gabriella A 股量化研究框架说明书

> 当前基线：`ashare_trading_agent` v0.54.0
> 更新日期：2026-09-15（Asia/Shanghai）
> 适用范围：Gabriella / OpenClaw Runtime、Cursor 同步工作区、Gabriella Research OS 原生 macOS App  
> 安全等级：**BACKTEST / RESEARCH ONLY — 非投资建议，不接券商，不下真实订单**

本文是 Gabriella A 股量化框架的**权威主说明书**。它回答四类问题：

1. 框架由哪些部分组成，各部分如何协作；
2. 每个模块背后的量化或工程原理是什么；
3. 输出能说明什么、不能说明什么；
4. 如何调用、验证、同步和继续维护框架。

工具参数的机器可读真源仍是 `openclaw.skill.json`；配置真源是 `config.json`；本说明书负责解释系统语义、原理和完整工作流。若三者发生冲突，必须先以代码和机器契约为准修正文档，不能用文档替代真实运行结果。

---

## 1. 框架定位

Gabriella 不是一个自动选股后直接下单的机器人，而是一套由 Agent 编排的、证据优先的 A 股研究操作系统。它把数据质量、行情扫描、单股研究、机器学习、回测、参数治理、长期组合、持仓对账和前端可视化放在同一条可审计证据链中。

框架遵循五项核心原则：

1. **真实数据优先，降级必须显式。** 真实数据失败时不能把 mock、缺失值或旧快照包装成新事实。
2. **研究信号不等于交易指令。** 热度、模型预测、Alpha、组合分层都只提供研究证据。
3. **时间因果优先。** 训练、验证和回测必须使用当时可知的信息，并通过 purge、embargo、walk-forward 和 sealed OOS 控制泄漏。
4. **人类决策在最后。** 参数晋升、真实交易和持仓事实必须由人确认。
5. **缺失就是缺失。** `null`、`available=false` 和证据空缺不能被前端或 Agent 转成数值 0。

### 1.1 当前能力边界

框架可以：

- 检查日线、实时行情、成交量和基本面数据的来源与质量；
- 生成技术信号、多周期确认、候选池和研究队列；
- 计算因子 IC、Rank IC、衰减、稳健性、过拟合风险和方向翻转；
- 训练 LightGBM 回归模型，并做时间序列样本外验证；
- 运行满足 A 股执行语义的回测、策略比较和参数优化；
- 形成半年至两年的长期科技成长研究组合；
- 记录真实人工成交、维护本地镜像账本并生成持仓建议；
- 把研究过程、证据缺口和风险边界呈现在 ResearchOS 原生 App 中。

框架不能：

- 连接券商或自动提交真实订单；
- 使用融资、杠杆、卖空或高频撮合；
- 把 ML 输出描述为上涨概率或确定性预测；
- 把 scanner 排名、tape heat、long growth bucket 当成买入建议；
- 在没有龙虎榜、连板、炸板或盘口数据时断言“游资正在接力”；
- 用当前基本面或当前新闻回填历史样本；
- 自动把实验参数晋升为 validated。

---

## 2. 总体架构与数据流

```mermaid
flowchart LR
  U["子然 / OpenClaw UI / ResearchOS 原生 App"] --> G["Gabriella 主会话"]
  G --> W["openclaw_wrapper.js"]
  W --> C["index.js 命令编排"]
  C --> D["数据与质量层"]
  D --> S["扫描与双池"]
  D --> A["单股 Alpha 研究"]
  D --> M["ML Shadow"]
  D --> B["回测与参数治理"]
  S --> E["市场/个股生态证据"]
  A --> R["研究结论与风险缺口"]
  M --> R
  B --> R
  E --> R
  R --> V["Gabriella Quant Research OS"]
  R --> H["人工确认"]
  H --> L["Human Ledger / 持仓镜像"]
```

### 2.1 三层运行形态

| 层 | 位置 | 职责 |
|---|---|---|
| 源码基线 | 本仓库 | 开发、测试、提交、发布说明 |
| OpenClaw Runtime | `~/.openclaw/skills/ashare-trading-agent/` | Gabriella 实际调用的执行副本 |
| Cursor 工作区 | Cursor 项目内 `.openclaw/skills/ashare_trading_agent/` | 调试、可视化联调和另一开发入口 |

同步时只能覆盖框架代码，必须保留各机器上的 `.venv`、token、`config.json`、账本、缓存、模型和报告等本地状态。不得使用带 `--delete` 的破坏性镜像覆盖 Runtime。

### 2.2 唯一 Agent 入口

```bash
node openclaw_wrapper.js <tool_name> '<json_arguments>'
```

OpenClaw 不应直接 `require()` 内部模块，也不能绕过 wrapper 修改状态文件。wrapper 负责：

- 工具名与参数校验；
- 命令映射；
- 输出信封和安全标识；
- 对写状态工具施加明确边界；
- 保持 Agent 和 CLI 的稳定契约。

典型返回信封：

```json
{
  "ok": true,
  "tool": "alpha_research",
  "command": "alpha-research",
  "banner": "BACKTEST / RESEARCH ONLY",
  "not_financial_advice": true,
  "exit_code": 0,
  "stdout": "..."
}
```

`ok=false` 时必须读取 `error` / `stderr`，不能根据上一次结果补写结论。

---

## 3. 工具全景：当前三份 manifest 均声明 **48 个**可调用工具

截至 2026-09-15，源码、Mac mini OpenClaw Runtime 与当前 Cursor 工作区的
`openclaw.skill.json` 都声明 **48 个**可调用工具，其中包含
`worldlens_context`，以及 11 个 `research_pipeline_*` 研究生命周期入口。
自 2026-09-17 起 manifest 已声明这些工具名且 wrapper 放行，实测
`research_pipeline_list` 返回 `ok: true`。

因此能力判断必须以当前 manifest 的 `tools[]` 和 wrapper 校验为准。磁盘上残留的
研究生命周期模块或旧工具分组本身不构成调用入口。新增或恢复工具入口必须同时
更新 manifest、wrapper 与回归测试，不能由 Gabriella 在对话中试探调用。

`signal_review` 是只读五日信号复盘。它读取 `signal_review.input.v1`，按 known_time 的最后完成日收盘计算参考收益，不把 event_time 当成起算点，也不改 scanner 分数、排序、准入或执行。没有 known_time 证据时只能标 retrospective，不能混入可交易样本。基准缺失保持空值。产物是 review JSON、metrics CSV 和 PNG，日志追加在 `data/signal_review_journal/`，重跑同一身份不改写旧记录。

### 3.1 日常热路径

日常对话优先使用以下核心工具，避免一次性调用所有重模块：

| 目的 | 首选工具 | 说明 |
|---|---|---|
| 数据可信度 | `data_health` | 按下游 use case 检查数据源、mock、成交量语义 |
| 最新行情 | `quote` | 近实时快照，不是交易所 Level-2 |
| 扫描候选 | `scan_top` | 返回 compact 候选、双池和研究队列 |
| 候选解释 | `best_candidates` | 带理由、风险与下一工具 |
| 单股深研 | `alpha_research` | 因子方向、IC、稳健性、基本面快照 |
| 多周期确认 | `mtf_signal` | 日线方向与 60 分钟入场确认 |
| 真实成交记录 | `record_human_trade` | 只写 Human Ledger，不自动改持仓镜像 |
| 对账 | `reconcile_positions` | 预览或 apply 到本地 paper_state |
| 真实账本 | `human_ledger` | 查询人工成交与推导持仓 |
| 持仓建议 | `position_advice` | 基于已同步持仓的研究诊断 |
| 系统概览 | `agent_summary` | 汇总状态与证据，不触发交易 |

### 3.2 完整工具分组

| 分组 | 工具 |
|---|---|
| 数据 | `data`, `quote`, `data_health` |
| 信号与情绪 | `signal`, `mtf_signal`, `sentiment` |
| 扫描 | `scan`, `scan_top`, `best_candidates`, `best_candidates_chat` |
| 回测与比较 | `backtest`, `compare`, `compare_basket` |
| 参数与 PIT | `parameter_optimize`, `pit_universe` |
| Alpha / ML / 长期组合 | `alpha_research`, `ml_alpha`, `ml_alpha_portfolio`, `long_growth_portfolio`, `correlation_matrix` |
| 配对研究 | `pair_signal`, `pair_backtest`, `pair_universe` |
| 持仓与账本 | `sync_positions`, `reconcile_positions`, `record_human_trade`, `human_ledger`, `position_advice` |
| 本地模拟 | `paper_buy`, `paper_sell`, `journal`, `review` |
| 批处理与诊断 | `agent_summary`, `daily_post_market`, `full_pipeline_check` |
| 研究假设生命周期 | 11 个 `research_pipeline_*` 工具；包含注册、可恢复运行、审查、显式封存、结算、孵化、衰减与退役 |

### 3.3 输出模式

| 模式 | 适用场景 | 特点 |
|---|---|---|
| `summary` | 主会话快速解释 | 一行或短结论，最省上下文 |
| `compact` | 前端、Agent 编排 | 保留关键 JSON，去掉大型数组 |
| `full` | 审计、调试、研究报告 | 完整证据、诊断和曲线 |

日常扫描建议：

```bash
node openclaw_wrapper.js scan_top '{"limit":5,"max_symbols":20,"depth":"fast","output_mode":"compact"}'
```

单股深研建议：

```bash
node openclaw_wrapper.js alpha_research '{"symbol":"600519.SH","output_mode":"summary"}'
```

### 3.4 Gabriella 的调用纪律

工具清单不等于调用计划。Gabriella 每次必须先判断用户意图、研究对象、时间
语义、已有证据和最小充分工具链，再调用 wrapper。详细路由、检查项、重试与
停止条件以 `docs/AGENT_OPERATING_PROTOCOL.md` 为准；可测试的意图、事实源和
写入门禁映射位于 `config/agent_operating_protocol.json`。

核心约束如下：

- 快问题先用轻工具，重研究从 summary/compact 开始；
- 每次调用后检查状态、provenance、时间、mock/degraded、覆盖率和核心字段；
- 证据缺失不触发“自动跑完全部模块”，下一工具必须对应一个会改变结论的缺口；
- 单股研究不默认进入 `position_advice`；
- `human_ledger` 是真实人工成交事实入口，`paper_state` 是研究镜像，
  `ai_paper_state` 是模拟盘；
- `reconcile_positions` 必须先 `apply=false`，不一致时展示差异并取得明确授权；
- Market Ecology、Strategy Router、MTF Entry、Alpha、ML、Scanner 与长期分桶
  都是研究证据，不是现实订单。

---

## 4. 数据层：为什么“数据可用”不等于“数据可信”

### 4.1 场景化数据路由

同一数据源不一定适合所有任务。框架通过 `data_source_profiles.<use_case>` 为 `quote`、`scan`、`mtf`、`backtest`、`alpha_research`、`ml_alpha` 等场景设置不同优先级。

原因是：

- 实时报价重视时效；
- 回测重视历史一致性、复权和字段语义；
- Alpha/ML 还要求可用成交量和严格时间边界；
- 扫描必须在速度、覆盖率和数据质量间折中。

因此调用 `data_health` 时应传入与下一工具一致的 `use_case`。

### 4.2 Tushare 与回退链

Tushare token 从环境变量 `TUSHARE_TOKEN` 或本地 `.tushare_token` 读取，不能写入 Git。Tushare 日线接入会统一单位：

- `vol`：从“手”转换为“股”；
- `amount`：从“千元”转换为“元”；
- 同时获取 `adj_factor` 生成前复权序列。

提供者失败时，`fallback_attempts`、`selected_source_reason` 和降级原因必须保留。研究关键路径 `backtest`、`alpha_research`、`scan`、`mtf` 默认禁止静默使用 mock。

### 4.3 成交额与成交量不是同一件事

部分行情源只稳定提供成交额。框架不能把 amount 当作 share volume。成交量增强链会尝试合并真实股数；全部失败时才允许用 `amount / close` 做低置信代理，并通过以下字段披露：

- `volume_enrichment.source`；
- `share_volume_usable_ratio`；
- `volume_confidence`；
- `amount_vs_volume_warning`。

这直接影响量比、换手代理、流动性、Scanner 和 Alpha 因子质量。

### 4.4 复权与价格语义

研究必须区分：

- 原始价格：接近当日可交易价格；
- 前复权价格：用于连续技术研究；
- 总回报：需要现金分红与公司行为的完整处理。

框架不会把前复权收益偷偷命名为 `total_return`。数据不足时总回报必须保持不可用。

### 4.5 基本面证据

基本面快照会标注实际来源。历史 Eastmoney 派生缓存默认不可信，不能因为缓存中存在 PE/PB 就当作当前基本面确认。若 `fundamentals_snapshot.source` 缺失，结论必须写成“本轮主要基于技术/资金流/因子排序”。

### 4.6 日线缓存 `daily_bar_cache.v1`

`daily_bar_cache.js` 把真实提供者返回的日线按
`runtime/daily_bar_cache/<symbol>/<price_semantics>/<source>.json` 落盘，按日期
合并、加文件锁，最多保留 `daily_bar_cache.max_bars`（默认 1500）根。

- 只写入真实且质量可接受的数据；mock、`none` 和失败结果永不入缓存，mock
  模式也不读缓存。
- 读取按场景的日线来源优先级逐一尝试；`resolveSymbolData` 用 `tail` 覆盖判断
  （最新一根必须是上海时区 15:05 后的最近完整交易日），`resolveSymbolBarsForRange`
  用 `range` 覆盖判断（起止日期都需覆盖）。不满足就回到提供者链并回写。
- 命中时 `selected_source_reason=daily_bar_cache`，并附 `daily_bar_cache` 元信息；
  `source` 仍是原始提供者，不伪装成新数据源。损坏文件视为未命中。
- 关闭方式：调用参数 `dailyBarCache:false`、环境变量 `ASHARE_DAILY_BAR_CACHE=0`
  或配置 `daily_bar_cache.enabled=false`；目录可用 `ASHARE_DAILY_BAR_CACHE_DIR` 覆盖。
- 缓存属于机器本地状态，不提交 Git，`rsync_to_managed_skill.sh` 已排除该目录。

---

## 5. Scanner 与双池体系

### 5.1 Scanner 的两阶段漏斗

Scanner 不是对全市场每只股票都运行同样昂贵的研究，而是：

1. 获取批量市场快照；
2. 做流动性、市值、停牌、ST、行业上限等预筛选；
3. 按 `composite`、涨幅、成交额或换手预排序；
4. 强制纳入 watchlist；
5. 对进入深度池的股票拉取 K 线并计算因子；
6. 生成候选阶段、追高风险和研究队列。

这样做的工程原理是把网络 I/O 和指标计算限制在可控规模，同时保留 watchlist 防漏机制。

### 5.2 分数的正确语义

| 字段 | 含义 | 不能解释为 |
|---|---|---|
| `final_score` | 历史因子、技术趋势与研究质量综合分 | 买入决策分 |
| `early_signal_score` | 早期异动特征 | 必然启动 |
| `tape_heat_score` | 量价活跃与拥挤度 | 上涨空间 |
| `realtime_overlay_score` | 当前行情辅助注意力 | Alpha 或回测证据 |
| `attention_score` | 研究优先级 | 买入建议 |
| `rank_score` | 特定 scan mode 的最终排序字段 | 预期收益率 |

当盘中涨幅较大、`chase_risk_level=high`、`candidate_stage=extended` 或存在 `realtime_overheat_penalty` 时，只能表达为“已拉升，等待回撤或下一次确认”。

基础信号分的权重由 `scanner_score_contract.v1` 声明（`config.scanner.score_contract`，
默认 trend 0.5 / tape_heat 0.3 / risk 0.2）。三项必须齐全、非负且和为 1，否则回退
默认值并标记 `default_invalid_config`。每行、`score_breakdown` 和 `universe_meta`
都携带 `score_contract` 来源，便于复算；契约固定 `router_writeback=false`、
`shadow_only=true`。传入 `pit_universe(s)` 时可附带
`score_contract_pit_comparison`，只比较候选权重与当前权重的排名重合度
（top-k、Spearman、最大名次变化），不改写任何行、排序或 Router。

### 5.3 候选阶段

- `confirmation_candidates`：趋势与研究证据相对完整，适合继续深研；
- `early_watch_candidates`：出现早期异动，但确认不足；
- `extended_candidates`：已经走强或拥挤，追高风险高；
- rejected/diagnostics：没有通过数据、流动性、风险或研究门槛的证据。

这些是研究分层，不是交易动作。

### 5.4 稳定核心池与动态机会池

双池由 `research_universe.dual_pool.v1` 表达：

- **核心池**：作为长期、稳定、跨行业的 ML 训练和验证样本。它不因当天 Scanner 排名自动进出，也不再使用“股价 ≤ 50 元”作为准入条件。
- **动态池**：由当日扫描产生，用于发现阶段性机会和异常行为。它可以频繁变化，但变化必须带进出原因。

核心池的原理不是“80 只一定最好”，而是让横截面样本具备足够行业覆盖、流动性、历史长度和存活状态，降低单一风格偏差。样本数可以随 PIT、停牌、上市时长和数据质量变化。

### 5.5 核心池与 Long Growth 的关系

核心池是**训练/验证样本池**，Long Growth 是**长期研究分类器**。二者可以共享候选来源，但不能混为一谈：

- 一只股票可以适合作为 ML 样本，但不满足长期成长逻辑；
- 一只高质量长期成长股也可能因历史长度不足暂不适合 ML；
- Long Growth 的 `core_candidates` 不等于双池中的稳定核心池；前者是组合桶，后者是研究宇宙。

---

## 6. 单股技术与多周期信号

### 6.1 `signal`

轻量信号引擎综合 EMA、MACD 和波动，输出 BUY/SELL/HOLD 形式的技术状态。这里的 BUY/SELL 是模型内部信号标签，不是实际订单。

原理：

- EMA 描述趋势方向；
- MACD 描述趋势加速度与动量变化；
- 波动率用于降低高噪声环境中的置信度。

### 6.2 `mtf_signal`

多周期框架把“方向”和“时点”分开：

- 日线判断主要趋势；
- 60 分钟判断回踩、重新转强或破位；
- 目的是避免只因日线强势就在盘中追高。

MTF v2 不再把 `BUY/HOLD/SELL` 当作主输出，而是拆成：

- `market_signal`：带符号方向 `-1..1` 和方向强度 `0..100`；
- `execution_state.entry_state`：`INVALID → WATCH → EXTENDED/PULLBACK → SETUP → TRIGGERED`；`ENTERED` 由持仓感知层填写；
- `execution_state.exit_state`：`SAFE/WARNING/TRIGGERED`；
- `position_action`：纯 MTF 固定为 `NONE`，因为没有当前仓位、成本和风险预算；
- `confidence_decomposition`：方向、强度与证据可信度分别表达。

固定的“距离 EMA20 不超过 1.5%”已退出决策。当前使用：

```text
ema_distance_atr = (60m close - 60m EMA20) / ATR60
```

`0..0.5 ATR` 为 near，`0.5..1.0 ATR` 为 acceptable，`1.0..1.5 ATR`
为 extended，超过 `1.5 ATR` 为 chase risk。这样相同百分比距离会根据股票
自身波动率得到不同解释。

Pullback Entry 不再由一根阳线布尔判断。`rebound_assessment` 按支撑触碰、
重新站回 EMA20、高于前收、阳线实体、收盘位置和量能确认形成 0–100 分；
达到 70 且关键结构同时满足才算 confirmed。

Breakout Entry 要求强上升趋势、收盘有效突破 20 根小时线高点至少 0.1 ATR、
量比不低于 1.3、收盘位于 K 线高位，同时追高风险未 veto。仅盘中刺破或无量
突破只进入 SETUP，不进入 TRIGGERED。

`extension_risk` 由 EMA20 的 ATR 距离、5 根小时线收益 z-score、量能尖峰和
强势收盘加权组成。达到 75 时 `veto_new_entry=true`，语义是“明确禁止追价”，
不是简单的“没有买点”。

旧 `action=BUY/HOLD/SELL` 为兼容 `position_advisor` 等既有消费者暂时保留，
并标记 `legacy_action_deprecated=true`。持仓建议已优先读取 v2 方向与 Exit 状态。

多周期信号仍需与数据质量、regime 和 Alpha 证据一起使用；Alpha 只描述预期
edge，不直接改变 Entry Timing。

---

## 7. Alpha Research：从“看起来有效”到“样本外可解释”

### 7.1 研究对象

`alpha_research` 研究的是一个因子与未来收益排序之间是否存在稳定关系。核心不是某一次预测对不对，而是：

- IC / Rank IC 是否稳定；
- 因子是否需要翻转方向；
- 效果是否衰减；
- 不同市场状态下是否一致；
- 是否存在过拟合或冗余特征。

### 7.2 IC 与 Rank IC

- IC 通常衡量因子值与未来收益的线性相关；
- Rank IC 使用秩相关，更适合非线性但单调的横截面关系；
- IC 接近 0 表示排序预测力弱，不等于标的一定不上涨；
- 负 IC 可能意味着反转因子有效，也可能只是样本噪声。

### 7.3 因子方向治理

`factor_orientation` 可以选择：

- 原始 momentum；
- `momentum_inverted`；
- `reversal_5d`。

自动翻转不能只看全样本负 IC，必须满足绝对 IC 门槛并检查 purged CV / walk-forward 样本外稳定性。报告时优先引用 oriented `rank_ic`，同时保留 `rank_ic_raw`；若 `orientation_unstable=true`，必须警告方向不稳定。

### 7.4 研究质量门

研究流水线包括：

- 因子诊断；
- decay / 半衰期；
- robustness；
- overfit checks；
- rolling IC；
- purged CV；
- feature correlation；
- regime-stratified validation。

`research_quality_score` 对 soft reject 和 hard reject 设置上限，避免一个在关键门控失败的因子仅靠某些漂亮指标取得高总分。

### 7.5 多模态融合

技术、微观结构代理、事件和文本情绪可以形成 `multimodal_snapshot`。但必须看：

- `included_in_factor` 是否为 true；
- 是否只是 latest 展示；
- 文本是否具有当时可得时间戳；
- 弱 IC 时是否被 `ic_weight_adjustment` 降权。

基本面快照默认不进入历史 IC 验证，不能把展示字段说成因子证据。

### 7.6 `factor_tearsheet.v1`

`alpha_research` 现在同时生成面向审计和原生 Research OS 的
`factor_tearsheet.v1`。它不会建立第二套因子算法，而是把同一次 Gabriella
研究中的因子序列整理为统一证据：IC/Rank IC、滚动 Rank IC 与 IR、时间序列
分位收益、单调性、多空价差、因子换手代理、双边成本压力、Alpha 衰减和
半衰期。

单股研究不能凭空产生行业或市值横截面，因此这两类分层在没有横截面数据时
必须返回 `available=false, reason=cross_section_required`。成本压力是诊断，
不是实际组合换手。早停和数据失败也返回同一 schema，但所有不可用数值为
`null`，并保留门禁原因，禁止用 0 填补。

Alphalens Reloaded 只允许作为固定 fixture 的离线交叉验证裁判，不进入
OpenClaw Runtime 依赖，也不拥有 Gabriella 的准入结论。

固定横截面 fixture 位于 `research/fixtures/factor_tearsheet_oracle.json`，使用
`scripts/validate-factor-tearsheet-alphalens.py` 验证日度 Rank IC 和分位原始
收益。依赖单独列在 `requirements-oracle.txt`，只能装入开发/临时环境。

### 7.7 qlib 量价特征（研究候选）

`research/factor_lab/volume_price_features.js` 按 qlib Alpha158（MIT）定义
独立实现六族量价特征，窗口默认 5/10/20/60：`CORR`（收盘价与对数成交量
相关）、`CORD`（涨跌幅与量变相关）、`VMA`、`VSTD`、`WVMA`（量加权涨跌幅
波动）、`VSUMD`（量能 RSI）。特征严格因果；股数成交量不可用或为 0 时输出
`null`，不填补。它们尚未接入 `alpha_research`、Scanner、ML 特征集或 Router。

`scripts/research-qlib-volume-price-features.js` 是预注册横截面研究：当前沪深
300 成分（幸存者偏差）、次日开盘到 t+1+h 开盘标签（剔除次日一字涨停）、
2021–2023 发现期（标签在 2023-12-31 截断）与 2024 起留出期、对 20 日收益和
20 日波动率做秩回归中性化、仅用不重叠日期计算 t 值。

2026-11 首次研究结论：24 个特征没有一个在发现期达到中性化 |t|≥3 的入选门槛。
仅 `CORD20/60` 在两期均为负 Rank IC（|t| 约 2–2.6），但事后探索的周频前 20%
多头组合扣费后两期均跑输等权基准。腾讯前复权只复权价格，成交量为原始股数，
送转日附近量比会跳变。结论：大盘股截面中这些特征不构成可用 Alpha，不改变
任何默认行为。

---

## 8. Machine Learning Shadow

### 8.1 模型目标

`ml_alpha` 使用 LightGBM 预测连续的 `future_return_5d`。这是回归问题，不是 BUY/SELL 分类，也不是上涨概率。

特征可包括 EMA spread、RSI、MACD histogram、ATR、20 日波动、量比、20 日动量、市场状态和受控的多模态变量。

### 8.2 为什么必须 purge 与 embargo

假设第 t 行标签使用 t+1 到 t+5 的收益。如果训练集末端与验证集开端紧邻，训练标签会包含验证期价格，这叫标签重叠泄漏。

- **purge**：删除训练边界附近、标签窗口跨入未来区间的样本；最少覆盖 forward horizon；
- **embargo**：在 purge 之外再留一段不用的数据缓冲，降低相邻样本依赖；
- 二者必须分别记录，不能混为一个词。

### 8.3 时间序列验证

框架使用 chronological train/validation/test，以及 purged-embargo walk-forward：

1. 只用过去训练；
2. 在后续窗口验证；
3. 时间向前滚动；
4. 汇总每折性能与特征稳定性；
5. 外层 sealed OOS 不能参与模型或参数选择。

### 8.4 质量门与基准

模型必须先与简单基准和多因子基准比较。`model_quality_score` 是模型研究质量分，不是预测置信概率。

挑战模型在证据可用时必须同时超过可解释基线的 Rank IC、成本后顶部
超额收益和可执行组合超额收益，并满足最差折底线。若某一侧没有可执行
组合证据，该维度标记为不可比较，不能把缺失值当作零；但其余统计门仍
必须通过。

只有 `quality_status=accepted_shadow` 时，预测才可进入**研究排序或分析权重**；即使通过，以下字段仍必须为 false：

- `backtest_decision_eligible`；
- `scanner_score_eligible`；
- `live_or_paper_execution_eligible`。

被 rejected 的模型不是“运行失败”，而是“运行完成但没有证明样本外预测价值”。失败指标本身也要作为证据保存。

### 8.5 可解释性

LightGBM 使用 `pred_contrib=True` 形成 TreeSHAP 风格贡献。贡献方向来自模型对该样本的边际贡献，而不是“原始特征为正所以利多”。前端只应显示有限的 Top 正负驱动，并保留不可用原因。

### 8.6 当前限制

- 当前基本面不得回填历史；
- 最近新闻不得回填历史；
- 单股时间序列样本不足时可能无法接受；
- 横截面模型需要 PIT 成分、行业覆盖和足够多股票；
- MLP 只有在数据规模、稳定基准和防泄漏验证成熟后才值得加入，不能因为模型更复杂就假定更有效。

### 8.7 Python 与 scikit-learn 运行环境

Ridge、ElasticNet 与浅层 MLP 依赖 `scikit-learn`，因此它不是可省略的
展示依赖，而是横截面模型竞争的必要运行组件。依赖版本由
`requirements-ml.txt` 治理。

ML 子进程默认使用仓库根目录 `.venv/bin/python`，与数据提供者和
LightGBM 共用隔离环境；只有显式设置 `ASHARE_ML_PYTHON` 时才覆盖该
选择。不得因系统 Python 恰好可用而绕过项目环境，否则测试与 Runtime
可能加载不同的 NumPy、scikit-learn 或 LightGBM 版本。

---

## 9. 回测与 A 股执行语义

### 9.1 信号与成交分离

框架按 T 日收盘确认信号，在 T+1 开盘模拟成交。这防止使用当天收盘后才知道的信息在当天价格成交。

### 9.2 T+1 与涨跌停

- 当日买入不能当日卖出；
- 涨停锁定时买入可能不可成交；
- 跌停锁定时卖出可能不可成交；
- 未成交、延迟成交和期末 pending 必须在 Decision Ledger 中体现。

成交匹配有两种：`open_slip`（次日开盘 ± 滑点，单标的回测默认）与
`bar_cross`（以信号收盘为限价，T+1 K 线需穿过才成交；组合回测可显式传入）。
`tryBuy` / `trySell` 由 `backtest.js` 导出，供 `portfolio_backtest` 复用；
`bar_cross` 未穿过时返回 `blocked_stage=match` / `limit_not_crossed`，订单按
`fill_ttl_sessions` 重试后记入 `dropped_orders`，不得静默消失。

市场状态基准必须是真实指数（默认 `000300.SH` / `000905.SH` / `399006.SZ`），
禁止用个股代理。`resolveMultiBenchmarkRegime` 输出 `regime_source`
（`real_index` / `real_index_partial` / `unavailable`）与
`benchmark_provenance`；全部不可用时 `regime_weight` 中性化为 1，并在
scan hints 中说明原因。`index_data.allow_stock_proxy_fallback` 默认 false。

### 9.3 成本模型

回测考虑：

- 佣金及最低佣金；
- 卖出印花税；
- 基础滑点；
- 低流动性动态滑点。

忽略成本的策略常把高换手噪声误判成 Alpha，因此换手与成本必须同时审阅。

### 9.4 Decision Ledger 与 Signal Funnel

`decision_trace.v1` 逐日记录信号如何经过 regime、流动性、T+1 和执行门；`signal_funnel.v1` 汇总每道门拦截了多少信号。

它们是可观测性层，不应改变原始交易、费用或净值。Golden regression 用于保证打开 tracing 前后结果完全一致。

### 9.5 曲线与指标

前端应同时展示：

- 策略净值与基准；
- 回撤曲线；
- 买卖标记；
- 交易表；
- 年化、波动、Sharpe、最大回撤、换手；
- 数据和价格语义。

缺少曲线或指标时显示“无证据”，不能补成 0。

---

## 10. 参数优化与治理

### 10.1 嵌套 Walk-forward

参数优化在开发区间内滚动选择候选，使用 purge 与 embargo 保护时间边界；外层 holdout 完全密封。

候选排序原则是：

1. 先满足最低交易数等可行性约束；
2. 再比较跨折 OOS；
3. 再看邻域平坦度和稳定性；
4. 最后才评价密封外层结果。

若没有候选满足约束，返回 `no_feasible_candidate`，而不是硬选一个冠军。

### 10.2 参数状态

| 状态 | 含义 |
|---|---|
| `experimental` | 新搜索或运行时覆盖，仅供研究 |
| `validated` | 经过人工审阅后允许被回测默认解析 |
| `retired` | 已退役，不能执行 |

参数优化永远不会自动 promotion。每次回测记录有效参数和 SHA-256 hash，保证结果可追溯。

### 10.3 策略准入与市场状态选择

“规则能够计算”不等于“策略已经有效”。所有现有与新增策略必须按
`strategy_admission_registry.v1` 依次经过：源码权利、确定规则、无未来
函数、数据可得性、A 股执行兼容、市场状态准入、regime 分层
Walk-forward、sealed OOS、成本/流动性压力、shadow 孵化与衰减复核。

`market_regime_eligibility` 位于 Walk-forward 与 sealed OOS 之前。每个
策略声明在 `trending_up / sideways / high_vol_down` 下属于：

- `PREFERRED`：风格匹配，作为优先研究候选；
- `ELIGIBLE`：允许作为次级候选或控制组；
- `SUPPRESSED`：风格不匹配，不应优先研究新入场；
- `BLOCKED`：禁止新入场，但退出与风险评估继续运行；
- `UNAVAILABLE`：市场状态未知或概率证据模糊，不得强行选策略。

有概率输出时，当前最低主导概率为 0.55。动态 Router 必须与固定策略
控制组在相同 PIT 股票池、日期、成本和执行语义下做 OOS 对照；市场
趋势匹配只是待验证假设，不是 Alpha 证明。详细契约见
`docs/STRATEGY_ADMISSION_PROTOCOL.md`。

### 10.4 六策略统一基线审计

`strategy_baseline_audit.v1` 用同一股票池、日期、数据源、成本和 A 股执行
语义审计六个现有规则策略。它按股票汇总收益、回撤、Sharpe、Profit
Factor、交易覆盖与收益贡献集中度，同时从完整成交记录中按**入场信号
时的因果市场状态**归因已实现盈亏。

该审计刻意不输出“winner”：描述性收益排序不能选择策略，更不能触发
Router、参数晋升或订单。每个策略只可能获得：

- `INSUFFICIENT_EVIDENCE`：股票数、闭环交易数、状态覆盖或数据成功率不足；
- `FEASIBILITY_EVIDENCE_READY`：样本足以继续研究，但不代表 Alpha 有效；
- `admission_decision_eligible=true`：还必须同时具备历史逐期 PIT 股票池和
  sealed OOS；前两项通过而这两项缺失时仍不可准入。

回测结果中的 `backtest.trade_regime_summary.v1` 使用 FIFO 将每个卖出批次
归因到对应买入时的 regime。`total_return_pct` 包含期末持仓按市值计价的
未实现盈亏，而 regime 的 `realized_pnl_cny` 只包含已经闭环的批次；因此
必须同时查看 `trade_completion.closure_ratio` 和 `open_lots_at_end`，不能用
期末浮盈冒充已验证收益。

命令行入口是 `scripts/run-strategy-baseline-audit.js`。只有单期快照时仍只能
运行旧的“当前核心池可行性基线”。当输入包含多期快照时，脚本自动进入
`monthly_pit`：每个 symbol 只在对应快照的生效区间运行，输出
`strategy_baseline_audit.v2`。各月区间独立模拟，不跨月携带仓位；这一限制
必须随报告保留，且 `promotion_eligible` 仍为 false。

### 10.4.1 研究候选：`volume_price_resonance`

价量共振择时（华创证券《成交量的奥秘：另类价量共振指标的择时》的独立
实现，未复制任何无许可证代码）：

- `价格动量 = HMA(close,50) / HMA(close,50)[t-3]`；
- `量能动量 = HMA(volume,5) / HMA(volume,100)`；
- `共振 = 价格动量 × 量能动量`；
- `SMA(close,5) > SMA(close,90)` 时阈值为 1.125，否则为 1.275；
- 空仓且共振高于阈值时 BUY，持仓且共振不高于阈值时 SELL。

`variant=paper` 保留原文规则；默认 `variant=adapted` 增加框架惯例：
信号 K 线必须收阳或平盘（与假突破过滤一致），并沿用 `stop_loss_pct` 止损。
成交量口径与 `bar_liquidity` 一致：股数可用时用股数，否则整条序列改用成交额。

它位于 `RESEARCH_STRATEGIES`：`runBacktest` 与 `getStrategySignal` 可按名
调用，但不在 `getStrategyNames()`、`compare`、基线审计、工具枚举、Strategy
Router 或准入注册表中，因此不改变能力契约。回测引擎为所有策略只读注入
`position_shares` 与 `avg_entry_price`，现有六策略不读取这两个字段。

`scripts/research-volume-price-resonance.js` 用腾讯公开前复权日线、框架成本
与涨跌停模块做满仓多空切换对照，输出写到仓库外（默认 `/tmp/vpr_study`）。
2026-11 首次研究结论：单股量能 HMA(5) 噪声大，信号中位持续约 2 天，每只股票
每年约 20+ 次往返，成本拖累显著；20 只大盘股 2021–2026 等权组合 CAGR 为负，
弱于买入持有和多数基线；在宽基 ETF 上仅降低回撤。该策略保持
`baseline_only`、不可晋升，结果不是 Alpha 证据。

### 10.5 PIT Release Gate

`pit_release_audit.v1` 区分 `observed_at`、`released_at`、`as_of` 与
`effective_from`。发布时间晚于研究截面、观察时间晚于截面、数据在发布前
生效、当前 overlay 回填历史等情况都会形成明确警报。当期信息不完整时，
可冻结上一完整截面；若此前没有完整截面，则当期不可用。

报告记录每期成员 hash、调入、调出、留存、冻结来源和不可用原因。
`pit_universe` 继续通过原工具返回该审计，不增加 OpenClaw 顶层工具或交易
权限。

### 10.6 Router sealed 对照契约

`strategy_oos_comparison.v1` 只接受已经完成的一次性 sealed 结果，并要求固定
策略与 Router 的 universe、dataset、日期、execution 和 cost hash 完全一致。
它只输出差值和集中度复核材料，不选择 winner、不改 Router；允许的最高状态
仍是 `experimental_shadow`。下一期协议文件保持 `unarmed`，日期和证据 hash
为空，必须人工冻结后才能运行，不能复用已经消费的 2026Q2 窗口。

---

## 11. Long Growth Portfolio

### 11.1 研究周期与目的

该模块用于半年至两年的科技成长组合研究，关注行业地位、增长质量、盈利支撑、估值纪律、商业逻辑和入场节奏。

### 11.2 评分结构

- `growth_quality`：收入/利润增长是否有质量；
- `earnings_support`：是否有真实利润基础支撑；
- `valuation_discipline`：估值是否透支；
- `industry_leadership`：行业相对位置与规模；
- `business_logic`：证据链是否能解释持续增长；
- `entry_timing_score`：只决定建仓节奏，不改变长期质量。

### 11.3 组合桶

- `core_candidates`：证据相对完整、长期逻辑更强；
- `satellite_candidates`：弹性更高、风险或证据缺口更多；
- `watchlist`：方向值得跟踪但尚未满足门槛；
- `reject_list`：存在关键缺口或 thesis 被否定。

`long_growth_score` 不是买入信号；`expected_cagr` 是保守利润增长假设，不是股票收益保证。

### 11.4 Kill / Reduce Conditions

- Kill Conditions：商业假设被证伪时移出组合研究；
- Reduce Conditions：估值、波动或证据恶化时降低风险；
- Kill 条件优先于“核心仓”标签，不能因历史分类而忽略新事实。

---

## 12. 市场生态、个股生态与 Strategy Router

### 12.1 市场生态

`market_ecology.v2` 把证据拆成五层：宏观流动性、市场宽度、资金结构、
风格轮动和投机生态。每层都必须给出 `status / direction / score /
confidence`、原始指标、来源、四类时间戳、支持与反向证据、缺失项和降级
原因。真实测得的 0 保留为 0；没有数据则是 `null + unavailable`。

宏观层只读 WorldLens 的冻结 `worldlens.decision-context.v2`；v1 合约继续
兼容，但明确标记“宏观层未接入”。其余四层由 Gabriella 的 A 股数据生成，
不把 Gabriella 结果回传 WorldLens，因此不存在循环推断。

每次扫描会生成内容寻址的不可变生态快照和摘要索引。快照用于历史轨迹、
状态切换与后验归因，不参与 Scanner 分数、Alpha、既有回测或交易。

### 12.2 为什么过去有很多 0

旧快照曾把三类情形混在一起：

1. 真实测量值为 0；
2. 没有满足活跃阶段的候选；
3. 行业、龙虎榜、板事件或历史快照根本未接入。

现在的规则是：

- 行业覆盖为 0 时，题材集中/扩散必须 `available=false`；
- 候选接力代理为 0 时要说明只是没有 `confirmation / early_watch` 样本；
- 龙虎榜席位、净买入、连板、炸板、tick/order-book 未接入时必须显示“证据未接入”，不能写成 0。

### 12.3 个股生态

网页中的个股生态以当前 symbol 为中心，组合：

- 价格与流量：盘中涨跌、量比、收盘位置、异常波动；
- 结构：日线趋势、入场类型、退出风险、追高风险；
- 横截面：扫描阶段、关注度分位、tape heat 分位、Rank IC；
- 游资证据：明确区分已接代理和未接直接证据。

“个股生态”比市场概括更接近用户问题，但仍然不是盘口级游资事实。

### 12.4 Strategy Router

`strategy_router.v2` 使用版本化 Regime Policy Matrix，只能路由真实注册的
六个策略：`ema_macd_vol`、`ma_cross_10_30`、`momentum_20`、
`mean_reversion`、`breakout`、`multi_factor`。`leader_relay`、
`quality_recovery` 等概念名只保留为 `research_only` 标签。

`strategy_route_decision.v1` 记录生态快照、preferred/eligible/suppressed/
blocked 及原因、候选策略、经验证参数集、仓位/追高风险覆盖、冲突与缺失。
`NO_TRADE` 是正式系统状态。关键证据不足、高波动下跌、宏观逆风或没有可用
策略时必须选择它；策略没有经过验证的参数集时，即使被选作 shadow 候选，
也禁止新开仓并将仓位上限设为 0。

Router 现在同时返回 `admission_regime_selection`。该字段根据因果市场
状态把六个现有规则策略分成 preferred、eligible、suppressed、blocked
或 unavailable。它只解决“当前应优先验证哪类策略”，不会自动改变
`backtest` 使用的策略。市场状态概率不集中时必须返回 unavailable，
不能为了给前端一个答案而回退到默认策略。

Router 不能：

- 修改 Scanner 参数或分数；
- 选择回测冠军；
- 晋升参数；
- 生成订单。

所有 route decision 只写独立 shadow ledger。`decision_trace.v2` 可携带生态、
策略、参数、风险覆盖和模拟结果引用，但不能写 `paper_state`、Human Ledger
或真实持仓。

只有固定策略与动态 Router 的 regime 分层 Walk-forward 和 sealed OOS
对照证明 Router 有增量价值后，才可以讨论扩大其权限。

---

## 13. 研究假设生命周期与封存决策

研究流水线把“我觉得这个规律可能有效”变成一条可审计生命周期：

```text
register → run → review → promote → incubate
→ incubation_review → decay_review → retire
```

### 13.1 当前阶段含义

下列 11 个工具已经存在于 v0.54.0 manifest 并由 wrapper 放行。当前是否
可调用仍以 `openclaw.skill.json#tools` 与 wrapper 校验结果为准。

| 阶段/工具 | 原理与作用 |
|---|---|
| `research_pipeline_register` | 注册可证伪假设，记录 family、factor style、持有周期和研究宇宙；只写 hypothesis registry |
| `research_pipeline_list` | 只读查看假设及状态 |
| `research_pipeline_run` | 冻结 PIT snapshot，按运行签名并行执行可恢复证据阶段，保存 Evidence Bundle、committee summary 与 experiment artifact |
| `research_pipeline_experiments` | 浏览一个假设的历史实验，防止只挑最好结果 |
| `research_pipeline_snapshot` | 读取实验使用的数据快照，支持复现 |
| `research_pipeline_review` | 默认汇总假设；`action=seal/settle/evaluate/memory` 分别执行显式封存、到期结算、决策质量评估和 PIT-safe 经验读取 |
| `research_pipeline_promote` | 将通过研究门控的 experiment 绑定为候选；写生命周期事件，不晋升交易权限 |
| `research_pipeline_incubate` | 进入 shadow paper 孵化，并给模拟交易写 hypothesis/incubation 标签 |
| `research_pipeline_incubation_review` | 用孵化期执行结果复核假设；只有显式 `apply_retire=true` 才写退役状态 |
| `research_pipeline_decay_review` | 检查 Alpha/执行表现是否衰减；失败可建议退役，不自动交易 |
| `research_pipeline_retire` | 终止假设生命周期；不能用退役状态继续包装新结论 |

### 13.2 为什么需要生命周期

量化研究最常见的问题不是模型不会跑，而是研究者反复换窗口、换参数、只保留成功结果。假设注册、实验快照和生命周期事件把选择过程保留下来，降低事后解释和幸存者偏差。

`promote` 的含义是“值得进入下一研究阶段”，不是参数 registry 的 `validated`，更不是允许下单。`incubate` 只连接 Agent shadow paper；Human Ledger 与真实持仓仍保持独立。

### 13.3 Evidence Bundle 与 Agent 综合

每个完成的 Run 产生不可变 `research_evidence_bundle.v1`。证据项只引用
content-addressed artifact，包含 `evidence_id/schema/artifact_hash/as_of/known_at/source/status/quality`。
状态只能是 `succeeded/degraded/failed/withheld/unavailable`；测得为 0 的值仍是
成功证据，不能与缺失混淆。

`research_committee_summary.v1` 是单 Agent 结构化综合，分别表达支持、反证、
未知项、三个置信维度和最多一个下一动作。所有 `evidence_refs` 必须存在于
Bundle；Agent 不得重算指标或引用 Bundle 外数据。

### 13.4 封存、结算与决策评估

只有明确 `action=seal, confirm=true` 才生成 `research_decision.v1`。未封存的
探索运行不进入经验记忆。到达研究 horizon 后，`action=settle` 生成不可变
`research_decision_settlement.v1`，记录标的收益、benchmark 超额收益与
`known_at`；反思文本不能覆盖确定性指标。

`action=evaluate` 返回 `decision_evaluation.v1`，评估方向命中率、平均原始/
超额收益与覆盖率。它不是策略回测，不模拟成交，不回写策略、参数、账本或
promotion gate。历史上下文只能读取 `known_at <= as_of` 的 settlement。

### 13.5 当前能力状态

截至 2026-09-17，源码、Mac mini Runtime 与 Cursor 工作区的 manifest
均声明 48 个工具，其中 11 个 `research_pipeline_*` 入口已由 wrapper 放行
（实测 `research_pipeline_list` 返回 `ok: true`）。磁盘中残留的历史模块或
artifact 本身不等于入口可调用；能力判断仍以 manifest `tools[]` 与 wrapper
校验为准。Gabriella 不得猜测调用，也不得把文件存在表述成运行成功。

capability snapshot 位于 `config/capability_snapshot.json`。发布检查会验证
v0.54.0、48 个工具以及 manifest、skill contract、wrapper hash，防止运行副本
继续使用旧能力声明。

---

## 14. 情绪与新闻

新闻情绪由标题规则、时效衰减、来源权重和可选 LLM 评分组成。半衰期机制用于降低旧新闻的影响。

需要区分：

- display-only sentiment：给人阅读；
- included-in-factor sentiment：具有历史时间边界、真正进入因子；
- current overlay：只描述当前，不得进入历史训练。

新闻抓取失败、来源不足或时间戳不可信时，情绪结论必须降级。

---

## 15. 配对交易与相关性

配对模块用相关性、价差 z-score、对冲比和半衰期寻找均值回归关系。

正确流程：

1. `pair_universe` 筛选候选；
2. `pair_signal` 检查当前价差、稳定性与 regime break；
3. `pair_backtest` 在近期窗口验证；
4. 只作为研究上下文，不自动开仓。

高相关不等于协整；结构性变化会导致价差不再回归，因此稳定性和断裂风险必须单独看。

---

## 16. Human Ledger、持仓镜像与本地模拟

### 16.1 双账本原则

- Ciceye 在线 portfolio ledger：真实在线持仓权威源；
- Gabriella `human_ledger.json`：可携带、可同步的人工成交镜像；
- `paper_state.json`：供本地持仓建议使用的同步状态；
- `ai_paper_state.json`：Agent 本地模拟盘；
- `trades.jsonl`：模拟交易审计记录。

Scanner 快照不会自动修改真实持仓。

### 16.2 真实成交工作流

```text
用户报告真实成交
→ record_human_trade
→ human_ledger 保存事实
→ reconcile_positions 先预览
→ 人工确认 apply
→ position_advice 读取同步后的持仓
```

`record_human_trade` 不自动写 `paper_state`，这是为了防止口语识别错误直接污染持仓事实。

### 16.3 Position Advice

决策组件包括 trend、sentiment、risk、alpha 和 regime，按权重形成 `final_decision_score`；硬规则可以覆盖综合分，例如：

- SELL 信号优先；
- 数据质量低于门槛时抑制乐观动作；
- high-vol-down 状态禁止“回踩加仓”表达；
- 涨跌停警告必须显式。

这些是研究建议，不会提交订单。

---

## 17. 原生可视化与 Gabriella 会话连续性

Gabriella Quant Research OS 的职责是呈现证据，而不是复制一个独立 Agent。
正式入口是独立的 macOS SwiftUI/AppKit 应用；旧网页只保留为历史回滚材料，
后续证据交互不再改造网页。原生应用不使用 WKWebView、ChatGPT Site 或
`localhost:3000`，只由 AppKit 托管随应用打包、仅监听 loopback 的 Helper。

唯一会话仍是 `agent:memory_agent:main`。连续性不仅意味着读取相同聊天记录，
还包括双向研究闭环：

- OpenClaw UI 中执行的 Gabriella 工具结果可路由回原生应用对应模块；
- 原生应用中的确定性工作流由只读执行器控制顺序、取消和实时进度；
- 工作流完成后，通过 `POST /workflow/commit` 把带稳定 `workflow_run_id` 的紧凑证据包送入同一主会话，由 Gabriella 正式总结；
- commit 明确 `no_tool_rerun=true`，避免主会话重复执行已经完成的工具；
- 私有持仓结果不写普通 Run 历史，只允许在本机内存中进入既有主会话；
- workflow commit 的回复正文不写 receipt，持久化只保留去重元数据；
- 非私有 commit 禁止引用 evidence pack 之外的 Human Ledger、成本价和个人事实；
- 不创建 Research OS 专用 agent、平行 session 或第二份记忆。

主要页面/区域包括：

- 总览与运行状态；
- 研究宇宙与双池；
- 个股研究工作台；
- 策略与 OOS；
- 真实持仓与 Human Ledger；
- 假设流水线；
- Market Ecology / Strategy Router；
- ML Shadow 与因果回测；
- Gabriella 交互窗口。

原生应用规则：

1. RUN 过程通过 WebSocket/SSE 或可回退轮询实时显示；
2. 状态栏只显示实际执行阶段，不能用预设动画冒充运行；
3. `null` 和 unavailable 显示“无证据/待积累”；
4. 追高风险可醒目提示，但不能越过 Research Only 边界；
5. 双池必须可滚动查看全部成员，并展示进出原因；
6. ML 和回测图表必须携带质量门、数据区间和失败证据；
7. Swift 客户端必须使用宽容 Codable/JSONValue，Gabriella 增加字段不能导致整个界面解码失败；
8. AppKit 只能终止自己启动的 Helper，不能接管或杀死用户已有的 OpenClaw Gateway；
9. 原生界面只能通过 `ResearchService`、`SessionService` 和 `BridgeLifecycle`，不得直接读取 token 或修改 session 文件；
10. 因子与 PIT 数值只能来自 Gabriella 工具结果，Swift 层不得重新计算 IC、收益、成员资格或准入结论。

原生应用断联时优先检查：OpenClaw Gateway 是否在线、bundled Helper 健康、
4317 是否被旧 Helper 占用、Skill 路径是否有效、主会话 ID 是否仍为
`agent:memory_agent:main`。

---

## 18. 标准研究工作流

### 18.1 单股完整研究

```text
data_health(use_case=alpha_research)
→ quote
→ mtf_signal
→ alpha_research
→ 若需要且质量允许：ml_alpha
→ 若要验证策略：backtest
→ 汇总事实 / 模型证据 / 反证 / 缺口 / 下一步
```

### 18.2 市场候选研究

```text
scan_top(compact)
→ 检查 interpretation_guard 与数据覆盖
→ 阅读双池、candidate_stage、chase_risk
→ 对 research_queue 逐只 alpha_research(summary)
→ 仅对高价值标的追加 mtf / ML / backtest
```

### 18.3 长期成长研究

```text
核心研究宇宙或明确 symbols
→ long_growth_portfolio
→ 检查 fundamentals source 与 evidence gaps
→ 对 core/satellite 做 alpha_research
→ 形成分仓假设、kill/reduce conditions
→ 定期复核，而不是每日按涨跌重分桶
```

### 18.4 持仓复核

```text
读取真实权威账本
→ 对账至 Gabriella 镜像
→ data_health + quote + mtf + alpha
→ position_advice
→ 人工决定是否执行现实动作
→ 成交后再 record_human_trade
```

---

## 19. 如何阅读一份合格的 Gabriella 报告

一份完整报告至少包含：

1. **数据事实**：标的、区间、来源、复权、实时/历史、是否 mock；
2. **模型证据**：指标、分数、方向、样本外结果；
3. **反证与风险**：哪些证据不支持当前假设；
4. **证据缺口**：缺什么，以及缺失造成什么影响；
5. **下一步动作**：继续研究什么，而不是默认继续跑完所有重模块；
6. **安全边界**：研究分类不等于订单。

当 Alpha 只返回 provenance 而没有 IC/IR 数值时，不能声称 Alpha 验证完成。Gabriella 应把它标记为不完整证据，并在用户选择或产品工作流要求下继续读取详细 artifact 或运行补充模块。

---

## 20. 性能与高 CPU 治理

高 CPU 通常来自：过大的深扫池、重复拉数、过高并发、并行 ML、全量 rolling/robustness、重复前端轮询或多实例 executor。

优化顺序：

1. 先观测进程、阶段耗时、队列长度和缓存命中；
2. 日常使用 compact + fast depth；
3. 控制 `fetch_concurrency` 与 `compute_concurrency`；
4. 让 fetch/compute pipeline 有背压，避免无限排队；
5. 对 K 线、指标、新闻和 regime 特征做 TTL/内容哈希缓存；
6. ML 训练使用有限 worker，并将单股任务排队；
7. 重型研究按需展开，不在 Scanner 热路径运行；
8. WebSocket 复用连接，断线指数退避，避免高频轮询；
9. 确认只有一个目标 executor 监听端口；
10. 优化后以结果一致性测试证明没有改变研究语义。

组合与回测外部框架采用 shadow 差分契约：`portfolio_shadow_validation.v1`
同时给出 equal-weight、inverse-vol 和 risk-parity-lite；没有提供离线 skfolio
artifact 时明确为 unavailable。`backtest_performance_differential.v1` 对比耗时、
内存及关键回测指标；没有 ManifoldBT artifact 时同样不可用。两者都不改变
Gabriella 的组合权重或 A 股执行语义。

不能通过删除质量门、缩短 purge、跳过 OOS 或隐藏失败来换性能。

---

## 21. 测试、发布与同步

### 21.1 基本验证

```bash
npm test
npm run check
npm run release-check
```

先运行改动模块的定向测试，再运行完整 JavaScript suite。Python ML 改动还要使用仓库 `.venv` 运行对应 unittest/pytest。Sealed OOS 只有在明确研究协议下才能重跑，普通代码修复不能偷偷刷新冻结结果。

### 21.2 发布顺序

1. 完成代码、测试和本说明书更新；
2. 提交并推送私有源码仓库；
3. 运行 `scripts/release-check.sh`；
4. dry-run `scripts/sync-all-copies.sh`；
5. 审阅 overlay 后再 `--apply`；
6. 仅在 manifest/tool allowlist 变化时重启 executor；
7. 检查 `/health` 与一个只读 smoke request；
8. 更新 HANDOFF 和变更日志。

---

## 22. 强制文档同步制度

从 2026-08-13 起，每次框架更新都必须判断并更新本说明书。以下情况属于“框架更新”：

- 工具新增、删除、重命名或参数/输出变化；
- 数据源、字段语义、降级策略、复权或缓存变化；
- Scanner、双池、Alpha、ML、回测、长期组合或生态计算变化；
- 安全门、账本、T+1、参数晋升规则变化；
- Web 展示的数据契约、会话绑定或实时推送变化；
- Runtime/Cursor/前端同步路径变化。

维护者必须同步处理：

| 变更类型 | 必改文档 |
|---|---|
| 任意框架行为变化 | `docs/FRAMEWORK_MANUAL.md` |
| 工具契约变化 | `openclaw.skill.json`、`SKILL.md`、本说明书 |
| 配置变化 | `CONFIG.md`、`config.example.json`、本说明书 |
| 前端数据契约变化 | 对应 `docs/*_CONTRACT.md`、本说明书 |
| 发布与副本变化 | `AGENTS.md`、`HANDOFF.md`、本说明书 |
| 用户可见版本变化 | `FRAMEWORK_CHANGELOG.md`、`README.md` |

提交前检查：

- [ ] 说明书中的版本、工具数量和字段名与代码一致；
- [ ] 新原理、新假设和失效条件已解释；
- [ ] 未把 null/unavailable 写成 0；
- [ ] 未把研究输出写成交易建议；
- [ ] 测试结果和未运行项如实记录；
- [ ] Runtime、Cursor 和网页副本的同步状态已写入 HANDOFF。

如果一次修改确实不影响说明书，也必须在提交或 HANDOFF 中写明“文档审阅：无需修改”及原因，不能默认跳过。

---

## 23. 已知缺口与后续演进

当前应继续推进但尚未完成的能力：

1. 可回放的历史横截面 Scanner；
2. 每日不可变 market ecology 快照；
3. 龙虎榜席位与净买入、涨停/炸板/连板事实；
4. tick / order-book 级个股微观结构；
5. PIT 行业和基本面覆盖的进一步完善；
6. 生态状态的历史转移概率和样本外验证；
7. 横截面 ML 的长期 shadow 评估；
8. 在足够样本和基准证据后再研究 MLP，而不是先增加复杂度；
9. Web 登录态下完整 E2E、WebSocket 断线恢复和可取消研究任务；
10. 统一可审计 artifact registry。

在这些证据接入前，界面和 Gabriella 必须继续把它们标为“待积累”，不得用近似代理冒充直接事实。

---

## 24. 文件索引

| 文件 | 作用 |
|---|---|
| `openclaw.skill.json` | 当前 48 个可调用工具的机器契约与 Agent routing hints；它和 wrapper 校验共同构成能力事实源 |
| `openclaw_wrapper.js` | OpenClaw 唯一工具入口 |
| `index.js` | CLI 编排入口 |
| `config.json` / `CONFIG.md` | 本机配置与字段说明 |
| `data_provider.js` / `tushare_provider.js` | 历史数据路由与 Tushare 接入 |
| `market_scanner.js` / `scanner_*` | 扫描漏斗、分层与评分 |
| `research/dual_pool_orchestrator.js` | 双池研究宇宙 |
| `research/alpha_research_runner.js` | Alpha 研究编排 |
| `research/ml_alpha_engine.js` | ML 时序验证与质量门 |
| `backtest.js` / `backtest_decision_trace.js` | 回测与决策证据链 |
| `parameter_optimizer.js` / `parameter_registry.js` | 参数搜索、冻结与状态治理 |
| `long_growth_portfolio.js` | 长期成长组合研究 |
| `research/market_ecology.js` | 市场生态与 Strategy Router |
| `research_pipeline/` | 当前可调用的研究生命周期、Evidence Bundle、checkpoint、封存决策、后验结算与决策质量评估 |
| `human_ledger.js` / `position_reconcile.js` | 人工成交账本与对账 |
| `position_advisor.js` | 持仓研究建议 |
| `worldlens_adapter.js` | WorldLens official 外部板块先验、映射、shadow 准入与 15% 融合 |
| `docs/WORLDLENS_INTEGRATION.md` | WorldLens JSON、公式、降级与发布契约 |
| `docs/MARKET_ECOLOGY_CONTRACT.md` | 市场生态前端契约 |
| `HANDOFF.md` | 跨机器、跨会话的最新状态 |

---

## 25. 术语速查

| 术语 | 含义 |
|---|---|
| Alpha | 对未来收益横截面差异的可验证预测关系 |
| IC / Rank IC | 因子与未来收益的相关 / 秩相关 |
| OOS | 样本外数据 |
| Sealed OOS | 在选择完成前不可查看的冻结外层样本 |
| Purge | 删除标签窗口跨越验证边界的训练样本 |
| Embargo | purge 之外的额外时间缓冲 |
| Walk-forward | 随时间滚动训练和验证 |
| PIT | Point-in-time，当时可知的数据与成分 |
| Shadow | 只观察和验证，不进入决策或执行 |
| Tape heat | 量价活跃/拥挤代理，不是上涨空间 |
| Kill condition | 长期投资假设被证伪的退出条件 |
| Human Ledger | 人工真实成交的结构化镜像账本 |
| Strategy Router | 研究优先级路由，不是交易策略开关 |

---

## 26. WorldLens 外部冲击与宏观流动性模块（v53）

`worldlens_context` 是唯一只读入口。适配器不读取 WorldLens SQLite/snapshot，不接收新闻全文，也不把 GabriellaContext 回传 WorldLens。仅同日 official、checksum/schema/model/coverage/mock 校验通过的报告可用。v53 接受 v1/v2；只有 v2 提供 `macro_liquidity`，FRED 缺失保持 partial/unavailable。

前 10 个 Outcome 日保持 shadow，输出反事实 `worldlens_counterfactual_decision_rank_score`，不改变现有结果。质量门全部通过后，15% 权重只进入 `decision_rank_score` 和持仓研究分；`final_score`、candidate、Alpha gate、SELL、数据质量、追高、涨跌停、流动性与执行规则完全不变。详情见 `docs/WORLDLENS_INTEGRATION.md`。
