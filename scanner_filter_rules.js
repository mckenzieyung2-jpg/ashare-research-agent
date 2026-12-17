/**
 * Scanner survivorship / listing-day filter rules.
 */
const config = require("./config.json");
const {
  TECHNOLOGY_NAME_KEYWORDS,
  isTechSectorItem,
  resolveEffectiveMinAtrPct
} = require("./tech_classifier");

function getFilterRules() {
  return (config.scanner && config.scanner.filter_rules) || {};
}

function resolveFilterRules(options = {}) {
  const base = getFilterRules();
  const override = options.filterRules || options.filter_rules || {};
  return { ...base, ...override };
}

function isStName(name) {
  return /(^|\*)st/i.test(String(name || ""));
}

function isDelistRiskName(name) {
  const n = String(name || "");
  return n.includes("退") || /PT/i.test(n);
}

function isDelistRiskCode(code) {
  const c = String(code || "").replace(/\D/g, "");
  return c.startsWith("400") || c.startsWith("420");
}

function shouldExcludeTechName(item, rules = getFilterRules()) {
  if (rules.exclude_tech_names === false) return false;
  return isTechSectorItem(item);
}

function shouldExcludeSt(name, rules = getFilterRules()) {
  if (rules.exclude_st === false) return false;
  return isStName(name);
}

function shouldExcludeDelist(item, rules = getFilterRules()) {
  if (rules.exclude_delist_codes === false) return false;
  return isDelistRiskName(item.name) || isDelistRiskCode(item.code || item.symbol);
}

function computeListedTradingDays(bars, ipoDate) {
  let tradingFromIpo = 0;
  if (ipoDate && /^\d{4}-\d{2}-\d{2}$/.test(String(ipoDate))) {
    const ipo = new Date(`${String(ipoDate).slice(0, 10)}T00:00:00Z`);
    const now = new Date();
    const diff = Math.floor((now - ipo) / 86400000);
    tradingFromIpo = Math.max(0, Math.floor(diff * 0.65));
  }
  const barDays = Array.isArray(bars) && bars.length ? bars.length : 0;
  return Math.max(barDays, tradingFromIpo);
}

function passesListingFilter(item, bars, rules = getFilterRules()) {
  const minDays = Number(rules.min_listed_days ?? 0);
  if (minDays <= 0) return { pass: true };
  const listedDays = computeListedTradingDays(bars, item?.ipo_date);
  if (listedDays < minDays) {
    return {
      pass: false,
      reason: "insufficient_listed_history",
      listed_trading_days: listedDays,
      min_listed_days: minDays
    };
  }
  return { pass: true, listed_trading_days: listedDays };
}

function passesPoolEntryFilter(item, rules = getFilterRules()) {
  if (shouldExcludeSt(item.name, rules)) {
    return { pass: false, reason: "st_name_filtered" };
  }
  if (shouldExcludeDelist(item, rules)) {
    return { pass: false, reason: "delist_risk_filtered" };
  }
  if (shouldExcludeTechName(item, rules)) {
    return { pass: false, reason: "tech_name_filtered" };
  }
  return { pass: true };
}

function resolveScanFetchDays(baseDays = 120) {
  const rules = getFilterRules();
  const minDays = Number(rules.min_listed_days ?? 0);
  if (minDays <= 0) return baseDays;
  return Math.max(baseDays, minDays + 30);
}

module.exports = {
  TECHNOLOGY_NAME_KEYWORDS,
  getFilterRules,
  resolveFilterRules,
  isStName,
  isDelistRiskName,
  isDelistRiskCode,
  isTechSectorItem,
  shouldExcludeTechName,
  shouldExcludeSt,
  shouldExcludeDelist,
  computeListedTradingDays,
  passesListingFilter,
  passesPoolEntryFilter,
  resolveScanFetchDays,
  resolveEffectiveMinAtrPct
};
