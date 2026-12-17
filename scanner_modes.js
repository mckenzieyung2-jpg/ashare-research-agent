const fs = require("fs");
const path = require("path");
const { updateJsonAtomic, writeJsonAtomic } = require("./atomic_json_store");
const { runtimePath } = require("./runtime_paths");
const { execFileSync } = require("child_process");
const config = require("./config.json");
const { getPythonSubprocessEnv } = require("./python_subprocess_env");

const VALUE_CACHE_PATH = runtimePath("scanner", "value_fundamentals_cache.json");
const SYMBOL_META_CACHE_PATH = runtimePath("scanner", "symbol_meta_cache.json");

const AKSHARE_META_SCRIPT = `
import json, sys, os
for _k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
    os.environ.pop(_k, None)
try:
    import requests
    _orig_session_init = requests.sessions.Session.__init__
    def _session_init_no_env(self, *args, **kwargs):
        _orig_session_init(self, *args, **kwargs)
        self.trust_env = False
    requests.sessions.Session.__init__ = _session_init_no_env
except Exception:
    pass
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}))
    raise SystemExit(0)
symbol = sys.argv[1]
def clean_num(v, scale=None):
    if v in (None, "", "-", "--"):
        return None
    try:
        x = float(str(v).replace(",", "").replace("%", ""))
        if x <= -100000000:
            return None
        return x / scale if scale else x
    except Exception:
        return None
def eastmoney_direct_fallback(symbol, err):
    if os.environ.get("OPENCLAW_ALLOW_EASTMONEY_META", "0") != "1":
        return False
    try:
        import requests
        secid = ("1." if str(symbol).startswith("6") else "0.") + str(symbol).zfill(6)
        fields = "f57,f58,f43,f116,f162,f167"
        sess = requests.Session()
        sess.trust_env = False
        r = sess.get(
            "https://push2.eastmoney.com/api/qt/stock/get",
            params={"secid": secid, "fields": fields, "fltt": "2", "invt": "2"},
            timeout=10,
            proxies={"http": None, "https": None}
        )
        data = (r.json() or {}).get("data") or {}
        if not data:
            raise RuntimeError("empty_eastmoney_direct")
        print(json.dumps({
            "ok": True,
            "pe": clean_num(data.get("f162")),
            "pb": clean_num(data.get("f167")),
            "industry": None,
            "float_market_cap": None,
            "total_market_cap": clean_num(data.get("f116")),
            "roe": None,
            "revenue_growth": None,
            "net_profit_growth": None,
            "revenue_ttm": None,
            "dividend_yield": None,
            "operating_cashflow_quality": None,
            "source": "eastmoney_direct_fallback",
            "fallback_reason": str(err)[:160]
        }, ensure_ascii=False))
        return True
    except Exception:
        return False
try:
    df = ak.stock_individual_info_em(symbol=symbol, timeout=15)
    if df is None or df.empty:
        print(json.dumps({"ok": False, "error": "empty"}))
        raise SystemExit(0)
    kv = {}
    cols = list(df.columns)
    ic = "item" if "item" in cols else cols[0]
    vc = "value" if "value" in cols else cols[1]
    for _, row in df.iterrows():
        k = str(row[ic]).strip()
        v = row[vc]
        if k:
            kv[k] = v
    def num(keys, default=None):
        for k in keys:
            if k in kv and kv[k] not in (None, "", "-", "--"):
                try:
                    s = str(kv[k]).replace(",", "").replace("%", "")
                    mult = 1.0
                    if "亿" in str(kv[k]):
                        mult = 100000000.0
                    elif "万" in str(kv[k]):
                        mult = 10000.0
                    return float(s) * mult if mult != 1.0 else float(s)
                except Exception:
                    pass
        return default
    def txt(keys, default=None):
        for k in keys:
            if k in kv and kv[k] not in (None, "", "-", "--"):
                return str(kv[k]).strip()
        return default
    pe = num(["市盈率-动态", "市盈率(动)", "市盈率", "PE"])
    pb = num(["市净率", "PB"])
    industry = txt(["行业", "所属行业", "板块"])
    float_cap = num(["流通市值", "流通市值(元)"])
    total_cap = num(["总市值", "总市值(元)"])
    roe = num(["净资产收益率", "ROE", "加权净资产收益率", "净资产收益率(%)"])
    revenue_growth = num(["营业收入同比增长", "营收同比增长", "营业总收入同比增长", "营业收入增长率"])
    net_profit_growth = num(["净利润同比增长", "归母净利润同比增长", "净利润增长率"])
    revenue_ttm = num(["营业收入", "营业总收入", "最新营业收入", "营业收入(TTM)"])
    dividend_yield = num(["股息率", "股息率(%)", "股息率(TTM)"])
    ocf_ps = num(["每股经营现金流", "每股经营活动产生的现金流量净额"])
    net_profit = num(["净利润", "归母净利润", "每股收益"])
    operating_cashflow_quality = None
    if ocf_ps is not None and net_profit is not None and net_profit > 0:
        operating_cashflow_quality = min(2.0, max(0.0, ocf_ps / max(net_profit, 1e-6)))
    elif ocf_ps is not None and ocf_ps > 0:
        operating_cashflow_quality = 1.0
    try:
        fa = ak.stock_financial_analysis_indicator(symbol=symbol)
        if fa is not None and not fa.empty:
            row = fa.iloc[-1]
            if roe is None:
                for col in fa.columns:
                    if "净资产收益率" in str(col) or str(col).upper() == "ROE":
                        try:
                            roe = float(row[col])
                        except Exception:
                            pass
                        break
            if revenue_growth is None:
                for col in fa.columns:
                    if "营业收入" in str(col) and ("同比" in str(col) or "增长" in str(col)):
                        try:
                            revenue_growth = float(row[col])
                        except Exception:
                            pass
                        break
            if net_profit_growth is None:
                for col in fa.columns:
                    if "净利润" in str(col) and ("同比" in str(col) or "增长" in str(col)):
                        try:
                            net_profit_growth = float(row[col])
                        except Exception:
                            pass
                        break
    except Exception:
        pass
    print(json.dumps({
        "ok": True,
        "pe": pe, "pb": pb,
        "industry": industry,
        "float_market_cap": float_cap,
        "total_market_cap": total_cap,
        "roe": roe,
        "revenue_growth": revenue_growth,
        "net_profit_growth": net_profit_growth,
        "revenue_ttm": revenue_ttm,
        "dividend_yield": dividend_yield,
        "operating_cashflow_quality": operating_cashflow_quality,
        "source": "akshare_em"
    }, ensure_ascii=False))
except Exception as e:
    if eastmoney_direct_fallback(symbol, e):
        raise SystemExit(0)
    print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
`;

