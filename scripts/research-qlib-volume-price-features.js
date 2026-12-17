#!/usr/bin/env node
/**
 * RESEARCH ONLY — cross-sectional study of qlib Alpha158 volume-price features.
 *
 * Pre-registered design:
 *   universe   current CSI 300 constituents (survivorship bias disclosed)
 *   label      open[t+1] -> open[t+1+h], h in {5, 20}; t+1 limit-up opens excluded
 *   split      discovery 2021-01..2023-12 (labels embargoed at 2023-12-31), holdout 2024-01..now
 *   selection  discovery only: h=5, neutralised non-overlapping |t| >= 3, best window per family, top 3
 *   portfolio  holdout weekly top-quintile long-only vs equal-weight universe, framework costs
 *
 * Usage: node scripts/research-qlib-volume-price-features.js --symbols /tmp/hs300_symbols.json [--out /tmp/qlib_vp]
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const { buildVolumePriceFeatures } = require(path.join(ROOT, "research/factor_lab/volume_price_features"));
const { checkLiquidityForOrder } = require(path.join(ROOT, "a_share_limits"));
const { feeProfile } = require(path.join(ROOT, "execution_costs"));
const { fetchMany } = require("./lib/tencent-qfq-daily");

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
}
const OUT = arg("--out", "/tmp/qlib_vp");
const SYMBOLS_FILE = arg("--symbols", "/tmp/hs300_symbols.json");
const FETCH_START = "2020-06-01";
const FETCH_END = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const DISCOVERY = { start: "2021-01-01", end: "2023-12-31" };
const HOLDOUT = { start: "2024-01-01", end: FETCH_END };
const HORIZONS = [5, 20];
const MIN_NAMES = 100;
const CONTROLS = ["RET20", "VOL20"];

function rankArray(xs) {
  const idx = xs.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const r = new Array(xs.length);
  let k = 0;
  while (k < idx.length) {
    let j = k;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[k][0]) j += 1;
    const avg = (k + j) / 2 + 1;
    for (let m = k; m <= j; m += 1) r[idx[m][1]] = avg;
    k = j + 1;
  }
  return r;
}

function pearson(xs, ys) {
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i += 1) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}

/** Residual of y on [1, x1, x2] by ordinary least squares. */
function residualize(y, x1, x2) {
  const n = y.length;
  const cols = [new Array(n).fill(1), x1, x2];
  const xtx = cols.map((a) => cols.map((b) => a.reduce((s, v, i) => s + v * b[i], 0)));
  const xty = cols.map((a) => a.reduce((s, v, i) => s + v * y[i], 0));
  const m = xtx.map((row, i) => [...row, xty[i]]);
  for (let c = 0; c < 3; c += 1) {
    let p = c;
    for (let r = c + 1; r < 3; r += 1) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    [m[c], m[p]] = [m[p], m[c]];
    if (Math.abs(m[c][c]) < 1e-12) return null;
    for (let r = 0; r < 3; r += 1) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      for (let k = c; k < 4; k += 1) m[r][k] -= f * m[c][k];
    }
  }
  const beta = [0, 1, 2].map((i) => m[i][3] / m[i][i]);
  return y.map((v, i) => v - beta[0] - beta[1] * x1[i] - beta[2] * x2[i]);
}

function buildPanel(barsBySymbol) {
  const panel = new Map();
  let featureNames = null;
  for (const [sym, bars] of Object.entries(barsBySymbol)) {
    if (bars.length < 120) continue;
    const feats = buildVolumePriceFeatures(bars);
    featureNames = featureNames || Object.keys(feats);
    const closes = bars.map((b) => b.close);
    for (let i = 60; i < bars.length - 1; i += 1) {
      const nextBar = bars[i + 1];
      const tradable = checkLiquidityForOrder("BUY", nextBar, bars[i].close, sym).allowed && nextBar.volume > 0;
      const daily = [];
      for (let k = i - 19; k <= i; k += 1) daily.push(closes[k] / closes[k - 1] - 1);
      const m = daily.reduce((a, b) => a + b, 0) / daily.length;
      const row = {
        sym,
        tradable,
        RET20: closes[i] / closes[i - 20] - 1,
        VOL20: Math.sqrt(daily.reduce((a, b) => a + (b - m) ** 2, 0) / (daily.length - 1)),
        label_end: {}
      };
      for (const name of featureNames) row[name] = feats[name][i];
      for (const h of HORIZONS) {
        const exit = bars[i + 1 + h];
        row[`fwd${h}`] = exit ? exit.open / nextBar.open - 1 : null;
        row.label_end[h] = exit ? exit.date : null;
      }
      const date = bars[i].date;
      if (!panel.has(date)) panel.set(date, []);
      panel.get(date).push(row);
    }
  }
  return { panel, featureNames };
}

