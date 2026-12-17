"use strict";

const fs = require("fs");
const path = require("path");
const { sha256 } = require("./manifest");
const { sessionOf } = require("./normalize");

function journalRoot(root) {
  return root || path.join(__dirname, "..", "..", "data", "signal_review_journal");
}

function withLock(root, fn) {
  fs.mkdirSync(root, { recursive: true });
  const lockDir = path.join(root, ".lock");
  const started = Date.now();
  while (true) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (Date.now() - started > 5000) {
        const busy = new Error("signal review journal lock is held");
        busy.exitCode = 5;
        throw busy;
      }
      const until = Date.now() + 25;
      while (Date.now() < until) { /* brief wait */ }
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

function readIndex(root) {
  const file = path.join(root, "index.json");
  if (!fs.existsSync(file)) return { signals: {} };
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, file);
}

function signalHash(signal, capture) {
  return sha256({
    signal_id: signal.signal_id,
    symbol: signal.symbol,
    channel: signal.channel,
    kind: signal.kind,
    event_time: signal.event_time,
    known_time: signal.known_time,
    data_cutoff: signal.data_cutoff,
    model_version: signal.model_version,
    score: signal.score,
    zone_id: signal.zone_id,
    capture
  });
}

function appendSignals(input, meta, rootDir) {
  const root = journalRoot(rootDir);
  return withLock(root, () => {
    const index = readIndex(root);
    const appended = [];
    const unchanged = [];
    const now = new Date().toISOString();
    for (const zone of input.zones || []) {
      const zoneKey = `zone:${zone.zone_id}:${zone.known_time}`;
      const contentHash = sha256({
        zone_id: zone.zone_id,
        lower: zone.lower,
        upper: zone.upper,
        known_time: zone.known_time,
        invalidated_at: zone.invalidated_at
      });
      const previous = index.signals[zoneKey];
      if (previous && previous.content_hash === contentHash) {
        unchanged.push(zoneKey);
      } else {
        const session = sessionOf(zone.known_time) || "undated";
        const record = {
          record_type: "zone",
          record_id: sha256(`${zoneKey}|${contentHash}|${previous ? previous.record_id : "origin"}`),
          signal_id: zoneKey,
          content_hash: contentHash,
          supersedes_id: previous ? previous.record_id : null,
          first_recorded_at: previous ? previous.first_recorded_at : now,
          recorded_at: now,
          session,
          capture: meta.capture,
          zone
        };
        fs.appendFileSync(path.join(root, `${session}.jsonl`), `${JSON.stringify(record)}\n`);
        index.signals[zoneKey] = {
          record_id: record.record_id,
          content_hash: contentHash,
          file: `${session}.jsonl`,
          first_recorded_at: record.first_recorded_at,
          supersedes_id: record.supersedes_id
        };
        appended.push(record.record_id);
      }
    }
    for (const signal of input.signals || []) {
      const contentHash = signalHash(signal, meta.capture);
      const previous = index.signals[signal.signal_id];
      if (previous && previous.content_hash === contentHash) {
        unchanged.push(signal.signal_id);
        continue;
      }
      const session = sessionOf(signal.known_time) || "undated";
      const record = {
        record_id: sha256(`${signal.signal_id}|${contentHash}|${previous ? previous.record_id : "origin"}`),
        signal_id: signal.signal_id,
        content_hash: contentHash,
        supersedes_id: previous ? previous.record_id : null,
        first_recorded_at: previous ? previous.first_recorded_at : now,
        recorded_at: now,
        session,
        capture: meta.capture,
        tradable: meta.tradable === true,
        signal
      };
      const file = path.join(root, `${session}.jsonl`);
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
      index.signals[signal.signal_id] = {
        record_id: record.record_id,
        content_hash: contentHash,
        file: path.basename(file),
        first_recorded_at: record.first_recorded_at,
        supersedes_id: record.supersedes_id
      };
      appended.push(record.record_id);
    }
    writeAtomic(path.join(root, "index.json"), JSON.stringify(index, null, 2));
    return { appended, unchanged, root };
  });
}

function readSession(rootDir, session) {
  const file = path.join(journalRoot(rootDir), `${session}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

module.exports = { appendSignals, readSession, journalRoot, signalHash };