function getFundamentalsCacheConfig() {
  const cfg = (config.scanner && config.scanner.fundamentals_cache) || {};
  const ttlMs = Number(cfg.ttl_ms);
  if (Number.isFinite(ttlMs) && ttlMs > 0) return { ttlMs, symbolMetaTtlMs: Number(cfg.symbol_meta_ttl_ms) || ttlMs };
  const ttlHours = Number(cfg.ttl_hours);
  const defaultTtl = Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours * 3600000 : 6 * 3600000;
  const symbolMetaHours = Number(cfg.symbol_meta_ttl_hours);
  const symbolMetaTtlMs =
    Number.isFinite(symbolMetaHours) && symbolMetaHours > 0 ? symbolMetaHours * 3600000 : 24 * 3600000;
  return { ttlMs: defaultTtl, symbolMetaTtlMs };
}

function isEastmoneyMetaSource(data) {
  const marker = String(data?.source || data?.fetch_path || data?.provider || "").toLowerCase();
  return marker.includes("eastmoney") || marker.includes("akshare_em");
}

function allowEastmoneyMetaCache() {
  return config.scanner?.fundamentals_cache?.allow_eastmoney_meta_cache === true;
}

function isTrustedMeta(data, { allowEastmoney = allowEastmoneyMetaCache() } = {}) {
  if (!data || data.skipped) return false;
  if (!allowEastmoney && isEastmoneyMetaSource(data)) return false;
  return true;
}

function cacheEntryMeta(now, ttlMs, data) {
  return {
    fetched_at: now,
    fetched_at_iso: new Date(now).toISOString(),
    ttl_ms: ttlMs,
    stale: false,
    data
  };
}

function isCacheFresh(entry, ttlMs) {
  if (!entry || !Number.isFinite(entry.fetched_at)) return false;
  const ttl = Number(entry.ttl_ms || ttlMs);
  return Date.now() - entry.fetched_at < ttl;
}