function usableRows(rows, feature, h) {
  return rows.filter(
    (r) =>
      r.tradable &&
      Number.isFinite(r[feature]) &&
      Number.isFinite(r[`fwd${h}`]) &&
      Number.isFinite(r.RET20) &&
      Number.isFinite(r.VOL20)
  );
}

function dailyIc(panel, dates, feature, h, neutral) {
  const out = [];
  for (const date of dates) {
    const rows = usableRows(panel.get(date), feature, h);
    if (rows.length < MIN_NAMES) continue;
    let x = rankArray(rows.map((r) => r[feature]));
    if (neutral) {
      x = residualize(x, rankArray(rows.map((r) => r.RET20)), rankArray(rows.map((r) => r.VOL20)));
      if (!x) continue;
    }
    const ic = pearson(x, rankArray(rows.map((r) => r[`fwd${h}`])));
    if (ic != null) out.push({ date, ic });
  }
  return out;
}

function summarizeIc(series, h) {
  if (!series.length) return null;
  const all = series.map((s) => s.ic);
  const mean = all.reduce((a, b) => a + b, 0) / all.length;
  const sd = Math.sqrt(all.reduce((a, b) => a + (b - mean) ** 2, 0) / (all.length - 1));
  const sparse = series.filter((_, i) => i % h === 0).map((s) => s.ic);
  const ms = sparse.reduce((a, b) => a + b, 0) / sparse.length;
  const sds = Math.sqrt(sparse.reduce((a, b) => a + (b - ms) ** 2, 0) / (sparse.length - 1));
  return {
    days: all.length,
    mean_rank_ic: mean,
    icir: sd > 0 ? mean / sd : null,
    positive_ratio: all.filter((v) => v > 0).length / all.length,
    nonoverlap_n: sparse.length,
    nonoverlap_t: sds > 0 ? (ms / sds) * Math.sqrt(sparse.length) : null
  };
}

function datesIn(panel, period, h) {
  return [...panel.keys()]
    .filter((d) => d >= period.start && d <= period.end)
    .filter((d) => {
      if (period !== DISCOVERY) return true;
      return panel.get(d).every((r) => !r.label_end[h] || r.label_end[h] <= DISCOVERY.end);
    })
    .sort();
}

