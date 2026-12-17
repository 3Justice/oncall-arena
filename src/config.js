import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const ROOT_DIR = path.resolve(__dirname, "..");

export function loadConfig(overrides = {}) {
  const env = process.env;
  return {
    rootDir: ROOT_DIR,
    dataDir: path.resolve(ROOT_DIR, "data"),
    publicDir: path.resolve(ROOT_DIR, "public"),
    contentDir: path.resolve(ROOT_DIR, "content"),
    configDir: path.resolve(ROOT_DIR, "config"),
    runtimeDir: path.resolve(ROOT_DIR, overrides.runtimeDir ?? env.ONCALL_RUNTIME_DIR ?? ".runtime"),
    dbPath: overrides.dbPath ?? path.resolve(ROOT_DIR, env.ONCALL_DB_PATH ?? "data/oncall-arena.db"),
    port: Number(overrides.port ?? env.PORT ?? 4318),
    host: overrides.host ?? env.HOST ?? "127.0.0.1",
    autoSeed: overrides.autoSeed ?? env.ONCALL_AUTO_SEED !== "0",
    monitorIntervalMs: Number(overrides.monitorIntervalMs ?? env.ONCALL_MONITOR_INTERVAL_MS ?? 4000),
    noiseIntervalHours: Number(overrides.noiseIntervalHours ?? env.ONCALL_NOISE_INTERVAL_HOURS ?? 24),
    disableMonitor: overrides.disableMonitor ?? env.ONCALL_DISABLE_MONITOR === "1",
    disableMcp: overrides.disableMcp ?? env.ONCALL_DISABLE_MCP === "1",
    provider: {
      mode: overrides.providerMode ?? env.ONCALL_PROVIDER ?? "rule",
      fastModel: overrides.fastModel ?? env.ONCALL_FAST_MODEL ?? "",
      deepModel: overrides.deepModel ?? env.ONCALL_DEEP_MODEL ?? "",
      baseUrl: (overrides.llmBaseUrl ?? env.ONCALL_LLM_BASE_URL ?? "http://127.0.0.1:11434/v1").replace(/\/$/, ""),
      apiKey: overrides.llmApiKey ?? env.ONCALL_LLM_API_KEY ?? "",
      inputCostPerM: Number(overrides.inputCostPerM ?? env.ONCALL_LLM_INPUT_COST_PER_M ?? 0),
      outputCostPerM: Number(overrides.outputCostPerM ?? env.ONCALL_LLM_OUTPUT_COST_PER_M ?? 0),
      webhookUrl: overrides.webhookUrl ?? env.ONCALL_AGENT_WEBHOOK_URL ?? "",
      webhookToken: overrides.webhookToken ?? env.ONCALL_AGENT_WEBHOOK_TOKEN ?? ""
    },
    mcpProtocolVersion: overrides.mcpProtocolVersion ?? env.ONCALL_MCP_PROTOCOL_VERSION ?? "2025-06-18"
  };
}

export const DEFAULT_SETTINGS = {
  dedupeWindowMinutes: 10,
  mergeWindowMinutes: 15,
  deepConcurrency: 2,
  maxDeepQueue: 8,
  noiseMinDays: 3,
  noiseMinOccurrences: 5,
  noiseHourTolerance: 1,
  noiseAutoSuppress: true,
  providerMode: "rule",
  fastModel: "",
  deepModel: "",
  openaiBaseUrl: "",
  webhookUrl: "",
  templateCriticalBypass: true
};