function clampScore(v) {
  return Math.max(0, Math.min(100, Math.round(v)));
}

function normalizeGrowthPct(v) {
  if (!Number.isFinite(v)) return null;
  if (Math.abs(v) > 1 && Math.abs(v) <= 200) return v / 100;
  return v;
}

function median(values) {
  const arr = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!arr.length) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

function percentileRank(values, value, lowerIsBetter = false) {
  const arr = values.filter(Number.isFinite);
  if (!arr.length || !Number.isFinite(value)) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  let rank = sorted.findIndex((v) => v >= value);
  if (rank < 0) rank = sorted.length - 1;
  const pct = rank / Math.max(1, sorted.length - 1);
  return lowerIsBetter ? 1 - pct : pct;
}

function buildIndustryRelativeScores(metaMap) {
  const industryBuckets = new Map();
  for (const meta of metaMap.values()) {
    if (!meta || meta.skipped || !meta.industry) continue;
    const bucket = industryBuckets.get(meta.industry) || { pe: [], pb: [], roe: [] };
    if (Number.isFinite(meta.pe) && meta.pe > 0) bucket.pe.push(meta.pe);
    if (Number.isFinite(meta.pb) && meta.pb > 0) bucket.pb.push(meta.pb);
    if (Number.isFinite(meta.roe)) bucket.roe.push(meta.roe);
    industryBuckets.set(meta.industry, bucket);
  }
  for (const meta of metaMap.values()) {
    if (!meta || meta.skipped || !meta.industry) continue;
    const bucket = industryBuckets.get(meta.industry);
    if (!bucket || bucket.pe.length < 2) {
      meta.industry_relative = { available: false, industry: meta.industry };
      continue;
    }
    const peMed = median(bucket.pe);
    const pbMed = median(bucket.pb);
    meta.industry_relative = {
      available: true,
      industry: meta.industry,
      peer_count: bucket.pe.length,
      pe_vs_industry_median: Number.isFinite(peMed) && peMed > 0 ? Number((meta.pe / peMed).toFixed(4)) : null,
      pb_vs_industry_median: Number.isFinite(pbMed) && pbMed > 0 ? Number((meta.pb / pbMed).toFixed(4)) : null,
      pe_percentile: percentileRank(bucket.pe, meta.pe, true),
      pb_percentile: percentileRank(bucket.pb, meta.pb, true)
    };
  }
}

function scoreValuationComponent(fundamentals) {
  const pe = fundamentals.pe;
  const pb = fundamentals.pb;
  let score = 50;
  const missing = [];
  if (!Number.isFinite(pe) || pe <= 0) missing.push("pe");
  else if (pe <= 15) score += 25;
  else if (pe <= 25) score += 15;
  else if (pe >= 50) score -= 20;
  if (!Number.isFinite(pb) || pb <= 0) missing.push("pb");
  else if (pb <= 2) score += 20;
  else if (pb <= 4) score += 10;
  else if (pb >= 8) score -= 15;
  return { score: clampScore(score), missing };
}

function scoreQualityComponent(fundamentals) {
  const missing = [];
  let score = 50;
  const roe = fundamentals.roe;
  if (!Number.isFinite(roe)) missing.push("roe");
  else if (roe >= 15) score += 25;
  else if (roe >= 8) score += 12;
  else if (roe < 3) score -= 20;
  const ocfQ = fundamentals.operating_cashflow_quality;
  if (!Number.isFinite(ocfQ)) missing.push("operating_cashflow_quality");
  else if (ocfQ >= 1.0) score += 15;
  else if (ocfQ >= 0.5) score += 5;
  else if (ocfQ < 0.2) score -= 15;
  const div = fundamentals.dividend_yield;
  if (Number.isFinite(div) && div > 0) {
    if (div >= 0.03) score += 8;
    else if (div >= 0.015) score += 4;
  }
  return { score: clampScore(score), missing };
}

function scoreGrowthComponent(fundamentals) {
  const missing = [];
  let score = 50;
  const rev = normalizeGrowthPct(fundamentals.revenue_growth);
  const np = normalizeGrowthPct(fundamentals.net_profit_growth);
  if (!Number.isFinite(rev)) missing.push("revenue_growth");
  else if (rev >= 0.15) score += 20;
  else if (rev >= 0.05) score += 10;
  else if (rev < -0.1) score -= 20;
  if (!Number.isFinite(np)) missing.push("net_profit_growth");
  else if (np >= 0.15) score += 20;
  else if (np >= 0.05) score += 10;
  else if (np < -0.15) score -= 25;
  return { score: clampScore(score), missing };
}