function portfolioTest(panel, dates, scoreFn, quantile = 0.2) {
  const fp = feeProfile();
  const buyCost = fp.brokerageRate + fp.slippageRate;
  const sellCost = fp.brokerageRate + fp.slippageRate + fp.stampDutySellRate;
  const h = 5;
  let prev = new Set();
  const periods = [];
  for (let k = 0; k < dates.length; k += h) {
    const rows = panel.get(dates[k]).filter((r) => r.tradable && Number.isFinite(r.fwd5));
    const scored = rows.map((r) => ({ r, s: scoreFn(r, rows) })).filter((o) => Number.isFinite(o.s));
    if (scored.length < MIN_NAMES) continue;
    scored.sort((a, b) => b.s - a.s);
    const top = scored.slice(0, Math.max(1, Math.floor(scored.length * quantile)));
    const bottom = scored.slice(-top.length);
    const held = new Set(top.map((o) => o.r.sym));
    const turnover = prev.size ? [...held].filter((s) => !prev.has(s)).length / held.size : 1;
    prev = held;
    const gross = top.reduce((a, o) => a + o.r.fwd5, 0) / top.length;
    const bench = rows.reduce((a, r) => a + r.fwd5, 0) / rows.length;
    const shortLeg = bottom.reduce((a, o) => a + o.r.fwd5, 0) / bottom.length;
    periods.push({ date: dates[k], gross, net: gross - turnover * (buyCost + sellCost), bench, spread: gross - shortLeg, turnover });
  }
  const ann = 252 / h;
  const stat = (xs) => {
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
    return { m, sd };
  };
  const compound = (xs) => xs.reduce((a, b) => a * (1 + b), 1);
  const excess = periods.map((p) => p.net - p.bench);
  let peak = 1;
  let eq = 1;
  let mdd = 0;
  for (const x of excess) {
    eq *= 1 + x;
    peak = Math.max(peak, eq);
    mdd = Math.min(mdd, eq / peak - 1);
  }
  const ex = stat(excess);
  const years = periods.length / ann;
  return {
    rebalances: periods.length,
    cagr_net: compound(periods.map((p) => p.net)) ** (1 / years) - 1,
    cagr_bench: compound(periods.map((p) => p.bench)) ** (1 / years) - 1,
    excess_ann: ex.m * ann,
    info_ratio: ex.sd > 0 ? (ex.m / ex.sd) * Math.sqrt(ann) : null,
    excess_mdd: mdd,
    win_weeks: excess.filter((x) => x > 0).length / excess.length,
    avg_turnover: periods.reduce((a, p) => a + p.turnover, 0) / periods.length,
    long_short_gross_ann: stat(periods.map((p) => p.spread)).m * ann
  };
}

const f3 = (v) => (v == null || !Number.isFinite(v) ? "n/a" : v.toFixed(3));
const f2 = (v) => (v == null || !Number.isFinite(v) ? "n/a" : v.toFixed(2));
const pct = (v) => (v == null || !Number.isFinite(v) ? "n/a" : `${(v * 100).toFixed(1)}%`);

