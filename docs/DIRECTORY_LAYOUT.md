# ashare-trading-agent 目录布局

目标：向模块化布局靠齐，**不改动现有源文件内容**；原路径保留，新路径通过 **symlink 镜像** 访问同一实现。

## 原则

1. **canonical 源码仍在原路径**（根目录 / `research/` 等），OpenClaw wrapper、rsync、现有 `require()` 无需修改。
2. **新目录为视图层**：`scanner/`、`portfolio/`、`execution/` 等下的文件均为 symlink。
3. 后续若要 **物理迁移**，按本表逐模块移动 + 在旧路径留 2 行 re-export shim，并跑全量测试。

## 目标树 ↔ 当前 symlink

```
research/
├── alpha/           → rolling_ic, alpha_decay, factor_acceptance, factor_lineage, …
├── ml/              → lgbm_runner.py, ml_alpha_engine, feature_builder, …
├── regime/          → regime_detection, regime_gate, …
├── validation/      → robustness, research_quality_score, walkforward, overfit_checks
└── reports/         → validation_report

portfolio/
├── long_growth/     → long_growth_portfolio.js
├── allocator/       → portfolio_allocator.js
├── advisor/         → position_advisor.js
├── conviction/      → dual_drive_coordinator.js
├── rebalance/       → position_reconcile.js
└── watchlist/       → agent_summary.js

scanner/             → market_scanner, scanner_modes, layers, pipeline, pool_funnel, …

execution/           → paper_executor, trade_journal, execution_costs, human_ledger

risk/                → risk_governor, position_manager, a_share_limits

data/
├── providers/       → data_provider, real_data (quote), fundamentals, news
├── cache/           → news_cache/
├── trust/           → bar_liquidity, factor_diagnostics
└── health/          → daily_post_market (daily health report)

models/
├── lgbm/            → ml_lgbm_runner.py
└── metrics/         → backtest_metrics.js

agents/
├── alpha_agent/     → alpha_research_runner
├── longgrowth_agent/→ long_growth_portfolio
├── research_agent/  → research_validation_report
└── risk_agent/      → risk_governor

configs/             → config.json, config/stock_filters.json
docs/                → AGENT_MODULES_GUIDE, SKILL, README, …
```

## 尚未拆分的模块（仍在根目录）

| 模块 | 文件 | 说明 |
|------|------|------|
| 入口 | `index.js`, `openclaw_wrapper.js` | CLI / OpenClaw 入口 |
| 回测 | `backtest.js`, `strategies.js`, `signal_engine.js` | 与 execution 解耦后再迁 |
| 数据单体 | `data_provider.js` | 未来可拆为 `data/providers/{sina,eastmoney,baostock}.js` |
| 风险扩展 | `exposure_manager`, `kill_conditions` | 目标占位，当前无独立实现 |

## 新代码引用建议

优先使用新路径命名空间，例如：

```javascript
const { runMarketScan } = require("./scanner/market_scanner");
const { evaluateFactorAcceptance } = require("./research/alpha/factor_acceptance");
const { applyRealtimeOverlayToScanResults } = require("./scanner/realtime_overlay");
```

旧路径继续有效，直至完成物理迁移。

## rsync / 部署

`rsync_to_managed_skill.sh` 仍同步整个 skill 目录；symlink 会一并复制到 managed path（保留相对目标）。