function scoreIndustryRelativeComponent(fundamentals) {
  const rel = fundamentals.industry_relative;
  if (!rel || !rel.available) {
    return { score: null, missing: ["industry_relative"] };
  }
  let score = 50;
  const pePct = rel.pe_percentile;
  const pbPct = rel.pb_percentile;
  if (Number.isFinite(pePct)) score += (pePct - 0.5) * 40;
  if (Number.isFinite(pbPct)) score += (pbPct - 0.5) * 30;
  return { score: clampScore(score), missing: [] };
}

function scoreTechValuationComponent(fundamentals) {
  const missing = [];
  let score = 50;
  const ps = fundamentals.ps_ratio;
  const peg = fundamentals.peg_ratio;
  if (!Number.isFinite(ps) || ps <= 0) missing.push("ps_ratio");
  else if (ps <= 8) score += 20;
  else if (ps <= 15) score += 10;
  else if (ps >= 20) score -= 15;
  if (!Number.isFinite(peg) || peg <= 0) missing.push("peg_ratio");
  else if (peg <= 1) score += 20;
  else if (peg <= 2) score += 10;
  else if (peg >= 3) score -= 15;
  const pe = fundamentals.pe;
  if (Number.isFinite(pe) && pe > 0) {
    if (pe <= 30) score += 5;
    else if (pe >= 80) score -= 10;
  }
  return { score: clampScore(score), missing };
}

function deriveTechRatios(meta) {
  const cap = meta.total_market_cap ?? meta.float_market_cap;
  let ps_ratio = null;
  if (Number.isFinite(cap) && Number.isFinite(meta.revenue_ttm) && meta.revenue_ttm > 0) {
    ps_ratio = Number((cap / meta.revenue_ttm).toFixed(4));
  }
  let peg_ratio = null;
  const pe = meta.pe;
  const revGrowth = normalizeGrowthPct(meta.revenue_growth);
  if (Number.isFinite(pe) && pe > 0 && Number.isFinite(revGrowth) && revGrowth > 0) {
    peg_ratio = Number((pe / (revGrowth * 100)).toFixed(4));
  }
  return { ps_ratio, peg_ratio };
}

function modeScoreValue(fundamentals, options = {}) {
  if (!fundamentals || fundamentals.skipped) return null;
  const isTech = options.isTech === true;
  const val = scoreValuationComponent(fundamentals);
  const techVal = isTech ? scoreTechValuationComponent(fundamentals) : null;
  const qual = scoreQualityComponent(fundamentals);
  const grow = scoreGrowthComponent(fundamentals);
  const ind = scoreIndustryRelativeComponent(fundamentals);
  const missingFields = [
    ...new Set([
      ...val.missing,
      ...(techVal ? techVal.missing : []),
      ...qual.missing,
      ...grow.missing,
      ...ind.missing
    ])
  ];
  const parts = [];
  if (isTech && techVal) {
    parts.push({ key: "tech_valuation", score: techVal.score, weight: 0.35 });
    parts.push({ key: "valuation", score: val.score, weight: 0.15 });
    parts.push({ key: "quality", score: qual.score, weight: 0.2 });
    parts.push({ key: "growth", score: grow.score, weight: 0.3 });
  } else {
    if (val.score != null) parts.push({ key: "valuation", score: val.score, weight: 0.3 });
    if (qual.score != null) parts.push({ key: "quality", score: qual.score, weight: 0.3 });
    if (grow.score != null) parts.push({ key: "growth", score: grow.score, weight: 0.25 });
    if (ind.score != null) parts.push({ key: "industry_relative", score: ind.score, weight: 0.15 });
  }
  const weightSum = parts.reduce((a, p) => a + p.weight, 0) || 1;
  const composite = parts.reduce((a, p) => a + p.score * (p.weight / weightSum), 0);
  const confidence = Math.max(0.35, Math.min(1, 1 - missingFields.length * 0.08));
  const adjusted = composite * confidence + 50 * (1 - confidence);
  return {
    score: clampScore(adjusted),
    value_score_components: {
      valuation_score: val.score,
      tech_valuation_score: techVal ? techVal.score : null,
      quality_score: qual.score,
      growth_score: grow.score,
      industry_relative_score: ind.score,
      ps_ratio: fundamentals.ps_ratio ?? null,
      peg_ratio: fundamentals.peg_ratio ?? null,
      composite_mode_score: clampScore(composite),
      confidence: Number(confidence.toFixed(3)),
      missing_fields: missingFields,
      mode_reason: isTech
        ? missingFields.length === 0
          ? "tech_value_multifactor_full"
          : `tech_value_multifactor_degraded_missing_${missingFields.slice(0, 3).join("_")}`
        : missingFields.length === 0
          ? "value_multifactor_full"
          : `value_multifactor_degraded_missing_${missingFields.slice(0, 3).join("_")}`
    }
  };
}

