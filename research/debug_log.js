/**
 * Optional alpha-research debug telemetry. Silent unless DEBUG_ALPHA_RESEARCH=1
 * and ALPHA_RESEARCH_DEBUG_URL is set.
 */
function debugAlphaResearch(event) {
  if (process.env.DEBUG_ALPHA_RESEARCH !== "1") return;
  const url = process.env.ALPHA_RESEARCH_DEBUG_URL;
  if (!url || typeof url !== "string" || !url.trim()) return;

  try {
    const payload = {
      ...event,
      timestamp: event?.timestamp ?? Date.now()
    };
    fetch(url.trim(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).catch(() => {});
  } catch (_) {
    // swallow — must not affect research pipeline
  }
}

module.exports = {
  debugAlphaResearch
};
