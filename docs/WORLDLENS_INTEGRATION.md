# WorldLens 外部冲击模块

WorldLens 是 Gabriella 的只读板块先验，不是个股买卖指令。它只影响候选排序与 `position_advice`，不进入 candidate 硬过滤、Alpha gate、追高/流动性规则、回测标签、参数优化、策略规则或执行。

## 读取契约

唯一入口为：

```text
worldlens_context {"date":"YYYY-MM-DD","symbol":"603986.SH","output_mode":"compact"}
```

适配器优先接受 Asia/Shanghai 同日、09:10 冻结的
`worldlens.decision-context.v2` official 报告，并校验 snapshot、model、schema、
checksum、coverage 与 mock 污染。v2 新增 `macro_liquidity`：海外利率、美元、
波动率、跨资产与全球冲击证据都保留原始值、来源和时间戳。FRED 未配置时
该字段为 partial/unavailable，不能伪装成 0，也不阻塞 Gabriella 的其他四层。

适配器仍接受 v1；v1 可继续用于既有外部板块先验，但在
`market_ecology.v2` 中宏观层明确为 `unavailable`。3 秒超时，结果按 300 秒
原子缓存。缺失、过期或损坏保持 `available:false`。

## 映射和权重

映射优先级：WorldLens 成员精确命中 1.0；Gabriella 申万一级精确行业 0.8；版本化行业别名 0.65。多重命中按 `importance × confidence × mapping_quality` 加权，所有 contributors 均保留。

Scanner 保留原 `final_score` 与资格，激活后仅将 `decision_rank_score` 用于最终候选排序：

```text
worldlens_0_100 = 50 + transmissionScore × confidence × mappingQuality / 2
decisionRankScore = baseRankScore × 85% + worldlens_0_100 × 15%
```

Position Advice：

```text
worldlens_signed = transmissionScore × confidence × mappingQuality
finalDecisionScore = baseFinalDecisionScore × 85% + worldlens_signed × 15%
```

SELL、低数据质量、高波动下跌和流动性治理继续硬覆盖融合结果。

## Shadow 准入

前 10 个有 Outcome 的 official 日仅记录反事实。激活要求 official 可用率、映射覆盖率、WorldLens Rank IC/spread/方向命中率，以及融合相对基础的 Rank IC/Top-K 全部通过。任何 integrity incident 阻断激活。当天不可用权重自动为 0，连续 3 日产生告警；每 20 日滚动复核并可自动退回 shadow。

同日 Outcome 永不参与同日决策；状态保存在 `runtime/worldlens/shadow-state.json`，只含审计指标，不含新闻全文或密钥。