function attachScoreComponents(patch, row, modeScore, rankScore, modeReason) {
  return {
    ...patch,
    score_components: {
      base_final_score: row.final_score,
      mode_score: modeScore,
      rank_score: rankScore,
      mode_reason: modeReason
    }
  };
}

function modeScoreMomentum(indicators) {
  const hi20 = indicators.high_20d;
  const close = indicators.close;
  const vr = indicators.volume_ratio || 0;
  const ret5 = indicators.recent_return_5d || 0;
  let score = 0;
  if (hi20 && close >= hi20 * 0.98) score += 35;
  if (vr > 1.5) score += 30;
  if (ret5 > 0.03) score += 25;
  if (ret5 > 0.05) score += 10;
  return clampScore(score);
}

function modeScoreVolumePrice(indicators) {
  const vr = indicators.volume_ratio || 0;
  const ret5 = indicators.recent_return_5d || 0;
  let score = 0;
  if (vr > 1.2) score += Math.min(50, 25 + (vr - 1.2) * 40);
  if (ret5 > 0) score += Math.min(50, ret5 * 800);
  return clampScore(score);
}

function modeScoreBreakout(indicators) {
  const hi20 = indicators.high_20d;
  const close = indicators.close;
  const vr = indicators.volume_ratio || 0;
  if (!hi20 || !close) return 0;
  const dist = (hi20 - close) / hi20;
  let score = 0;
  if (dist <= 0.02) score += 45;
  else if (dist <= 0.05) score += 30;
  else if (dist <= 0.08) score += 15;
  if (vr > 1.35) score += 35;
  if (vr > 2) score += 20;
  return clampScore(score);
}

