function compactDate(value) {
  return String(value || "").replace(/-/g, "").slice(0, 8);
}

function groupIntervals(rows, symbolField = "ts_code") {
  const grouped = new Map();
  for (const row of rows || []) {
    const symbol = String(row?.[symbolField] || "").trim().toUpperCase();
    if (!symbol) continue;
    if (!grouped.has(symbol)) grouped.set(symbol, []);
    grouped.get(symbol).push(row);
  }
  return grouped;
}

function resolveInterval(rows, asOf, startField, endField) {
  const date = compactDate(asOf);
  return (rows || [])
    .filter((row) => {
      const start = compactDate(row?.[startField]);
      const end = compactDate(row?.[endField]);
      return start && start <= date && (!end || end >= date);
    })
    .sort((a, b) => compactDate(b?.[startField]).localeCompare(compactDate(a?.[startField])))[0] || null;
}

function resolveHistoricalName(nameIntervalsBySymbol, symbol, asOf) {
  const row = resolveInterval(nameIntervalsBySymbol.get(symbol), asOf, "start_date", "end_date");
  if (!row) return { name: null, is_st: null, source: "namechange_unavailable_for_date" };
  const name = String(row.name || "").trim() || null;
  return {
    name,
    is_st: name ? /(?:^|\*)ST|退/i.test(name) : null,
    source: "tushare_namechange",
    start_date: row.start_date || null,
    end_date: row.end_date || null
  };
}

function resolveHistoricalIndustry(industryIntervalsBySymbol, symbol, asOf) {
  const row = resolveInterval(industryIntervalsBySymbol.get(symbol), asOf, "in_date", "out_date");
  if (!row) {
    return {
      l1_code: null,
      l1_name: null,
      source: "index_member_all_unavailable_for_date"
    };
  }
  return {
    l1_code: row.l1_code || null,
    l1_name: row.l1_name || null,
    l2_code: row.l2_code || null,
    l2_name: row.l2_name || null,
    l3_code: row.l3_code || null,
    l3_name: row.l3_name || null,
    source: "tushare_index_member_all",
    in_date: row.in_date || null,
    out_date: row.out_date || null
  };
}

function buildPitSecurityMeta(nameRows, industryRows) {
  const names = groupIntervals(nameRows);
  const industries = groupIntervals(industryRows);
  return {
    schema: "pit_security_meta.v1",
    name_interval_count: (nameRows || []).length,
    industry_interval_count: (industryRows || []).length,
    name_symbol_count: names.size,
    industry_symbol_count: industries.size,
    resolve(symbol, asOf) {
      const normalized = String(symbol || "").trim().toUpperCase();
      return {
        symbol: normalized,
        as_of: asOf,
        historical_name: resolveHistoricalName(names, normalized, asOf),
        historical_industry: resolveHistoricalIndustry(industries, normalized, asOf)
      };
    }
  };
}

module.exports = {
  compactDate,
  groupIntervals,
  resolveInterval,
  resolveHistoricalName,
  resolveHistoricalIndustry,
  buildPitSecurityMeta
};
