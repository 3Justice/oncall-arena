import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import {
  SERVICE_IDS,
  configDiffFor,
  deploysFor,
  logsFor,
  metricsFor,
  serviceHealth,
  tracesFor
} from "../demo/scenarios.js";
import { TopologyGraph } from "./topology.js";
import { parseJson } from "./utils.js";

class StdioMcpClient {
  constructor(serverConfig, options) {
    this.config = serverConfig;
    this.rootDir = options.rootDir;
    this.runtimeDir = options.runtimeDir ?? null;
    this.protocolVersion = options.protocolVersion;
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.nextId = 1;
    this.pending = new Map();
    this.process = null;
    this.stderr = "";
    this.connected = false;
    this.tools = [];
  }

  async start() {
    this.process = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.rootDir,
      env: {
        ...process.env,
        ...(this.runtimeDir ? { ONCALL_RUNTIME_DIR: this.runtimeDir } : {}),
        ...(this.config.env ?? {})
      },
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.process.stderr.on("data", (chunk) => {
      this.stderr = `${this.stderr}${chunk.toString()}`.slice(-4000);
    });

    const lines = readline.createInterface({ input: this.process.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(message.error.message || "MCP error"));
        else entry.resolve(message.result);
      }
    });

    this.process.on("exit", (code, signal) => {
      this.connected = false;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`MCP server exited (${code ?? signal})`));
      }
      this.pending.clear();
    });

    await this.request("initialize", {
      protocolVersion: this.protocolVersion,
      capabilities: {},
      clientInfo: { name: "oncallarena", version: "0.1.0" }
    });
    this.notify("notifications/initialized", {});
    const listed = await this.request("tools/list", {});
    this.tools = listed.tools ?? [];
    this.connected = true;
    return this;
  }

  request(method, params) {
    if (!this.process?.stdin?.writable) {
      return Promise.reject(new Error("MCP process is not writable"));
    }
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timeout: ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.process.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method, params) {
    if (!this.process?.stdin?.writable) return;
    this.process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async callTool(name, args) {
    return this.request("tools/call", { name, arguments: args ?? {} });
  }

  async close() {
    if (!this.process) return;
    this.process.stdin?.end();
    this.process.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.process?.kill("SIGKILL");
        resolve();
      }, 500);
      this.process.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.process = null;
    this.connected = false;
  }
}

class LocalObservabilityFallback {
  constructor(rootDir) {
    this.topology = new TopologyGraph(path.join(rootDir, "config", "topology.json"));
    this.scenarioProvider = () => null;
    this.tools = [
      { name: "get_neighbors", description: "Get upstream and downstream neighbors.", inputSchema: {} },
      { name: "query_metrics", description: "Query service metrics.", inputSchema: {} },
      { name: "search_logs", description: "Search service logs.", inputSchema: {} },
      { name: "get_traces", description: "Fetch service traces.", inputSchema: {} },
      { name: "recent_deploys", description: "List recent deploys.", inputSchema: {} },
      { name: "get_config_diff", description: "Get recent config diff.", inputSchema: {} },
      { name: "list_services", description: "List observed services.", inputSchema: {} }
    ];
  }

  setScenarioProvider(provider) {
    this.scenarioProvider = provider;
  }

  async callTool(name, args = {}) {
    const scenarioId = this.scenarioProvider();
    let data;
    switch (name) {
      case "get_neighbors": {
        const graph = this.topology.neighbors(args.service, args.depth ?? 2);
        data = {
          ...graph,
          focus_health: serviceHealth(args.service, scenarioId),
          nodes: graph.nodes.map((node) => ({
            ...node,
            observed_health: serviceHealth(node.id, scenarioId)
          }))
        };
        break;
      }
      case "query_metrics":
        data = metricsFor(args.service, scenarioId, args.window ?? "15m");
        break;
      case "search_logs": {
        const logs = logsFor(args.service, scenarioId, args);
        data = { service: args.service, count: logs.length, logs };
        break;
      }
      case "get_traces": {
        const traces = tracesFor(args.service, scenarioId, args);
        data = { service: args.service, count: traces.length, traces };
        break;
      }
      case "recent_deploys": {
        const deploys = deploysFor(args.service, scenarioId);
        data = { service: args.service, count: deploys.length, deploys };
        break;
      }
      case "get_config_diff":
        data = configDiffFor(args.service, scenarioId);
        break;
      case "list_services":
        data = {
          services: SERVICE_IDS.map((service) => ({
            service,
            health: serviceHealth(service, scenarioId),
            metrics: metricsFor(service, scenarioId).current
          }))
        };
        break;
      default:
        throw new Error(`Unknown fallback tool: ${name}`);
    }
    return {
      content: [{ type: "text", text: JSON.stringify(data) }],
      structuredContent: data,
      isError: false
    };
  }

