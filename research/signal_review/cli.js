"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { validateInput } = require("./normalize");
const { buildReview } = require("./outcomes");
const { appendSignals } = require("./journal");

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[index + 1];
      if (next == null || next.startsWith("--")) args[key] = true;
      else {
        args[key] = next;
        index += 1;
      }
    } else args._.push(token);
  }
  return args;
}

function emit(payload, code) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  return code;
}

function fail(code, errors, extra = {}) {
  if (errors && errors.length) process.stderr.write(`${errors.join("\n")}\n`);
  return emit({
    status: code === 0 ? "ok" : "error",
    schema_version: "signal_review.review.v1",
    run_id: extra.run_id || null,
    as_of: extra.as_of || null,
    artifacts: extra.artifacts || [],
    quality: extra.quality || null,
    errors: errors || []
  }, code);
}

function readInput(file) {
  if (!file || !fs.existsSync(file)) {
    const error = new Error("input file is missing");
    error.exitCode = 2;
    throw error;
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    const wrapped = new Error(`input JSON is invalid: ${error.message}`);
    wrapped.exitCode = 2;
    throw wrapped;
  }
}

function pythonBin() {
  const candidates = [
    process.env.SIGNAL_REVIEW_PYTHON,
    path.join(__dirname, "..", "..", ".venv", "bin", "python3"),
    path.join(__dirname, "..", "..", "..", "..", "..", ".venv", "bin", "python3")
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || "python3";
}

function fileArtifact(file) {
  const data = fs.readFileSync(file);
  return {
    path: path.resolve(file),
    mime: file.endsWith(".png") ? "image/png" : file.endsWith(".svg") ? "image/svg+xml" : file.endsWith(".csv") ? "text/csv" : "application/json",
    sha256: crypto.createHash("sha256").update(data).digest("hex")
  };
}

function renderFigures(review, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const reviewPath = path.join(outDir, "review.v1.json");
  fs.writeFileSync(reviewPath, JSON.stringify(review, null, 2));
  const script = path.join(__dirname, "render.py");
  const result = spawnSync(pythonBin(), [script, reviewPath, outDir], {
    encoding: "utf8",
    env: { ...process.env, MPLCONFIGDIR: path.join(os.tmpdir(), "signal-review-mpl") }
  });
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) {
    const error = new Error(result.stderr || "renderer failed");
    error.exitCode = 4;
    throw error;
  }
  const artifacts = [fileArtifact(reviewPath)];
  for (const name of fs.readdirSync(outDir)) {
    if (name.endsWith(".png") || name.endsWith(".svg") || name.endsWith(".csv")) artifacts.push(fileArtifact(path.join(outDir, name)));
  }
  return artifacts;
}

function main(argv) {
  const args = parseArgs(argv);
  const command = args._[0];
  const runId = crypto.randomUUID();
  try {
    if (!["validate", "render", "batch"].includes(command)) return fail(2, ["command must be validate, render, or batch"], { run_id: runId });
    const input = readInput(args.input);
    if (command === "validate") {
      const validation = validateInput(input);
      if (!validation.ok) return fail(2, validation.errors, { run_id: runId, as_of: input.as_of });
      return emit({
        status: validation.tradable ? "ok" : "degraded",
        schema_version: "signal_review.review.v1",
        run_id: runId,
        as_of: input.as_of,
        artifacts: [],
        quality: { capture: validation.capture, tradable: validation.tradable },
        errors: validation.tradable ? [] : ["known_time is not evidenced; retrospective only"]
      }, 0);
    }
    const mode = args.mode === "as-known" ? "as-known" : "review";
    const built = buildReview(input, { mode, asOf: args["as-of"] || input.as_of, signalId: args.signal, runId });
    if (!built.ok) return fail(built.exitCode || 2, built.errors, { run_id: runId, as_of: args["as-of"] || input.as_of });
    if (command === "batch") {
      const session = args.session;
      if (!session) return fail(2, ["batch requires --session YYYY-MM-DD"], { run_id: runId });
      appendSignals(built.review.input, { capture: built.review.manifest.capture, tradable: built.review.manifest.tradable });
    } else if (args.journal === true || args.journal === "true") {
      appendSignals(built.review.input, { capture: built.review.manifest.capture, tradable: built.review.manifest.tradable });
    }
    if (!args.out) return fail(2, ["render and batch require --out"], { run_id: runId });
    const artifacts = renderFigures(built.review, args.out);
    const metricsPath = path.join(args.out, "metrics.csv");
    fs.writeFileSync(metricsPath, metricsCsv(built.review));
    artifacts.push(fileArtifact(metricsPath));
    return emit({
      status: built.review.quality.degraded || !built.review.quality.tradable_sample ? "degraded" : "ok",
      schema_version: "signal_review.review.v1",
      run_id: runId,
      as_of: built.review.as_of,
      artifacts,
      quality: built.review.quality,
      errors: built.review.quality.warnings || []
    }, 0);
  } catch (error) {
    return fail(error.exitCode || 4, [error.message], { run_id: runId });
  }
}

function metricsCsv(review) {
  const lines = ["signal_id,channel,p0,r1,r3,r5,mfe_5,mae_5,r5_status"];
  for (const row of review.outcomes || []) {
    lines.push([
      row.signal_id,
      row.channel,
      row.p0,
      row.r1 && row.r1.value,
      row.r3 && row.r3.value,
      row.r5 && row.r5.value,
      row.mfe_5,
      row.mae_5,
      row.r5 && row.r5.status
    ].join(","));
  }
  if ((review.outcomes || []).length === 0) lines.push("none,,,,,,,as_known_hidden");
  return `${lines.join("\n")}\n`;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { main };
