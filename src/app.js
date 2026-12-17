import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { Database } from "./core/db.js";
import { DemoStateStore } from "./core/demo-state.js";
import { EventBus } from "./core/events.js";
import { KnowledgeStore } from "./core/knowledge.js";
import { McpManager } from "./core/mcp.js";
import { NoiseService } from "./core/noise.js";
import { PolicyEngine } from "./core/policy.js";
import { TemplateService } from "./core/templates.js";
import { loadTopology } from "./core/topology.js";
import { TraceRecorder } from "./core/trace.js";
import { ProviderRouter } from "./agents/provider-router.js";
import { AnalysisEngine } from "./services/analysis-engine.js";
import { AnalysisQueue } from "./services/analysis-queue.js";
import { CategoryDigestService } from "./services/category-digests.js";
import { DatasetService } from "./services/dataset.js";
import { DemoBootstrap } from "./services/demo-bootstrap.js";
import { DemoController } from "./services/demo-controller.js";
import { Evaluator } from "./services/evaluator.js";
import { ExperimentService } from "./services/experiment-runner.js";
import { Gateway } from "./services/gateway.js";
import { IncidentService } from "./services/incidents.js";
import { InvestigationPlanner } from "./services/investigation-planner.js";
import { NoiseScheduler } from "./services/noise-scheduler.js";
import { SystemMonitor } from "./services/system-monitor.js";

export async function createApp(overrides = {}) {
  const config = loadConfig(overrides);
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  fs.mkdirSync(config.runtimeDir, { recursive: true });

  const db = new Database(config.dbPath);
  const eventBus = new EventBus();
  const demoState = new DemoStateStore(config.runtimeDir);
  const topology = loadTopology(config.configDir);
  const knowledge = new KnowledgeStore(config.contentDir);
  const mcp = new McpManager({
    rootDir: config.rootDir,
    configDir: config.configDir,
    runtimeDir: config.runtimeDir,
    protocolVersion: config.mcpProtocolVersion,
    disabled: config.disableMcp
  });
  mcp.setScenarioProvider(() => {
    const state = demoState.get();
    return state.active ? state.scenarioId : null;
  });
  const templates = new TemplateService(db);
  const noise = new NoiseService(db, eventBus);
  const policy = new PolicyEngine();
  const trace = new TraceRecorder(db);
  const providers = new ProviderRouter({ config, db });
  const incidents = new IncidentService({ db, eventBus });
  const queue = new AnalysisQueue({ db, eventBus });
  const evaluator = new Evaluator({ db, trace, eventBus });
  const dataset = new DatasetService({ db, eventBus });
  const digests = new CategoryDigestService(db);
  const planner = new InvestigationPlanner({ db, trace, eventBus, incidents });
  const experiments = new ExperimentService({ db, eventBus });
  const engine = new AnalysisEngine({
    db,
    eventBus,
    trace,
    topology,
    knowledge,
    templates,
    mcp,
    providers,
    queue,
    evaluator,
    dataset,
    digests,
    incidents,
    planner
  });
  const gateway = new Gateway({
    db,
    eventBus,
    policy,
    templates,
    noise,
    queue,
    engine,
    incidents,
    demoState
  });
  const monitor = new SystemMonitor({ db, eventBus, demoState, config, topology });
  const scheduler = new NoiseScheduler({
    db,
    noise,
    eventBus,
    intervalHours: config.noiseIntervalHours
  });
  const demo = new DemoController({ gateway, demoState, queue, monitor, noise });

  let bootstrapResult = null;
  let recoveredIncidents = 0;
  let started = false;
  const app = {
    config,
    db,
    eventBus,
    demoState,
    topology,
    knowledge,
    mcp,
    templates,
    noise,
    policy,
    trace,
    providers,
    incidents,
    queue,
    evaluator,
    dataset,
    digests,
    planner,
    experiments,
    engine,
    gateway,
    monitor,
    scheduler,
    demo,
    get bootstrapResult() {
      return bootstrapResult;
    },
    get recoveredIncidents() {
      return recoveredIncidents;
    },
    async start() {
      if (started) return app;
      started = true;
      await mcp.start();
      if (config.autoSeed) {
        bootstrapResult = await new DemoBootstrap({ db, gateway, noise, demoState }).seedIfNeeded();
      } else if (Number(db.get("SELECT COUNT(*) AS count FROM alerts")?.count ?? 0) > 0) {
        noise.scan();
      }
      planner.backfillMissing();
      recoveredIncidents = await engine.recoverPending();
      if (!config.disableMonitor) monitor.start();
      scheduler.start();
      return app;
    },
    async close() {
      scheduler.close();
      monitor.close();
      await queue.close();
      eventBus.close();
      await mcp.close();
      db.close();
    }
  };
  return app;
}
