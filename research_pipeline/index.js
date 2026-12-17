/**
 * Research pipeline orchestration layer (blueprint Milestone 1).
 */
const artifactStore = require("./artifact_store");
const hypothesisRegistry = require("./hypothesis_registry");
const experimentRegistry = require("./experiment_registry");
const datasetSnapshot = require("./dataset_snapshot");
const promotionGate = require("./promotion_gate");
const pipelineRunner = require("./pipeline_runner");
const lifecycleManager = require("./lifecycle_manager");
const incubationTracker = require("./incubation_tracker");
const executionReview = require("./execution_review");
const decayMonitor = require("./decay_monitor");
const cliHelpers = require("./cli_helpers");
const evidenceContracts = require("./evidence_contracts");
const runCheckpoint = require("./run_checkpoint");
const decisionLedger = require("./decision_ledger");

module.exports = {
  ...artifactStore,
  ...hypothesisRegistry,
  ...experimentRegistry,
  ...datasetSnapshot,
  ...promotionGate,
  ...pipelineRunner,
  ...lifecycleManager,
  ...incubationTracker,
  ...executionReview,
  ...decayMonitor,
  ...cliHelpers,
  ...evidenceContracts,
  ...runCheckpoint,
  ...decisionLedger
};