  async close() {}
}

export class McpManager {
  constructor(options) {
    this.rootDir = options.rootDir;
    this.runtimeDir = options.runtimeDir ?? null;
    this.configDir = options.configDir;
    this.protocolVersion = options.protocolVersion;
    this.disabled = Boolean(options.disabled);
    this.clients = new Map();
    this.toolIndex = new Map();
    this.fallback = new LocalObservabilityFallback(options.rootDir);
    this.errors = [];
  }

  setScenarioProvider(provider) {
    this.fallback.setScenarioProvider(provider);
  }

  async start() {
    if (this.disabled) {
      await this.useFallback("MCP disabled by configuration");
      return;
    }
    const configPath = path.join(this.configDir, "mcp.json");
    let config = { servers: [] };
    try {
      config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch (error) {
      this.errors.push(`mcp.json: ${error.message}`);
    }

    for (const server of config.servers ?? []) {
      if (!server.enabled) continue;
      try {
        const client = new StdioMcpClient(server, {
          rootDir: this.rootDir,
          runtimeDir: this.runtimeDir,
          protocolVersion: this.protocolVersion
        });
        await client.start();
        this.clients.set(server.id, { config: server, client, transport: "stdio" });
      } catch (error) {
        this.errors.push(`${server.id}: ${error.message}`);
      }
    }

    if (!this.clients.size) {
      await this.useFallback("No MCP server connected; using in-process fallback");
      return;
    }
    this.rebuildToolIndex();
  }

  async useFallback(reason) {
    this.errors.push(reason);
    this.clients.clear();
    this.clients.set("observability", {
      config: { id: "observability", label: "Local Observability Fallback" },
      client: this.fallback,
      transport: "local-fallback"
    });
    this.rebuildToolIndex();
  }

  rebuildToolIndex() {
    this.toolIndex.clear();
    for (const [serverId, entry] of this.clients.entries()) {
      for (const tool of entry.client.tools ?? []) {
        const qualifiedName = `${serverId}.${tool.name}`;
        this.toolIndex.set(qualifiedName, {
          serverId,
          rawName: tool.name,
          qualifiedName,
          description: tool.description,
          inputSchema: tool.inputSchema ?? { type: "object", properties: {} }
        });
      }
    }
  }

  listTools() {
    return [...this.toolIndex.values()];
  }

  hasTool(name) {
    return this.toolIndex.has(name);
  }

  async callTool(name, args = {}) {
    const tool = this.toolIndex.get(name);
    if (!tool) throw new Error(`MCP tool not found: ${name}`);
    const entry = this.clients.get(tool.serverId);
    if (!entry) throw new Error(`MCP server not connected: ${tool.serverId}`);
    const started = performance.now();
    const result = await entry.client.callTool(tool.rawName, args);
    const durationMs = Math.round(performance.now() - started);
    let data = result.structuredContent;
    if (!data && result.content?.[0]?.type === "text") {
      data = parseJson(result.content[0].text, { text: result.content[0].text });
    }
    return {
      data: data ?? result,
      isError: Boolean(result.isError),
      durationMs,
      serverId: tool.serverId,
      rawName: tool.rawName
    };
  }

  status() {
    const toolsByServer = {};
    for (const tool of this.toolIndex.values()) {
      toolsByServer[tool.serverId] ??= [];
      toolsByServer[tool.serverId].push({
        name: tool.rawName,
        qualifiedName: tool.qualifiedName,
        description: tool.description,
        inputSchema: tool.inputSchema
      });
    }
    return {
      servers: [...this.clients.entries()].map(([id, entry]) => ({
        id,
        label: entry.config.label ?? id,
        transport: entry.transport,
        connected: entry.transport === "local-fallback" ? true : Boolean(entry.client.connected),
        toolCount: toolsByServer[id]?.length ?? 0,
        tools: toolsByServer[id] ?? []
      })),
      errors: this.errors,
      totalTools: this.toolIndex.size
    };
  }

  async close() {
    for (const entry of this.clients.values()) {
      await entry.client.close();
    }
    this.clients.clear();
    this.toolIndex.clear();
  }
}
