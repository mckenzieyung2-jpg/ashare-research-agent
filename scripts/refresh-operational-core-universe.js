#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const tushare = require("../tushare_provider");
const { readJson, writeJsonAtomic } = require("../atomic_json_store");
const { runtimePath } = require("../runtime_paths");
const {
  buildStabilizedMonthlyCoreResearchUniverse
} = require("../research/research_universe");

const DEFAULT_OUTPUT = runtimePath(
  "research_universe",
  "current_core_universe.json"
);
const DEFAULT_DEVELOPMENT_REPORT = runtimePath(
  "reports",
  "ml_monthly_pit_cross_sectional_development_2026-07-24.json"
);

function compact(value) {
  return String(value || "").replace(/-/g, "").slice(0, 8);
}

function iso(value) {
  const raw = compact(value);
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
}

function addDays(value, days) {
  const date = new Date(`${iso(value)}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function daysBetween(start, end) {
  return Math.floor(
    (new Date(`${iso(end)}T12:00:00Z`) - new Date(`${iso(start)}T12:00:00Z`)) /
      86_400_000
  );
}

function isEligibleAshareBoard(symbol) {
  return (
    /^(?:600|601|603|605|688|689)\d{3}\.SH$/.test(symbol) ||
    /^(?:000|001|002|003|300|301)\d{3}\.SZ$/.test(symbol)
  );
}

function request(api, params, fields, timeoutMs = 30000) {
  const result = tushare.requestSync(api, params, fields, { timeoutMs });
  if (!result.ok) throw new Error(`${api} failed: ${result.error || "unknown error"}`);
  return result.rows || [];
}

function fetchCalendar(asOf) {
  const rows = request(
    "trade_cal",
    {
      exchange: "SSE",
      start_date: compact(addDays(asOf, -120)),
      end_date: compact(addDays(asOf, 20)),
      is_open: "1"
    },
    "exchange,cal_date,is_open,pretrade_date"
  );
  return rows
    .map((row) => iso(row.cal_date))
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
    .sort();
}

function fetchLatestLiquidity(calendar, asOf, requiredDays = 20) {
  const eligibleDates = calendar.filter((date) => date <= asOf).reverse();
  const dailyRows = [];
  let snapshotAsOf = null;
  for (const date of eligibleDates) {
    const rows = request(
      "daily",
      { trade_date: compact(date) },
      "ts_code,trade_date,close,amount",
      45000
    );
    if (!rows.length) continue;
    snapshotAsOf ||= date;
    dailyRows.push({ date, rows });
    if (dailyRows.length >= requiredDays) break;
  }
  if (dailyRows.length < requiredDays || !snapshotAsOf) {
    throw new Error(
      `insufficient complete Tushare daily snapshots: ${dailyRows.length}/${requiredDays}`
    );
  }
  return { snapshotAsOf, dailyRows: dailyRows.reverse() };
}

function fetchPaged(apiName, params, fields, pageSize = 3000) {
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = request(apiName, { ...params, limit: pageSize, offset }, fields, 45000);
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return rows;
}

function buildCandidates(stockRows, dailyRows, snapshotAsOf, industryRows = [], basicRows = []) {
  const amountBySymbol = new Map();
  const latestPriceBySymbol = new Map();
  for (const daily of dailyRows) {
    for (const row of daily.rows) {
      if (!isEligibleAshareBoard(row.ts_code)) continue;
      const amountCny = Number(row.amount) * 1000;
      if (!Number.isFinite(amountCny) || amountCny < 0) continue;
      if (!amountBySymbol.has(row.ts_code)) amountBySymbol.set(row.ts_code, []);
      amountBySymbol.get(row.ts_code).push(amountCny);
      if (daily.date === snapshotAsOf && Number.isFinite(Number(row.close))) {
        latestPriceBySymbol.set(row.ts_code, Number(row.close));
      }
    }
  }
  const industryBySymbol = new Map();
  for (const row of industryRows) {
    if (!row?.ts_code || !row?.l1_name || row?.is_new === "N" || row?.out_date) continue;
    if (!industryBySymbol.has(row.ts_code)) industryBySymbol.set(row.ts_code, row.l1_name);
  }
  const basicBySymbol = new Map(basicRows.map((row) => [row.ts_code, row]));
  const required = dailyRows.length;
  return stockRows
    .filter((row) => isEligibleAshareBoard(row.ts_code))
    .map((row) => {
      const amounts = amountBySymbol.get(row.ts_code) || [];
      const industry = industryBySymbol.get(row.ts_code) || null;
      const dailyBasic = basicBySymbol.get(row.ts_code) || {};
      const lastPrice = latestPriceBySymbol.get(row.ts_code) ?? Number(dailyBasic.close);
      return {
        symbol: row.ts_code,
        name: row.name || null,
        industry,
        listed_days: row.list_date ? daysBetween(row.list_date, snapshotAsOf) : 0,
        average_turnover_cny:
          amounts.length === required
            ? amounts.reduce((sum, value) => sum + value, 0) / required
            : 0,
        data_quality_score: Math.round((amounts.length / required) * 100),
        trade_status: row.list_status === "L" ? "1" : "0",
        is_st: /(?:^|\*)ST/i.test(String(row.name || "")),
        last_price: Number.isFinite(lastPrice) ? lastPrice : null,
        total_market_cap_cny: Number.isFinite(Number(dailyBasic.total_mv))
          ? Number(dailyBasic.total_mv) * 10_000
          : null,
        index_constituent: Boolean(industry),
        constituent_source: industry ? "tushare_index_member_all_sw_l1" : null
      };
    });
}

function resolveSeed(outputPath, reportPath, effectiveFrom) {
  const current = readJson(outputPath, null);
  const currentUniverse = current?.schema === "research_universe.operational.v1"
    ? current.universe
    : current;
  const currentSnapshots = currentUniverse?.snapshots || [];
  const currentSeed = currentSnapshots.at?.(-1) ||
    (currentUniverse?.members ? currentUniverse : null);
  if (currentSeed && currentSeed.effective_from < effectiveFrom) return currentSeed;

  const report = readJson(reportPath, null);
  const reportSnapshots = report?.universe?.snapshots || [];
  const reportSeed = reportSnapshots.at?.(-1) || null;
  return reportSeed && reportSeed.effective_from < effectiveFrom ? reportSeed : null;
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--dry-run") args.dryRun = true;
    else if (token.startsWith("--")) {
      args[token.slice(2)] = argv[index + 1];
      index += 1;
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const requestedAsOf = iso(args["as-of"] || new Date().toISOString().slice(0, 10));
  const outputPath = path.resolve(args.output || DEFAULT_OUTPUT);
  const reportPath = path.resolve(args["seed-report"] || DEFAULT_DEVELOPMENT_REPORT);
  const calendar = fetchCalendar(requestedAsOf);
  const { snapshotAsOf, dailyRows } = fetchLatestLiquidity(calendar, requestedAsOf, 20);
  const effectiveFrom = calendar.find((date) => date > snapshotAsOf);
  if (!effectiveFrom) throw new Error(`no next open session after ${snapshotAsOf}`);

  const stockRows = request(
    "stock_basic",
    { exchange: "", list_status: "L" },
    "ts_code,name,industry,list_date,list_status"
  );
  const industryRows = fetchPaged(
    "index_member_all",
    { is_new: "Y" },
    "l1_code,l1_name,ts_code,name,in_date,out_date,is_new"
  );
  const basicRows = request(
    "daily_basic",
    { trade_date: compact(snapshotAsOf) },
    "ts_code,trade_date,close,total_mv,circ_mv,turnover_rate",
    45000
  );
  const candidates = buildCandidates(stockRows, dailyRows, snapshotAsOf, industryRows, basicRows);
  const seed = resolveSeed(outputPath, reportPath, effectiveFrom);
  const universe = buildStabilizedMonthlyCoreResearchUniverse(
    [{ as_of: snapshotAsOf, effective_from: effectiveFrom, candidates }],
    {
      target_size: 80,
      entry_rank: 80,
      exit_rank: 110,
      minimum_residence_months: 3,
      min_listed_days: 500,
      min_average_turnover_cny: 100_000_000,
      min_data_quality_score: 85,
      require_index_constituent: true,
      sector_balanced: true,
      initial_snapshot: seed
    }
  );
  const currentSnapshot = universe.snapshots.at(-1);
  const document = {
    schema: "research_universe.operational.v1",
    generated_at: new Date().toISOString(),
    source: "tushare_daily_full_market+sw_l1_constituents+daily_basic",
    requested_as_of: requestedAsOf,
    snapshot_as_of: snapshotAsOf,
    effective_from: effectiveFrom,
    data_window: {
      trading_days: dailyRows.length,
      start: dailyRows[0].date,
      end: dailyRows.at(-1).date
    },
    policy: {
      refresh_after_market_close: true,
      scanner_score_used_for_membership: false,
      current_metadata_only: true,
      sealed_oos_result_used_for_membership: false,
      constituent_scope: "tushare_sw_l1_index_member_all",
      sector_selection: "round_robin_by_industry_leadership_rank",
      leadership_order: "total_market_cap_then_trailing_turnover",
      maximum_snapshot_close_cny: null,
      eligible_boards: ["SSE_MAIN", "STAR", "SZSE_MAIN", "CHINEXT"]
    },
    seed_version_id: seed?.version_id || null,
    current_version_id: currentSnapshot?.version_id || null,
    universe
  };
  if (!args.dryRun) writeJsonAtomic(outputPath, document);
  console.log(JSON.stringify({
    output: outputPath,
    written: !args.dryRun,
    snapshot_as_of: snapshotAsOf,
    effective_from: effectiveFrom,
    seed_version_id: document.seed_version_id,
    current_version_id: document.current_version_id,
    member_count: currentSnapshot?.member_count || 0,
    candidate_count: candidates.length
  }, null, 2));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  buildCandidates,
  resolveSeed,
  isEligibleAshareBoard,
  fetchPaged
};