async function main() {
  const symbols = JSON.parse(fs.readFileSync(SYMBOLS_FILE, "utf8"));
  fs.mkdirSync(OUT, { recursive: true });
  const { bars, failures } = await fetchMany(symbols, { start: FETCH_START, end: FETCH_END, cacheDir: path.join(OUT, "bars") }, 6, (d, t) => {
    if (d % 50 === 0 || d === t) process.stderr.write(`fetched ${d}/${t}\n`);
  });
  const { panel, featureNames } = buildPanel(bars);
  const lines = [];
  const report = { generated_at: new Date().toISOString(), symbols_requested: symbols.length, symbols_loaded: Object.keys(bars).length, failures, results: {} };
  lines.push(`universe: ${symbols.length} current CSI 300 names, loaded ${Object.keys(bars).length}, failed ${Object.keys(failures).length}`);

  const all = [...featureNames, ...CONTROLS];
  for (const h of HORIZONS) {
    const dDates = datesIn(panel, DISCOVERY, h);
    const hDates = datesIn(panel, HOLDOUT, h);
    lines.push(`\n## horizon ${h}d — discovery ${dDates[0]}..${dDates.at(-1)} | holdout ${hDates[0]}..${hDates.at(-1)}`);
    lines.push("| feature | disc IC | disc t | disc neutral IC | disc neutral t | hold IC | hold t | hold neutral IC | hold neutral t | hold IC>0 |");
    lines.push("|---|---|---|---|---|---|---|---|---|---|");
    report.results[h] = {};
    for (const f of all) {
      const neutralAllowed = !CONTROLS.includes(f);
      const r = {
        discovery: summarizeIc(dailyIc(panel, dDates, f, h, false), h),
        discovery_neutral: neutralAllowed ? summarizeIc(dailyIc(panel, dDates, f, h, true), h) : null,
        holdout: summarizeIc(dailyIc(panel, hDates, f, h, false), h),
        holdout_neutral: neutralAllowed ? summarizeIc(dailyIc(panel, hDates, f, h, true), h) : null
      };
      report.results[h][f] = r;
      lines.push(
        `| ${f} | ${f3(r.discovery?.mean_rank_ic)} | ${f2(r.discovery?.nonoverlap_t)} | ${f3(r.discovery_neutral?.mean_rank_ic)} | ${f2(
          r.discovery_neutral?.nonoverlap_t
        )} | ${f3(r.holdout?.mean_rank_ic)} | ${f2(r.holdout?.nonoverlap_t)} | ${f3(r.holdout_neutral?.mean_rank_ic)} | ${f2(
          r.holdout_neutral?.nonoverlap_t
        )} | ${pct(r.holdout?.positive_ratio)} |`
      );
    }
  }

  const byFamily = {};
  for (const f of featureNames) {
    const d = report.results[5][f].discovery_neutral;
    if (!d || d.nonoverlap_t == null || Math.abs(d.nonoverlap_t) < 3) continue;
    const fam = f.replace(/\d+$/, "");
    if (!byFamily[fam] || Math.abs(d.nonoverlap_t) > Math.abs(byFamily[fam].t)) byFamily[fam] = { feature: f, t: d.nonoverlap_t, sign: Math.sign(d.mean_rank_ic) };
  }
  const selected = Object.values(byFamily).sort((a, b) => Math.abs(b.t) - Math.abs(a.t)).slice(0, 3);
  report.selected = selected;
  lines.push(`\n## selected on discovery only (h=5, neutral |t|>=3, best window per family): ${selected.map((s) => `${s.sign > 0 ? "+" : "-"}${s.feature}`).join(", ") || "none"}`);

  const explore = String(arg("--explore", ""))
    .split(",")
    .filter(Boolean)
    .map((tok) => ({ feature: tok.replace(/^[+-]/, ""), sign: tok.startsWith("-") ? -1 : 1, exploratory: true }));
  if (explore.length) {
    lines.push(`exploratory (chosen after seeing IC tables, not pre-registered): ${explore.map((s) => `${s.sign > 0 ? "+" : "-"}${s.feature}`).join(", ")}`);
    selected.push(...explore);
    report.exploratory = explore;
  }

  if (selected.length) {
    const hDates = datesIn(panel, HOLDOUT, 5);
    const dDates = datesIn(panel, DISCOVERY, 5);
    const single = (s) => (r) => (Number.isFinite(r[s.feature]) ? s.sign * r[s.feature] : NaN);
    const composite = (r, rows) => {
      let acc = 0;
      for (const s of selected) {
        if (!Number.isFinite(r[s.feature])) return NaN;
        const vals = rows.map((x) => x[s.feature]).filter(Number.isFinite);
        acc += s.sign * (vals.filter((v) => v < r[s.feature]).length / vals.length);
      }
      return acc;
    };
    const candidates = [
      ...selected.map((s) => ({ id: `${s.sign > 0 ? "+" : "-"}${s.feature}`, fn: single(s) })),
      { id: "composite", fn: composite },
      { id: "-RET20 (reversal control)", fn: (r) => -r.RET20 },
      { id: "-VOL20 (low-vol control)", fn: (r) => -r.VOL20 }
    ];
    lines.push("\n## weekly top-quintile long-only, framework costs");
    lines.push("| score | period | CAGR net | EW bench CAGR | excess ann | IR | excess MDD | win weeks | turnover | L/S gross ann |");
    lines.push("|---|---|---|---|---|---|---|---|---|---|");
    report.portfolios = {};
    for (const c of candidates) {
      for (const [pid, dates] of [["discovery", dDates], ["holdout", hDates]]) {
        const p = portfolioTest(panel, dates, c.fn);
        report.portfolios[`${c.id}:${pid}`] = p;
        lines.push(
          `| ${c.id} | ${pid} | ${pct(p.cagr_net)} | ${pct(p.cagr_bench)} | ${pct(p.excess_ann)} | ${f2(p.info_ratio)} | ${pct(p.excess_mdd)} | ${pct(
            p.win_weeks
          )} | ${pct(p.avg_turnover)} | ${pct(p.long_short_gross_ann)} |`
        );
      }
    }
  }

  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(OUT, "report.md"), `# qlib volume-price features (RESEARCH ONLY)\n\n${lines.join("\n")}\n`);
  process.stdout.write(`${lines.join("\n")}\n\nWritten to ${OUT}\n`);
}

main().catch((e) => {
  process.stderr.write(`${e.stack || e}\n`);
  process.exit(1);
});
