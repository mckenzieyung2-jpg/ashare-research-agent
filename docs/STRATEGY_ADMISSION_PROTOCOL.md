# Strategy Admission Protocol

Status: `BACKTEST / RESEARCH ONLY`  
Schemas: `strategy_admission_registry.v1`, `strategy_regime_eligibility.v1`,
`strategy_admission_router.v1`

## Purpose

This protocol separates “a rule can be calculated” from “a strategy has earned
research or execution authority”. A strategy cannot skip gates because its
single-symbol backtest looks attractive or because a community script describes
it as profitable.

## Ordered admission gates

```text
source rights
→ deterministic specification
→ repaint/lookahead audit
→ data availability
→ A-share execution compatibility
→ market-regime eligibility
→ regime-matched walk-forward
→ sealed OOS
→ cost/liquidity stress
→ shadow incubation
→ decay review
```

`market-regime eligibility` is deliberately before walk-forward and sealed OOS.
Each strategy declares regimes in which it is preferred, merely eligible,
suppressed, or blocked for new entries. The declaration is a falsifiable
hypothesis; it is not accepted as Alpha until fixed-strategy and dynamically
routed controls are compared out of sample.

## Market-regime evidence

The current canonical labels are:

- `trending_up`;
- `sideways`;
- `high_vol_down`.

When probabilistic regime fields exist, the dominant probability must be at
least `0.55`. Unknown labels or ambiguous probabilities produce `UNAVAILABLE`.
Gabriella must not select a fallback strategy merely to keep the panel full.

Selection states:

- `PREFERRED`: strategy style matches the evidenced regime;
- `ELIGIBLE`: allowed control or secondary candidate;
- `SUPPRESSED`: style mismatch; do not prefer it for new-entry research;
- `BLOCKED`: new entries are blocked for the regime;
- `UNAVAILABLE`: regime evidence is insufficient.

`BLOCKED` applies to new entries only. Exit and risk evaluation remain enabled,
so a defensive regime cannot hide an existing position's sell evidence.

## Current six-strategy baseline

The declarations in `strategy_admission_registry.json` cover the six existing
backtest strategies. All remain `baseline_only`. The validated parameter-registry
entry for `multi_factor` is a governed baseline, not evidence of persistent
profitability.

## Dynamic routing control

Every regime-routed experiment must run alongside a fixed-strategy control on
the same PIT universe, dates, costs and execution assumptions. Promotion
requires the router to add sealed-OOS value without concentrating the result in
one symbol, one regime, or one parameter cliff.

The v1 router is observability-only:

- it does not change the strategy used by `backtest`;
- it does not alter runtime parameters or scanner scores;
- it does not place paper or real orders;
- it requires human review before any later permission change.

## Future candidates

`anchored_vwap_trend` and `anchored_vwap_reclaim` must enter as research
candidates and define their regime declarations before implementation. A-share
ORB remains deferred until minute-session data and T+1-compatible overnight risk
semantics are validated.