function scoreRowForMode(row, indicators, mode, valueMeta = null) {
  const m = String(mode || "default").toLowerCase();
  const baseFinal = row.final_score;
  const isTechRow = !!row.tech_category;
  if (m === "default") {
    if (isTechRow && valueMeta && !valueMeta.skipped) {
      const techFundamentals = { ...valueMeta, ...deriveTechRatios(valueMeta) };
      const valueResult = modeScoreValue(techFundamentals, { isTech: true });
      if (valueResult) {
        const modeScore = valueResult.score;
        const rankScore = clampScore(baseFinal * 0.75 + modeScore * 0.25);
        return attachScoreComponents(
          {
            scan_mode: m,
            mode_score: modeScore,
            rank_score: rankScore,
            value_meta: { ...techFundamentals, ...valueResult.value_score_components },
            value_score_components: valueResult.value_score_components
          },
          row,
          modeScore,
          rankScore,
          "default_tech_value_blend_75_25"
        );
      }
    }
    return attachScoreComponents(
      { scan_mode: m, mode_score: baseFinal, rank_score: baseFinal },
      row,
      baseFinal,
      baseFinal,
      "default_pass_through"
    );
  }
  if (m === "momentum") {
    const modeScore = modeScoreMomentum(indicators);
    const rankScore = clampScore(baseFinal * 0.4 + modeScore * 0.6);
    return attachScoreComponents(
      { scan_mode: m, mode_score: modeScore, rank_score: rankScore },
      row,
      modeScore,
      rankScore,
      "momentum_blend_40_60"
    );
  }
  if (m === "volume_price") {
    const modeScore = modeScoreVolumePrice(indicators);
    const rankScore = clampScore(baseFinal * 0.35 + modeScore * 0.65);
    return attachScoreComponents(
      { scan_mode: m, mode_score: modeScore, rank_score: rankScore },
      row,
      modeScore,
      rankScore,
      "volume_price_blend_35_65"
    );
  }
  if (m === "breakout") {
    const modeScore = modeScoreBreakout(indicators);
    const rankScore = clampScore(baseFinal * 0.35 + modeScore * 0.65);
    return attachScoreComponents(
      { scan_mode: m, mode_score: modeScore, rank_score: rankScore },
      row,
      modeScore,
      rankScore,
      "breakout_blend_35_65"
    );
  }
  if (m === "value") {
    const fundamentals = valueMeta || row.value_meta;
    if (!fundamentals || fundamentals.skipped) {
      const fallback = modeScoreMomentum(indicators);
      return attachScoreComponents(
        {
          scan_mode: m,
          mode_score: fallback,
          rank_score: fallback,
          value_meta: fundamentals || { skipped: true, reason: "fundamentals_unavailable" },
          value_fallback: true,
          value_fallback_degraded: true,
          value_fallback_confidence_penalty: 0.75
        },
        row,
        fallback,
        fallback,
        "value_fallback_momentum_degraded"
      );
    }
    const enrichedFundamentals = {
      ...fundamentals,
      ...deriveTechRatios(fundamentals)
    };
    const valueResult = modeScoreValue(enrichedFundamentals, { isTech: isTechRow });
    const modeScore = valueResult.score;
    const rankScore = clampScore(baseFinal * 0.3 + modeScore * 0.7);
    const enrichedMeta = {
      ...enrichedFundamentals,
      ...valueResult.value_score_components,
      confidence: valueResult.value_score_components.confidence,
      missing_fields: valueResult.value_score_components.missing_fields
    };
    return attachScoreComponents(
      {
        scan_mode: m,
        mode_score: modeScore,
        rank_score: rankScore,
        value_meta: enrichedMeta,
        value_score_components: valueResult.value_score_components
      },
      row,
      modeScore,
      rankScore,
      valueResult.value_score_components.mode_reason
    );
  }
  return attachScoreComponents(
    { scan_mode: "default", mode_score: baseFinal, rank_score: baseFinal },
    row,
    baseFinal,
    baseFinal,
    "unknown_mode_fallback"
  );
}

function readValueCache() {
  if (!fs.existsSync(VALUE_CACHE_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(VALUE_CACHE_PATH, "utf8"));
  } catch (_) {
    return {};
  }
}

function writeValueCache(cache) {
  writeJsonAtomic(VALUE_CACHE_PATH, cache);
}

function readMetaCache() {
  if (!fs.existsSync(SYMBOL_META_CACHE_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(SYMBOL_META_CACHE_PATH, "utf8"));
  } catch (_) {
    return {};
  }
}

function writeMetaCache(cache) {
  writeJsonAtomic(SYMBOL_META_CACHE_PATH, cache);
}

function writeMetaCacheEntry(symbol, entry) {
  updateJsonAtomic(SYMBOL_META_CACHE_PATH, {}, (current) => ({
    ...(current && typeof current === "object" ? current : {}),
    [symbol]: entry
  }));
}

function execAkshareMeta(plain) {
  const env = {
    ...getPythonSubprocessEnv({ eastmoneyProxy: config.akshare_eastmoney_use_proxy !== false }),
    OPENCLAW_ALLOW_EASTMONEY_META: allowEastmoneyMetaCache() ? "1" : "0"
  };
  const timeoutMs = Number(config.scanner?.fundamentals_cache?.meta_timeout_ms || 25000);
  const out = execFileSync(process.env.PYTHON || "python3", ["-c", AKSHARE_META_SCRIPT, plain], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    env
  });
  return JSON.parse(String(out).trim().split("\n").pop());
}

function normalizeMetaPayload(parsed) {
  if (!parsed.ok) return { skipped: true, reason: parsed.error || "fetch_failed" };
  const base = {
    pe: parsed.pe,
    pb: parsed.pb,
    industry: parsed.industry || null,
    float_market_cap: parsed.float_market_cap,
    total_market_cap: parsed.total_market_cap,
    roe: parsed.roe ?? null,
    revenue_growth: parsed.revenue_growth ?? null,
    net_profit_growth: parsed.net_profit_growth ?? null,
    revenue_ttm: parsed.revenue_ttm ?? null,
    dividend_yield: parsed.dividend_yield ?? null,
    operating_cashflow_quality: parsed.operating_cashflow_quality ?? null,
    source: parsed.source,
    skipped: false
  };
  return { ...base, ...deriveTechRatios(base) };
}

