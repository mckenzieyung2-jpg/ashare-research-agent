#!/usr/bin/env node
/**
 * RESEARCH ONLY — price-volume resonance study.
 *
 * Fetches Tencent public forward-adjusted daily bars, then compares the research
 * strategy `volume_price_resonance` (paper + adapted variants) with the six
 * baseline strategies and buy & hold under one long/flat simulator built from
 * the framework's cost, slippage, and limit-band modules. A second panel runs the
 * framework engine itself with the default small-account config.
 *
 * Usage: node scripts/research-volume-price-resonance.js [--out /tmp/vpr_study]
 * Output is written outside the repository by default. Not promotion evidence.
 */
const fs = require("fs");
const path = require("path");
const { fetchTencentQfqDaily } = require("./lib/tencent-qfq-daily");

const ROOT = path.resolve(__dirname, "..");
const { getStrategySignal, getStrategyNames } = require(path.join(ROOT, "strategies"));
const { buildIndicatorCache } = require(path.join(ROOT, "indicator_cache"));
const { feeProfile, calcCosts, applyExecutionPrice } = require(path.join(ROOT, "execution_costs"));
const { checkLiquidityForOrder } = require(path.join(ROOT, "a_share_limits"));
const { runBacktest } = require(path.join(ROOT, "backtest"));

const OUT = (() => {
  const i = process.argv.indexOf("--out");
  return i > 0 ? process.argv[i + 1] : "/tmp/vpr_study";
})();
const FETCH_START = "2019-06-01";
const FETCH_END = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const PERIODS = [
  { id: "2021-2023", start: "2021-01-01", end: "2023-12-31" },
  { id: "2024-now", start: "2024-01-01", end: FETCH_END },
  { id: "full", start: "2021-01-01", end: FETCH_END }
];
const STOCKS = [
  "600519.SH", "000858.SZ", "600036.SH", "601318.SH", "000333.SZ",
  "000651.SZ", "600276.SH", "300750.SZ", "002594.SZ", "601899.SH",
  "600900.SH", "601012.SH", "000001.SZ", "600030.SH", "002415.SZ",
  "600309.SH", "601888.SH", "000568.SZ", "600585.SH", "601088.SH"
];
const ETFS = ["510300.SH", "510500.SH", "159915.SZ"];
const VARIANTS = [
  { id: "vpr_paper", strategy: "volume_price_resonance", params: { variant: "paper" } },
  { id: "vpr_adapted", strategy: "volume_price_resonance", params: { variant: "adapted" } },
  ...getStrategyNames().map((s) => ({ id: s, strategy: s, params: {} }))
];
const INITIAL = 1_000_000;
const INVEST_FRACTION = 0.95;
const LOT = 100;

function fetchBars(symbol) {
  return fetchTencentQfqDaily(symbol, { start: FETCH_START, end: FETCH_END, cacheDir: path.join(OUT, "bars") });
}

function feeFor(symbol) {
  const etf = ETFS.includes(symbol);
  return feeProfile(etf ? { stampDutySellRate: 0 } : {});
}

function simulateLongFlat(symbol, bars, cache, startIdx, endIdx, variant) {
  const fp = feeFor(symbol);
  let cash = INITIAL;
  let shares = 0;
  let entryPx = null;
  let entryCostBasis = 0;
  let pending = null;
  const state = {};
  const equity = [];
  const trips = [];
  let blocked = 0;
  let costs = 0;
  let daysIn = 0;
  for (let i = startIdx; i <= endIdx; i += 1) {
    const bar = bars[i];
    if (pending) {
      const liq = checkLiquidityForOrder(pending, bar, bars[i - 1].close, symbol);
      if (!liq.allowed) {
        blocked += 1;
      } else if (pending === "BUY" && shares === 0) {
        const px = applyExecutionPrice("BUY", bar.open, fp, bar).price;
        const qty = Math.floor((cash * INVEST_FRACTION) / (px * (1 + fp.brokerageRate)) / LOT) * LOT;
        if (qty > 0) {
          const c = calcCosts("BUY", qty * px, fp).total;
          cash -= qty * px + c;
          costs += c;
          shares = qty;
          entryPx = px;
          entryCostBasis = qty * px + c;
          state.breakout_entry = px;
        }
      } else if (pending === "SELL" && shares > 0) {
        const px = applyExecutionPrice("SELL", bar.open, fp, bar).price;
        const c = calcCosts("SELL", shares * px, fp).total;
        const proceeds = shares * px - c;
        cash += proceeds;
        costs += c;
        trips.push(proceeds / entryCostBasis - 1);
        shares = 0;
        entryPx = null;
        state.breakout_entry = null;
      }
      pending = null;
    }
    if (shares > 0) daysIn += 1;
    equity.push(cash + shares * bar.close);
    if (i < endIdx) {
      state.position_shares = shares;
      state.avg_entry_price = entryPx;
      const sig = getStrategySignal(variant.strategy, bars, "tencent_http_qfq", state, {
        indicatorCache: cache,
        endIndex: i,
        strategyParameters: variant.params
      });
      if (sig.action === "BUY" && shares === 0) pending = "BUY";
      else if (sig.action === "SELL" && shares > 0) pending = "SELL";
    }
  }
  return summarize(equity, trips, { blocked, costs, exposure: daysIn / equity.length });
}

