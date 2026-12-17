const config = require("./config.json");

const TECHNOLOGY_NAME_KEYWORDS = [
  "科技",
  "信息",
  "软件",
  "电子",
  "芯片",
  "半导体",
  "光电",
  "通信",
  "网络",
  "数字",
  "智能",
  "计算机",
  "数据",
  "tech",
  "software",
  "semiconductor",
  "electronics"
];

const TECH_CATEGORIES = [
  {
    id: "semiconductor",
    keywords: ["半导体", "芯片", "集成电路", "晶圆", "光刻", "中芯", "国微", "华创", "微电子"]
  },
  {
    id: "software",
    keywords: ["软件", "云服务", "saas", "大数据", "ai", "人工智能", "讯飞", "信息"]
  },
  {
    id: "new_energy",
    keywords: ["锂电池", "锂电", "锂能", "光伏", "储能", "新能源", "宁德"]
  },
  {
    id: "biotech",
    keywords: ["生物医药", "创新药", "基因", "cxo", "药业", "生物"]
  },
  {
    id: "hardware",
    keywords: ["电子", "通信设备", "智能硬件", "消费电子", "通信", "光电"]
  }
];

function resolveTechMode(configOverride) {
  const base = (configOverride && configOverride.scanner && configOverride.scanner.tech_mode) ||
    (config.scanner && config.scanner.tech_mode) ||
    {};
  const scanOverride = (configOverride && configOverride.techMode) || {};
  const enabledRaw = scanOverride.enabled !== undefined ? scanOverride.enabled : base.enabled;
  const enabled = enabledRaw === true;
  const pick = (key, fallback) => {
    if (scanOverride[key] !== undefined && Number.isFinite(Number(scanOverride[key]))) {
      return Number(scanOverride[key]);
    }
    if (base[key] !== undefined && Number.isFinite(Number(base[key]))) {
      return Number(base[key]);
    }
    return fallback;
  };
  return {
    enabled,
    atr_threshold: pick("atr_threshold", 0.015),
    min_cap: pick("min_cap", 1_000_000_000),
    sentiment_boost: pick("sentiment_boost", 1.5),
    volatility_penalty_factor: pick("volatility_penalty_factor", 0.5)
  };
}

function isTechSectorItem(item) {
  const sector = String(item?.sector || "").toLowerCase();
  const name = String(item?.name || "").toLowerCase();
  return (
    ["technology", "semiconductor", "software", "electronics", "chip", "ai"].includes(sector) ||
    TECHNOLOGY_NAME_KEYWORDS.some((keyword) => name.includes(keyword.toLowerCase()))
  );
}

function classifyTechStock(item) {
  const name = String(item?.name || "").toLowerCase();
  if (!name) {
    return { is_tech: false, tech_category: null, matched_keyword: null };
  }

  for (const category of TECH_CATEGORIES) {
    for (const keyword of category.keywords) {
      if (name.includes(String(keyword).toLowerCase())) {
        return {
          is_tech: true,
          tech_category: category.id,
          matched_keyword: keyword
        };
      }
    }
  }

  if (isTechSectorItem(item)) {
    return { is_tech: true, tech_category: "hardware", matched_keyword: null };
  }

  return { is_tech: false, tech_category: null, matched_keyword: null };
}

function isTechStock(item, techMode = resolveTechMode()) {
  if (!techMode.enabled) return false;
  return classifyTechStock(item).is_tech;
}

function resolveEffectiveMinAtrPct(item, options = {}) {
  const techMode = resolveTechMode(options.configOverride);
  const defaultMin = Number(
    options.minAtrPct ??
      options.min_atr_pct ??
      options.configOverride?.scanner?.min_atr_pct ??
      config.scanner?.min_atr_pct ??
      0.008
  );
  if (techMode.enabled && isTechStock(item, techMode)) {
    return techMode.atr_threshold;
  }
  return defaultMin;
}

function resolveEffectiveMinCap(item, cfgMinCap, techMode = resolveTechMode()) {
  if (techMode.enabled && isTechStock(item, techMode)) {
    return techMode.min_cap;
  }
  return cfgMinCap;
}

module.exports = {
  TECHNOLOGY_NAME_KEYWORDS,
  TECH_CATEGORIES,
  resolveTechMode,
  isTechSectorItem,
  classifyTechStock,
  isTechStock,
  resolveEffectiveMinAtrPct,
  resolveEffectiveMinCap
};
