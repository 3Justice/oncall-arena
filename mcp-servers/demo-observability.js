#!/usr/bin/env node
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { DemoStateStore } from "../src/core/demo-state.js";
import { loadTopology } from "../src/core/topology.js";
import {
  SERVICE_IDS,
  configDiffFor,
  deploysFor,
  logsFor,
  metricsFor,
  serviceHealth,
  tracesFor
} from "../src/demo/scenarios.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const topology = loadTopology(path.join(rootDir, "config"));
const demoState = new DemoStateStore(process.env.ONCALL_RUNTIME_DIR ?? path.join(rootDir, ".runtime"));

const TOOLS = [
  {
    name: "get_neighbors",
    description: "Get upstream callers and downstream dependencies around a service.",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string" },
        depth: { type: "integer", minimum: 1, maximum: 3, default: 2 }
      },
      required: ["service"]
    }
  },
  {
    name: "query_metrics",
    description: "Query latency, error rate, resource and queue metrics for a service.",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string" },
        window: { type: "string", default: "15m" }
      },
      required: ["service"]
    }
  },
  {
    name: "search_logs",
    description: "Search recent service logs by level and text.",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string" },
        level: { type: "string" },
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 }
      },
      required: ["service"]
    }
  },
  {
    name: "get_traces",
    description: "Fetch recent request traces for a service.",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string" },
        minDurationMs: { type: "number", default: 0 },
        limit: { type: "integer", minimum: 1, maximum: 10, default: 5 }
      },
      required: ["service"]
    }
  },
  {
    name: "recent_deploys",
    description: "List recent deployments for a service.",
    inputSchema: {
      type: "object",
      properties: { service: { type: "string" } },
      required: ["service"]
    }
  },
  {
    name: "get_config_diff",
    description: "Inspect recent configuration changes for a service.",
    inputSchema: {
      type: "object",
      properties: { service: { type: "string" } },
      required: ["service"]
    }
  },
  {
    name: "list_services",
    description: "List services with their current observed health.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  }
];

function currentScenario() {
  const state = demoState.get();
  return state.active ? state.scenarioId : null;
}

function requireService(service) {
  if (!SERVICE_IDS.includes(service)) {
    throw new Error(`Unknown service: ${service}`);
  }
}

function runTool(name, args = {}) {
  const scenarioId = currentScenario();
  switch (name) {
    case "get_neighbors": {
      requireService(args.service);
      const graph = topology.neighbors(args.service, args.depth ?? 2);
      return {
        ...graph,
        focus_health: serviceHealth(args.service, scenarioId),
        nodes: graph.nodes.map((node) => ({
          ...node,
          observed_health: serviceHealth(node.id, scenarioId)
        }))
      };
    }
    case "query_metrics": {
      requireService(args.service);
      return metricsFor(args.service, scenarioId, args.window ?? "15m");
    }
    case "search_logs": {
      requireService(args.service);
      const logs = logsFor(args.service, scenarioId, args);
      return { service: args.service, count: logs.length, logs };
    }
    case "get_traces": {
      requireService(args.service);
      const traces = tracesFor(args.service, scenarioId, args);
      return { service: args.service, count: traces.length, traces };
    }
    case "recent_deploys": {
      requireService(args.service);
      const deploys = deploysFor(args.service, scenarioId);
      return { service: args.service, count: deploys.length, deploys };
    }
    case "get_config_diff": {
      requireService(args.service);
      return configDiffFor(args.service, scenarioId);
    }
    case "list_services":
      return {
        services: SERVICE_IDS.map((service) => ({
          service,
          health: serviceHealth(service, scenarioId),
          metrics: metricsFor(service, scenarioId).current
        }))
      };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function handleRequest(message) {
  if (!message || message.jsonrpc !== "2.0") {
    return { jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
  }

  if (message.method?.startsWith("notifications/")) {
    return null;
  }

  try {
    let result;
    switch (message.method) {
      case "initialize":
        result = {
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "oncallarena-demo-observability", version: "0.1.0" }
        };
        break;
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: TOOLS };
        break;
      case "tools/call": {
        const toolName = message.params?.name;
        if (!TOOLS.some((tool) => tool.name === toolName)) {
          throw new Error(`Tool not found: ${toolName}`);
        }
        const data = runTool(toolName, message.params?.arguments ?? {});
        result = {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
          isError: false
        };
        break;
      }
      default:
        return {
          jsonrpc: "2.0",
          id: message.id ?? null,
          error: { code: -32601, message: `Method not found: ${message.method}` }
        };
    }
    return { jsonrpc: "2.0", id: message.id, result };
  } catch (error) {
    if (message.method === "tools/call") {
      return {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          content: [{ type: "text", text: error.message }],
          isError: true
        }
      };
    }
    return {
      jsonrpc: "2.0",
      id: message.id ?? null,
      error: { code: -32603, message: error.message }
    };
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  const response = handleRequest(message);
  if (response) send(response);
});

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