function buyAndHold(symbol, bars, startIdx, endIdx) {
  const fp = feeFor(symbol);
  const bar = bars[startIdx];
  const px = applyExecutionPrice("BUY", bar.open, fp, bar).price;
  const qty = Math.floor((INITIAL * INVEST_FRACTION) / (px * (1 + fp.brokerageRate)) / LOT) * LOT;
  const c = calcCosts("BUY", qty * px, fp).total;
  const cash = INITIAL - qty * px - c;
  const equity = [];
  for (let i = startIdx; i <= endIdx; i += 1) equity.push(cash + qty * bars[i].close);
  return summarize(equity, [], { blocked: 0, costs: c, exposure: 1 });
}

function maxDrawdown(eq) {
  let peak = -Infinity;
  let mdd = 0;
  for (const v of eq) {
    peak = Math.max(peak, v);
    mdd = Math.min(mdd, v / peak - 1);
  }
  return mdd;
}

function sharpe(eq) {
  const r = [];
  for (let i = 1; i < eq.length; i += 1) r.push(eq[i] / eq[i - 1] - 1);
  if (r.length < 2) return 0;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
  return sd > 0 ? (m / sd) * Math.sqrt(252) : 0;
}

function summarize(equity, trips, extra) {
  const total = equity[equity.length - 1] / INITIAL - 1;
  const years = equity.length / 252;
  return {
    total_return: total,
    cagr: (1 + total) ** (1 / years) - 1,
    max_drawdown: maxDrawdown(equity),
    sharpe: sharpe(equity),
    exposure: extra.exposure,
    round_trips: trips.length,
    win_rate: trips.length ? trips.filter((t) => t > 0).length / trips.length : null,
    avg_trip: trips.length ? trips.reduce((a, b) => a + b, 0) / trips.length : null,
    cost_drag: extra.costs / INITIAL,
    blocked_fills: extra.blocked,
    equity_norm: equity.map((v) => v / INITIAL)
  };
}

function median(xs) {
  const s = xs.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mean(xs) {
  const s = xs.filter((x) => x != null && Number.isFinite(x));
  return s.length ? s.reduce((a, b) => a + b, 0) / s.length : null;
}

function aggregate(runs, bhRuns) {
  const len = Math.min(...runs.map((r) => r.equity_norm.length));
  const port = Array.from({ length: len }, (_, i) => mean(runs.map((r) => r.equity_norm[i])) * INITIAL);
  const portSummary = summarize(port, [], { blocked: 0, costs: 0, exposure: mean(runs.map((r) => r.exposure)) });
  const trips = runs.reduce((a, r) => a + r.round_trips, 0);
  return {
    symbols: runs.length,
    portfolio_total_return: portSummary.total_return,
    portfolio_cagr: portSummary.cagr,
    portfolio_sharpe: portSummary.sharpe,
    portfolio_max_drawdown: portSummary.max_drawdown,
    median_total_return: median(runs.map((r) => r.total_return)),
    median_sharpe: median(runs.map((r) => r.sharpe)),
    median_max_drawdown: median(runs.map((r) => r.max_drawdown)),
    avg_exposure: mean(runs.map((r) => r.exposure)),
    round_trips: trips,
    win_rate: trips
      ? runs.reduce((a, r) => a + (r.win_rate || 0) * r.round_trips, 0) / trips
      : null,
    avg_trip: trips ? runs.reduce((a, r) => a + (r.avg_trip || 0) * r.round_trips, 0) / trips : null,
    avg_cost_drag: mean(runs.map((r) => r.cost_drag)),
    beat_buy_hold_sharpe: bhRuns ? runs.filter((r, i) => r.sharpe > bhRuns[i].sharpe).length : null,
    beat_buy_hold_mdd: bhRuns ? runs.filter((r, i) => r.max_drawdown > bhRuns[i].max_drawdown).length : null
  };
}

function idxRange(bars, start, end) {
  const s = bars.findIndex((b) => b.date >= start);
  let e = -1;
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    if (bars[i].date <= end) {
      e = i;
      break;
    }
  }
  return [s, e];
}

