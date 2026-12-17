function median(values) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function averageRanks(values) {
  const ranked = values
    .map((value, index) => ({ value, index }))
    .filter((row) => Number.isFinite(row.value))
    .sort((a, b) => a.value - b.value);
  const result = new Array(values.length).fill(null);
  for (let i = 0; i < ranked.length; ) {
    let end = i + 1;
    while (end < ranked.length && ranked[end].value === ranked[i].value) end += 1;
    const rank = (i + 1 + end) / 2;
    for (let j = i; j < end; j += 1) result[ranked[j].index] = rank;
    i = end;
  }
  return result;
}

function percentileRanks(values) {
  const ranks = averageRanks(values);
  const count = ranks.filter(Number.isFinite).length;
  if (count <= 1) return ranks.map((rank) => (Number.isFinite(rank) ? 0.5 : null));
  return ranks.map((rank) => (Number.isFinite(rank) ? (rank - 1) / (count - 1) : null));
}

function buildCrossSectionalDataset(symbolMatrices, options = {}) {
  const minimumCrossSection = Math.max(2, Number(options.minimum_cross_section ?? 20));
  const labelName = String(options.label_name || "future_return_5d");
  const topQuantileFraction = Math.min(
    0.5,
    Math.max(0.02, Number(options.top_quantile_fraction ?? 0.2))
  );
  const startDate = options.start_date ? String(options.start_date) : null;
  const endDate = options.end_date ? String(options.end_date) : null;
  const featureNames = Array.isArray(options.feature_names)
    ? options.feature_names.slice()
    : symbolMatrices?.[0]?.matrix?.training_feature_names?.slice() || [];
  const byDate = new Map();
  const industryResolver =
    typeof options.industry_resolver === "function" ? options.industry_resolver : null;
  const universeSnapshots = Array.isArray(options.universe_snapshots)
    ? options.universe_snapshots.slice().sort((a, b) =>
        String(a.effective_from || a.as_of).localeCompare(String(b.effective_from || b.as_of))
      )
    : null;
  const membershipCache = new Map();
  const membersForDate = (date) => {
    if (!universeSnapshots) return null;
    if (membershipCache.has(date)) return membershipCache.get(date);
    let resolved = null;
    for (const snapshot of universeSnapshots) {
      const effective = String(snapshot.effective_from || snapshot.as_of || "");
      if (effective <= date) resolved = snapshot;
      else break;
    }
    const members = new Set(
      (resolved?.members || []).map((row) => String(row?.symbol || row).trim().toUpperCase())
    );
    membershipCache.set(date, members);
    return members;
  };

  for (const item of symbolMatrices || []) {
    const symbol = String(item?.symbol || "").trim().toUpperCase();
    const rows = item?.matrix?.rows || [];
    for (const row of rows) {
      if (!row?.date || !Number.isFinite(row[labelName])) continue;
      if (startDate && row.date < startDate) continue;
      if (endDate && row.date > endDate) continue;
      const activeMembers = membersForDate(row.date);
      if (activeMembers && !activeMembers.has(symbol)) continue;
      if (!byDate.has(row.date)) byDate.set(row.date, []);
      byDate.get(row.date).push({
        symbol,
        industry: industryResolver ? industryResolver(symbol, row.date) : item.industry || null,
        source_row: row
      });
    }
  }

  const rows = [];
  const skippedDates = [];
  for (const [date, crossSection] of [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (crossSection.length < minimumCrossSection) {
      skippedDates.push({ date, reason: "insufficient_cross_section", count: crossSection.length });
      continue;
    }
    const marketMedian = median(crossSection.map((item) => item.source_row[labelName]));
    const industryMedians = new Map();
    for (const industry of new Set(crossSection.map((item) => item.industry).filter(Boolean))) {
      industryMedians.set(
        industry,
        median(
          crossSection
            .filter((item) => item.industry === industry)
            .map((item) => item.source_row[labelName])
        )
      );
    }
    const featureRanks = Object.fromEntries(
      featureNames.map((feature) => [
        feature,
        percentileRanks(crossSection.map((item) => item.source_row[feature]))
      ])
    );
    const excessValues = crossSection.map((item) => {
      const benchmark =
        options.industry_neutral === true && industryMedians.has(item.industry)
          ? industryMedians.get(item.industry)
          : marketMedian;
      return item.source_row[labelName] - benchmark;
    });
    const excessRanks = percentileRanks(excessValues);
    const regimeAverages = {
      bull: median(crossSection.map((item) => item.source_row.bull_prob)),
      sideways: median(crossSection.map((item) => item.source_row.sideways_prob)),
      high_vol: median(crossSection.map((item) => item.source_row.high_vol_prob))
    };
    const regimeLabel = Object.entries(regimeAverages)
      .filter(([, value]) => Number.isFinite(value))
      .sort((a, b) => b[1] - a[1])[0]?.[0] || "unknown";

    crossSection.forEach((item, index) => {
      const rankedFeatures = {};
      for (const feature of featureNames) rankedFeatures[`${feature}_cs_rank`] = featureRanks[feature][index];
      rows.push({
        date,
        symbol: item.symbol,
        industry: item.industry,
        ...rankedFeatures,
        future_return_5d: item.source_row[labelName],
        future_excess_return_5d: excessValues[index],
        future_excess_rank_5d: excessRanks[index],
        future_top_quantile_5d:
          Number.isFinite(excessRanks[index]) && excessRanks[index] >= 1 - topQuantileFraction ? 1 : 0,
        regime: regimeLabel,
        cross_section_size: crossSection.length
      });
    });
  }

  return {
    schema: "ml_cross_sectional_dataset.v1",
    usable: rows.length > 0,
    label_name: "future_excess_return_5d",
    rank_label_name: "future_excess_rank_5d",
    classification_label_name: "future_top_quantile_5d",
    available_labels: [
      "future_excess_return_5d",
      "future_excess_rank_5d",
      "future_top_quantile_5d"
    ],
    top_quantile_fraction: topQuantileFraction,
    source_label_name: labelName,
    feature_names: featureNames.map((feature) => `${feature}_cs_rank`),
    normalization: "same_date_cross_sectional_percentile_rank",
    benchmark: options.industry_neutral === true ? "same_date_industry_median" : "same_date_market_median",
    point_in_time_required: true,
    universe_snapshot_count: universeSnapshots?.length || 0,
    training_start_date: startDate,
    training_end_date: endDate,
    minimum_cross_section: minimumCrossSection,
    date_count: new Set(rows.map((row) => row.date)).size,
    row_count: rows.length,
    skipped_dates: skippedDates,
    rows
  };
}

module.exports = { median, averageRanks, percentileRanks, buildCrossSectionalDataset };
