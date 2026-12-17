# config.json 速查（A-share Trading Agent）

> BACKTEST / RESEARCH ONLY — 非实盘配置说明

## Tushare Pro

Gabriella 优先从环境变量 `TUSHARE_TOKEN` 读取密钥；本地开发也支持仓库根目录下的
`.tushare_token` 文件。该文件已被 Git 忽略，不要把 token 写入 `config.json`。

日线接入会把 Tushare 单位转换为框架统一语义：`vol` 从“手”转换为“股”，
`amount` 从“千元”转换为“元”。研究场景会同时拉取 `adj_factor` 并生成前复权行情。
当 `tushare` 位于日线优先级首位时，失败原因会保留在 `fallback_attempts`，随后再走
新浪与 Baostock 的既有回退链。

## 数据 `data_source_*`

| 字段 | 含义 |
|------|------|
| `data_source_profiles.<use_case>.daily` | 按场景路由数据源（`scan`/`alpha_research`/`backtest` 等） |
| `akshare_eastmoney_proxy` | 东财 bulk/行情代理（本机 Clash 等） |
| `data_mode` | `real_preferred` — 优先真实数据，失败才降级 |

## 扫描 `scanner`

| 字段 | 默认(v39) | 含义 |
|------|-----------|------|
| `default_max_symbols` | 30 | 预扫描进入深度扫描的池大小 |
| `pre_sort_by` | `composite` | 预排序：`pct_chg`/`amount`/`composite` |
| `watchlist_symbols` | `["000027.SZ"]` | **强制纳入预扫描池**（防漏票） |
| `max_symbols_per_sector` | 5 | 单行业预扫描上限（硬限后有余量会回填） |
| `min_market_cap` | 2e9 | 最小市值（元） |
| `min_turnover_pct` | 0.35 | 最低换手率 |
| `require_volume_surprise` | false | 是否要求放量突破 |
| `fetch_concurrency` | 12 | 并行拉 K 线（上限 `max_fetch_concurrency`） |
| `compute_concurrency` | 8 | 并行算分 |
| `pipeline_enabled` | true | fetch/compute 流水线重叠 |
| `min_atr_pct` | 0.008 | 最低波动率门槛 |
| `filter_rules.exclude_tech_names` | false | 为 false 时允许名称含科技关键词的主板股 |
| `tech_mode.enabled` | true | 科技股模式总开关 |
| `tech_mode.atr_threshold` | 0.015 | 科技股 ATR/Close 下限（低于全局 min_atr_pct） |
| `tech_mode.min_cap` | 1e9 | 科技股市值下限（元） |
| `tech_mode.sentiment_boost` | 1.5 | 扫描情绪分倍率 |
| `tech_mode.volatility_penalty_factor` | 0.5 | 科技股波动惩罚系数 |

扫描行新增字段：`tech_category`（semiconductor/software/new_energy/biotech/hardware）、`tech_sentiment_extras`（ETF 流向 + 龙虎榜）、`value_meta.ps_ratio` / `peg_ratio`。

## 情绪 `sentiment`

| 字段 | 含义 |
|------|------|
| `max_headline_age_days` | 超过此天数的新闻不计分 |
| `headline_half_life_days` | 时效衰减半衰期 |
| `source_weights` | 来源权重（新浪/东财/财新） |
| `cache_ttl_minutes` | 新闻缓存 TTL |
| `deepseek_on_scan` | 扫描时 LLM：`cache_only`/`always`/`off` |

## ML Alpha `ml_alpha`

| 字段 | 含义 |
|------|------|
| `enabled` | 总开关 |
| `forward_horizon` | 标签 horizon（默认 5 个交易日） |
| `warmup_bars` | 特征 warmup（默认 80） |
| `train_pct` / `val_pct` | 时序切分比例（test = 剩余） |
| `embargo_rows` | 切分边界间隙（防标签泄漏） |
| `walk_forward_enabled` | 是否跑 walk-forward（复用 `walkforward` 配置） |
| `walkforward_inner_val_pct` | walk-forward 每段 train 内层 validation 比例（early stopping） |
| `historical_training_use_fundamentals` | 默认 `false`；禁止当前 PE/PB 回填历史 |
| `historical_training_use_sentiment` | 默认 `false`；历史训练不用最近新闻 |
| `use_optuna` | 是否启用 Optuna 超参搜索（需 `pip install optuna`） |
| `optuna_trials` | Optuna 迭代次数 |
| `portfolio.allocation` | 组合研究权重：`equal` / `risk_parity` / `momentum` |
| `min_samples` | 最少有效样本行 |
| `lightgbm.*` | LightGBM 超参 |
| `save_model` | 是否落盘 `ml_models/*.lgb` |
| `data_source_use_case` | 默认 `alpha_research` 数据路由 |

Python 依赖（skill `.venv`）：

```bash
pip install -r requirements-ml.txt
```

CLI：

```bash
node index.js ml-alpha 600519.SH summary
node index.js ml-alpha-portfolio 600519.SH,000001.SZ,002594.SZ momentum summary
node openclaw_wrapper.js ml_alpha '{"symbol":"600519.SH","output_mode":"compact"}'
node openclaw_wrapper.js ml_alpha_portfolio '{"symbols":["600519.SH","000001.SZ"],"allocation":"equal"}'
```

## Alpha `alpha_research`

| 字段 | 含义 |
|------|------|
| `auto_extend_end_to_latest` | 显式旧 end_date 自动延到今日 |
| `multimodal_alpha.enabled` | scanner 因子融合情绪 |
| `multimodal_alpha.weights` | 技术/微观/事件/文本权重（scanner 与 alpha_research 对齐，text≈0.4） |
| `factor_orientation.mode` | `auto|normal|inverted`；负 IC 自动选 momentum_inverted |
| `factor_orientation.check_oos_stability` | 反转前 purged CV / walk-forward OOS 检查 |
| `ic_weight_adjustment.enabled` | 弱 IC 时压低 technical 权重 |
| `infer_share_volume_from_amount` | Tencent 无 share volume 时从 amount/close 推断（可关） |
| `fundamentals.enabled` | 可选 PE/PB/ROE 快照（bulk → cache → EM 个股） |

## 交易成本 `execution_costs` / 费率

| 字段 | 含义 |
|------|------|
| `brokerage_fee_rate` / `brokerage_min_fee` | 佣金 |
| `stamp_duty_rate_sell` | 卖出印花税 |
| `slippage_rate` | 基础滑点 |
| `execution_costs.dynamic_slippage_enabled` | 低流动性放大滑点 |

## CLI `cli`

| 字段 | 含义 |
|------|------|
| `default_output_mode` | `full` / `compact` / `summary` |

## 示例

```bash
# 深圳能源强制进池 + 混合预排序
# 编辑 config.json scanner.watchlist_symbols

# 从 human_ledger 同步 paper_state
node index.js reconcile-positions apply

# Alpha 一行结论（含情绪）
node index.js alpha-research 600519.SH summary

# ML 5 日收益回归预测（需 lightgbm）
node index.js ml-alpha 600519.SH summary
```