const pct = (v) => (v == null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const num = (v) => (v == null ? "n/a" : v.toFixed(2));

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const data = {};
  for (const s of [...STOCKS, ...ETFS]) {
    data[s] = await fetchBars(s);
    process.stderr.write(`${s}: ${data[s].length} bars ${data[s][0]?.date}..${data[s].at(-1)?.date}\n`);
  }

  const report = { generated_at: new Date().toISOString(), fetch_end: FETCH_END, panels: {} };
  const lines = [];
  for (const [panelId, universe] of [["stocks", STOCKS], ["etfs", ETFS]]) {
    for (const period of PERIODS) {
      const perStrategy = {};
      const bh = [];
      const runsBy = Object.fromEntries(VARIANTS.map((v) => [v.id, []]));
      for (const sym of universe) {
        const bars = data[sym];
        const [s, e] = idxRange(bars, period.start, period.end);
        if (s < 120 || e <= s) throw new Error(`${sym} lacks warmup/coverage for ${period.id}`);
        const cache = buildIndicatorCache(bars);
        bh.push(buyAndHold(sym, bars, s, e));
        for (const v of VARIANTS) runsBy[v.id].push(simulateLongFlat(sym, bars, cache, s, e, v));
      }
      perStrategy.buy_hold = aggregate(bh, null);
      for (const v of VARIANTS) perStrategy[v.id] = aggregate(runsBy[v.id], bh);
      report.panels[`${panelId}:${period.id}`] = perStrategy;

      lines.push(`\n## ${panelId} ${period.id} (${universe.length} symbols, equal-weight sleeves)`);
      lines.push(
        "| strategy | port CAGR | port Sharpe | port MDD | median ret | exposure | trips | win | avg trip | cost | >BH Sharpe | >BH MDD |"
      );
      lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
      for (const [id, a] of Object.entries(perStrategy)) {
        lines.push(
          `| ${id} | ${pct(a.portfolio_cagr)} | ${num(a.portfolio_sharpe)} | ${pct(a.portfolio_max_drawdown)} | ${pct(
            a.median_total_return
          )} | ${pct(a.avg_exposure)} | ${a.round_trips} | ${pct(a.win_rate)} | ${pct(a.avg_trip)} | ${pct(
            a.avg_cost_drag
          )} | ${a.beat_buy_hold_sharpe ?? "-"} | ${a.beat_buy_hold_mdd ?? "-"} |`
        );
      }
    }
  }

  const engineRows = [];
  for (const sym of STOCKS) {
    const bars = data[sym];
    const r = runBacktest(sym, "2021-01-01", FETCH_END, "volume_price_resonance", {
      preloaded: { bars, source: "tencent_http_qfq", bars_source: "research_preloaded", price_semantics: "qfq" },
      strategyParameters: { variant: "adapted" },
      saveEquityCurve: false,
      saveDecisionTrace: false
    });
    engineRows.push({
      symbol: sym,
      total_return_pct: r.total_return_pct,
      max_drawdown_pct: r.max_drawdown_pct,
      trade_count: r.trade_count,
      closed_round_trips: r.closed_round_trips,
      win_rate_pct: r.win_rate_pct,
      total_fees_cny: r.total_fees_cny
    });
  }
  report.framework_engine_default_account = engineRows;
  lines.push("\n## framework engine, default small account, vpr_adapted, 2021-now");
  lines.push("| symbol | return | MDD | trades | trips | win |");
  lines.push("|---|---|---|---|---|---|");
  for (const r of engineRows) {
    lines.push(
      `| ${r.symbol} | ${r.total_return_pct}% | ${r.max_drawdown_pct}% | ${r.trade_count} | ${r.closed_round_trips} | ${r.win_rate_pct ?? "n/a"} |`
    );
  }

  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, (k, v) => (k === "equity_norm" ? undefined : v), 2));
  fs.writeFileSync(path.join(OUT, "report.md"), `# Volume-price resonance study (RESEARCH ONLY)\n${lines.join("\n")}\n`);
  process.stdout.write(`${lines.join("\n")}\n\nWritten to ${OUT}\n`);
}

main().catch((e) => {
  process.stderr.write(`${e.stack || e}\n`);
  process.exit(1);
});