function getSymbolMetaCached(symbol, { allowStale = false } = {}) {
  const { symbolMetaTtlMs } = getFundamentalsCacheConfig();
  const cache = readMetaCache();
  const hit = cache[symbol];
  if (!hit || !hit.data) return null;
  if (!isTrustedMeta(hit.data)) return null;
  const fresh = isCacheFresh(hit, symbolMetaTtlMs);
  if (fresh) return hit.data;
  if (allowStale) {
    return { ...hit.data, stale: true, fetched_at_iso: hit.fetched_at_iso || null };
  }
  return null;
}

function isRetryableSkippedMeta(data) {
  if (!data || data.skipped !== true) return false;
  const reason = String(data.reason || "").toLowerCase();
  return (
    reason.includes("proxyerror") ||
    reason.includes("127.0.0.1:7897") ||
    reason.includes("connection refused") ||
    reason.includes("remote end closed connection") ||
    reason.includes("max retries exceeded")
  );
}

function fetchSymbolMeta(symbol) {
  const { symbolMetaTtlMs } = getFundamentalsCacheConfig();
  const cache = readMetaCache();
  const now = Date.now();
  const hit = cache[symbol];
  if (hit && isCacheFresh(hit, symbolMetaTtlMs) && isTrustedMeta(hit.data) && !isRetryableSkippedMeta(hit.data)) {
    return hit.data;
  }

  const plain = String(symbol).split(".")[0];
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const parsed = execAkshareMeta(plain);
      const data = normalizeMetaPayload(parsed);
      if (isTrustedMeta(data) && !isRetryableSkippedMeta(data)) {
        writeMetaCacheEntry(symbol, cacheEntryMeta(now, symbolMetaTtlMs, data));
      }
      return data;
    } catch (e) {
      lastErr = e;
      if (attempt < 3) {
        try {
          execFileSync("sleep", [String(0.3 * attempt)], { stdio: "ignore" });
        } catch (_) {
          /* ignore */
        }
      }
    }
  }
  const stale = hit && hit.data && !hit.data.skipped ? hit.data : null;
  if (stale && isTrustedMeta(stale)) {
    return { ...stale, stale: true, fetch_path: "cache_after_retry_failure" };
  }
  const data = { skipped: true, reason: lastErr?.message || String(lastErr) || "fetch_failed" };
  writeMetaCacheEntry(symbol, cacheEntryMeta(now, symbolMetaTtlMs, data));
  return data;
}

/** Non-blocking scheduler only: each call still runs sync Python subprocess I/O. */
function fetchSymbolMetaAsync(symbol) {
  return new Promise((resolve) => {
    setImmediate(() => resolve(fetchSymbolMeta(symbol)));
  });
}

/**
 * Limited-concurrency wrapper over sync fetchSymbolMeta (blocking subprocess per worker).
 * Not true async network I/O — caps parallel Python calls only.
 */
async function prefetchSymbolMeta(symbols, concurrency = 3) {
  const map = new Map();
  const list = [...new Set(symbols)];
  let idx = 0;
  async function worker() {
    while (idx < list.length) {
      const sym = list[idx];
      idx += 1;
      map.set(sym, await fetchSymbolMetaAsync(sym));
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, list.length) }, () => worker());
  await Promise.all(workers);
  buildIndustryRelativeScores(map);
  return map;
}

function fetchValueFundamentals(symbol) {
  const meta = fetchSymbolMeta(symbol);
  if (meta.skipped) return meta;
  return {
    pe: meta.pe,
    pb: meta.pb,
    roe: meta.roe,
    revenue_growth: meta.revenue_growth,
    net_profit_growth: meta.net_profit_growth,
    dividend_yield: meta.dividend_yield,
    operating_cashflow_quality: meta.operating_cashflow_quality,
    industry: meta.industry,
    industry_relative: meta.industry_relative || { available: false },
    source: meta.source,
    fetched_at_iso: meta.fetched_at_iso || null,
    stale: meta.stale === true,
    skipped: false
  };
}

async function prefetchValueFundamentals(symbols, concurrency = 3) {
  const map = await prefetchSymbolMeta(symbols, concurrency);
  const out = new Map();
  for (const [sym, meta] of map.entries()) {
    if (meta?.skipped) {
      out.set(sym, meta);
      continue;
    }
    out.set(sym, {
      pe: meta.pe,
      pb: meta.pb,
      roe: meta.roe,
      revenue_growth: meta.revenue_growth,
      net_profit_growth: meta.net_profit_growth,
      dividend_yield: meta.dividend_yield,
      operating_cashflow_quality: meta.operating_cashflow_quality,
      industry: meta.industry,
      industry_relative: meta.industry_relative || { available: false },
      source: meta.source,
      skipped: false
    });
  }
  return out;
}

function resolveScanFilters(options = {}) {
  const cfg = (config.scanner && config.scanner.filters) || {};
  const rules = (config.scanner && config.scanner.filter_rules) || {};
  const opt = options.filters || {};
  return {
    priceMin: pickFilterNum(opt.price_min, options.priceMin, cfg.price_min),
    priceMax: pickFilterNum(opt.price_max, options.priceMax, cfg.price_max),
    turnoverMin: pickFilterNum(opt.turnover_min, options.turnoverMin, cfg.turnover_min),
    turnoverMax: pickFilterNum(opt.turnover_max, options.turnoverMax, cfg.turnover_max),
    sectorsExclude: Array.isArray(opt.sectors_exclude)
      ? opt.sectors_exclude
      : Array.isArray(options.sectorsExclude)
        ? options.sectorsExclude
        : cfg.sectors_exclude || [],
    minListedDays: pickFilterNum(opt.min_listed_days, options.minListedDays, rules.min_listed_days)
  };
}

function pickFilterNum(...candidates) {
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function applyScanFilters(rows, filters = {}) {
  let out = rows.filter((r) => !r.skipped);
  if (filters.priceMin != null) {
    out = out.filter((r) => Number.isFinite(r.close) && r.close >= filters.priceMin);
  }
  if (filters.priceMax != null) {
    out = out.filter((r) => Number.isFinite(r.close) && r.close > 0 && r.close <= filters.priceMax);
  }
  if (filters.turnoverMin != null) {
    out = out.filter((r) => Number.isFinite(r.indicators?.turnover) && r.indicators.turnover >= filters.turnoverMin);
  }
  if (filters.turnoverMax != null) {
    out = out.filter((r) => Number.isFinite(r.indicators?.turnover) && r.indicators.turnover <= filters.turnoverMax);
  }
  if (Array.isArray(filters.sectorsExclude) && filters.sectorsExclude.length) {
    const ex = new Set(filters.sectorsExclude.map((s) => String(s).toLowerCase()));
    out = out.filter((r) => !ex.has(String(r.sector || "").toLowerCase()));
  }
  if (filters.minListedDays != null) {
    out = out.filter(
      (r) => Number.isFinite(r.listed_trading_days) && r.listed_trading_days >= filters.minListedDays
    );
  }
  return out;
}

const SORT_FIELDS = new Set(["final_score", "rank_score", "recent_return_5d", "volume_ratio", "volatility", "mode_score"]);

function sortScanRows(rows, sortBy = "final_score") {
  const field = SORT_FIELDS.has(sortBy) ? sortBy : "final_score";
  return [...rows].sort((a, b) => {
    const av =
      field === "recent_return_5d" ? a.recent_return_5d :
      field === "volume_ratio" ? a.volume_ratio :
      field === "volatility" ? a.indicators?.volatility :
      a[field];
    const bv =
      field === "recent_return_5d" ? b.recent_return_5d :
      field === "volume_ratio" ? b.volume_ratio :
      field === "volatility" ? b.indicators?.volatility :
      b[field];
    if ((bv || 0) !== (av || 0)) return (bv || 0) - (av || 0);
    return (b.final_score || 0) - (a.final_score || 0);
  });
}

module.exports = {
  scoreRowForMode,
  modeScoreValue,
  scoreTechValuationComponent,
  deriveTechRatios,
  fetchValueFundamentals,
  fetchSymbolMeta,
  fetchSymbolMetaAsync,
  getSymbolMetaCached,
  isEastmoneyMetaSource,
  isTrustedMeta,
  prefetchValueFundamentals,
  prefetchSymbolMeta,
  resolveScanFilters,
  applyScanFilters,
  sortScanRows,
  SORT_FIELDS,
  getFundamentalsCacheConfig
};
