import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { round } from "../core/utils.js";

class HttpError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8"
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'"
};

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...headers
  });
  res.end(body);
}

function sendText(res, status, body, contentType, headers = {}) {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...headers
  });
  res.end(body);
}

async function readJson(req, limitBytes = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw new HttpError(413, "Request body too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
}

function publicSettingKeys() {
  return [
    "dedupeWindowMinutes",
    "mergeWindowMinutes",
    "deepConcurrency",
    "maxDeepQueue",
    "noiseMinDays",
    "noiseMinOccurrences",
    "noiseHourTolerance",
    "noiseAutoSuppress",
    "providerMode",
    "fastModel",
    "deepModel",
    "openaiBaseUrl",
    "webhookUrl",
    "templateCriticalBypass"
  ];
}

function publicSettings(db) {
  const all = db.getSettings();
  return Object.fromEntries(publicSettingKeys().map((key) => [key, all[key]]));
}

function validateUrlOrEmpty(value, field) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error();
    return raw.replace(/\/$/, "");
  } catch {
    throw new HttpError(400, `${field} must be an http(s) URL or empty`);
  }
}

function applySettingsPatch(db, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new HttpError(400, "Settings payload must be an object");
  }
  const next = {};
  const numeric = {
    dedupeWindowMinutes: [1, 1440],
    mergeWindowMinutes: [1, 1440],
    deepConcurrency: [1, 8],
    maxDeepQueue: [0, 100],
    noiseMinDays: [1, 14],
    noiseMinOccurrences: [1, 10000],
    noiseHourTolerance: [0, 3]
  };
  for (const [key, [min, max]] of Object.entries(numeric)) {
    if (!(key in patch)) continue;
    const value = Number(patch[key]);
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new HttpError(400, `${key} must be between ${min} and ${max}`);
    }
    next[key] = Math.round(value);
  }
  for (const key of ["noiseAutoSuppress", "templateCriticalBypass"]) {
    if (key in patch) next[key] = Boolean(patch[key]);
  }
  if ("providerMode" in patch) {
    if (!["rule", "openai", "webhook"].includes(patch.providerMode)) {
      throw new HttpError(400, "providerMode must be rule, openai, or webhook");
    }
    next.providerMode = patch.providerMode;
  }
  for (const key of ["fastModel", "deepModel"]) {
    if (key in patch) next[key] = String(patch[key] ?? "").trim().slice(0, 160);
  }
  for (const key of ["openaiBaseUrl", "webhookUrl"]) {
    if (key in patch) next[key] = validateUrlOrEmpty(patch[key], key);
  }
  if (!Object.keys(next).length) throw new HttpError(400, "No valid settings fields provided");
  for (const [key, value] of Object.entries(next)) db.setSetting(key, value);
  return next;
}

function compactIngestResult(result) {
  return {
    accepted: result.accepted,
    created: result.created,
    deduped: result.deduped,
    merged: result.merged,
    escalated: result.escalated ?? false,
    action: result.action,
    tier: result.tier,
    incidentId: result.incidentId
  };
}

function buildOverview(app) {
  const { db, queue, evaluator, incidents, digests, providers, templates, noise } = app;
  const queueStats = queue.stats();
  const activeIncidents = incidents.list({ status: "queued,investigating", limit: 20 }).incidents;
  const recentIncidents = incidents.list({ limit: 8 }).incidents;
  const tierRows = db.all("SELECT tier, COUNT(*) AS count FROM incidents GROUP BY tier");
  const tierCounts = { L1: 0, L2: 0, L3: 0 };
  for (const row of tierRows) tierCounts[row.tier] = row.count;
  const statusRows = db.all("SELECT status, COUNT(*) AS count FROM incidents GROUP BY status");
  const statusCounts = { queued: 0, investigating: 0, completed: 0 };
  for (const row of statusRows) statusCounts[row.status] = row.count;
  const totalIncidents = Object.values(statusCounts).reduce((sum, value) => sum + value, 0);
  const processedAlerts = db.get(
    "SELECT COUNT(*) AS count FROM alerts WHERE processing_action != 'historical_noise_seed'"
  )?.count ?? 0;
  const counts = db.get(
    `SELECT COALESCE(SUM(duplicate_count), 0) AS duplicates,
            COALESCE(SUM(merged_count), 0) AS merges,
            COALESCE(SUM(alert_count), 0) AS alerts
     FROM incidents`
  );
  const duplicates = Number(counts?.duplicates ?? 0);
  const merges = Number(counts?.merges ?? 0);
  const reduced = duplicates + merges;
  const reductionRate = processedAlerts ? round((reduced / processedAlerts) * 100, 1) : 0;
  const completedIncidents = statusCounts.completed ?? 0;
  const automationRate = totalIncidents ? round((completedIncidents / totalIncidents) * 100, 1) : 0;
  const evalOverview = evaluator.overview();
  const system = app.monitor.getState(24);
  const templateList = templates.list();
  return {
    generatedAt: new Date().toISOString(),
    kpis: {
      activeIncidents: activeIncidents.length,
      totalIncidents,
      completedIncidents,
      deepSessions: tierCounts.L3,
      reductionRate,
      automationRate,
      avgEval: evalOverview.summary.overall,
      queueActive: queueStats.active,
      queuePending: queueStats.pending,
      queueConcurrency: queueStats.concurrency,
      queueMax: queueStats.maxQueue
    },
    gateway: {
      processedAlerts,
      rawIncidentAlerts: Number(counts?.alerts ?? 0),
      duplicates,
      merges,
      reduced,
      reductionRate,
      tiers: tierCounts,
      statuses: statusCounts,
      automationRate,
      deepSessions: tierCounts.L3,
      llmSessions: (tierCounts.L2 ?? 0) + (tierCounts.L3 ?? 0)
    },
    queue: queueStats,
    evaluation: evalOverview.summary,
    system,
    topology: app.topology.list(),
    activeIncidents,
    recentIncidents,
    categoryDigests: digests.list(),
    templates: {
      total: templateList.length,
      enabled: templateList.filter((template) => template.enabled).length,
      totalHits: templateList.reduce((sum, template) => sum + template.hitCount, 0)
    },
    noise: {
      count: noise.list().length,
      lastScanAt: db.getSetting("noiseLastScanAt", null),
      autoSuppress: db.getSetting("noiseAutoSuppress", true)
    },
    provider: providers.status(),
    presets: app.demo.presets(),
    scenarios: app.demo.presets().filter((preset) => preset.kind === "scenario"),
    events: app.eventBus.recent(12),
    seeded: app.bootstrapResult
  };
}

function serveStatic(req, res, app, pathname) {
  const publicDir = app.config.publicDir;
  const relative = pathname === "/" ? "/index.html" : pathname;
  let decoded;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    throw new HttpError(400, "Invalid path");
  }
  const filePath = path.resolve(publicDir, `.${decoded}`);
  if (!(filePath === publicDir || filePath.startsWith(`${publicDir}${path.sep}`))) {
    throw new HttpError(403, "Forbidden");
  }
  let target = filePath;
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    if (path.extname(decoded)) throw new HttpError(404, "Asset not found");
    target = path.join(publicDir, "index.html");
  }
  if (!fs.existsSync(target)) throw new HttpError(404, "Frontend not built");
  const stat = fs.statSync(target);
  const contentType = MIME_TYPES[path.extname(target).toLowerCase()] ?? "application/octet-stream";
  const headers = {
    ...SECURITY_HEADERS,
    "Content-Type": contentType,
    "Content-Length": stat.size,
    "Cache-Control": "no-cache"
  };
  res.writeHead(200, headers);
  if (req.method === "HEAD") res.end();
  else fs.createReadStream(target).pipe(res);
}

export function createHttpServer(app) {
  return http.createServer(async (req, res) => {
    const started = performance.now();
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = url.pathname;

    try {
      if (method === "OPTIONS" && pathname.startsWith("/api/")) {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,POST,PATCH,OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization"
        });
        res.end();
        return;
      }

      if (method === "GET" && pathname === "/api/events") {
        app.eventBus.subscribe(req, res);
        return;
      }

      if (pathname === "/api/health" && method === "GET") {
        sendJson(res, 200, {
          ok: true,
          service: "oncall-arena",
          version: "0.1.0",
          uptimeSec: Math.round(process.uptime()),
          mcpConnected: app.mcp.status().servers.some((server) => server.connected),
          queue: app.queue.stats()
        });
        return;
      }

      if (pathname === "/api/overview" && method === "GET") {
        sendJson(res, 200, buildOverview(app));
        return;
      }

      if (pathname === "/api/ingest/alerts" && method === "POST") {
        const body = await readJson(req);
        const waitForDeep = Boolean(body.sync ?? body.waitForDeep ?? false);
        if (Array.isArray(body)) {
          const summary = await app.gateway.ingestMany(body, { waitForDeep });
          sendJson(res, 202, {
            ...summary,
            results: summary.results.map(compactIngestResult)
          });
          return;
        }
        if (Array.isArray(body.alerts)) {
          if (!body.alerts.length) throw new HttpError(400, "alerts must not be empty");
          const summary = await app.gateway.ingestMany(body.alerts, { waitForDeep });
          sendJson(res, 202, {
            ...summary,
            results: summary.results.map(compactIngestResult)
          });
          return;
        }
        const alert = body.alert ?? body;
        if (!alert || typeof alert !== "object" || (!alert.alertname && !alert.name)) {
          throw new HttpError(400, "Alert payload must include alertname");
        }
        const result = await app.gateway.ingestAlert(alert, {
          waitForDeep,
          scenarioId: body.scenarioId ?? null
        });
        sendJson(res, 202, {
          result: compactIngestResult(result),
          incident: app.incidents.get(result.incidentId)
        });
        return;
      }

      if (pathname === "/api/demo/inject" && method === "POST") {
        const body = await readJson(req);
        if (!body.preset) throw new HttpError(400, "preset is required");
        const valid = app.demo.presets().some((preset) => preset.id === body.preset || (body.preset === "l1-noise" && preset.id === "synthetic-noise") || (body.preset === "l2" && preset.id === "l2-medium"));
        if (!valid) throw new HttpError(400, `Unknown preset: ${body.preset}`);
        const result = await app.demo.inject(body.preset, {
          count: body.count,
          waitForDeep: Boolean(body.waitForDeep)
        });
        sendJson(res, 202, result);
        return;
      }

      if (pathname === "/api/demo/reset" && method === "POST") {
        sendJson(res, 200, app.demo.reset());
        return;
      }

      if (pathname === "/api/incidents" && method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? 100);
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const result = app.incidents.list({
          status: url.searchParams.get("status") || undefined,
          tier: url.searchParams.get("tier") || undefined,
          category: url.searchParams.get("category") || undefined,
          service: url.searchParams.get("service") || undefined,
          q: url.searchParams.get("q") || undefined,
          limit,
          offset
        });
        sendJson(res, 200, result);
        return;
      }

      const incidentMatch = pathname.match(/^\/api\/incidents\/([^/]+)$/);
      if (incidentMatch && method === "GET") {
        const incident = app.incidents.get(decodeURIComponent(incidentMatch[1]));
        if (!incident) throw new HttpError(404, "Incident not found");
        sendJson(res, 200, incident);
        return;
      }

      const feedbackMatch = pathname.match(/^\/api\/incidents\/([^/]+)\/feedback$/);
      if (feedbackMatch && method === "POST") {
        const id = decodeURIComponent(feedbackMatch[1]);
        const incident = app.incidents.get(id);
        if (!incident) throw new HttpError(404, "Incident not found");
        const body = await readJson(req);
        const verdict = body.verdict;
        if (verdict && !["correct", "incorrect", "unknown"].includes(verdict)) {
          throw new HttpError(400, "verdict must be correct, incorrect, or unknown");
        }
        const updated = app.dataset.submitFeedback(id, {
          verdict,
          expectedRootCause: body.expectedRootCause ?? body.expectedRootCauseText,
          notes: body.notes
        });
        sendJson(res, 200, {
          ok: true,
          datasetCase: { id: updated.id, verdict: updated.verdict, split: updated.split, notes: updated.notes }
        });
        return;
      }

      if (pathname === "/api/noise" && method === "GET") {
        sendJson(res, 200, {
          findings: app.noise.list(),
          lastScanAt: app.db.getSetting("noiseLastScanAt", null)
        });
        return;
      }
      if (pathname === "/api/noise/scan" && method === "POST") {
        const findings = app.scheduler.scanNow();
        sendJson(res, 200, { ok: true, findings, lastScanAt: app.db.getSetting("noiseLastScanAt", null) });
        return;
      }
      const noiseMatch = pathname.match(/^\/api\/noise\/([^/]+)$/);
      if (noiseMatch && method === "PATCH") {
        const body = await readJson(req);
        if (!["candidate", "acknowledged", "dismissed"].includes(body.status)) {
          throw new HttpError(400, "status must be candidate, acknowledged, or dismissed");
        }
        const updated = app.noise.setStatus(decodeURIComponent(noiseMatch[1]), body.status);
        app.eventBus.emit("noise.updated", { id: decodeURIComponent(noiseMatch[1]), status: body.status });
        sendJson(res, 200, { ok: true, finding: updated });
        return;
      }

      if (pathname === "/api/templates" && method === "GET") {
        sendJson(res, 200, { templates: app.templates.list() });
        return;
      }
      if (pathname === "/api/templates" && method === "POST") {
        const body = await readJson(req);
        if (!body.name || !body.responseBody) throw new HttpError(400, "name and responseBody are required");
        const template = app.templates.create({
          name: String(body.name).slice(0, 120),
          description: String(body.description ?? "").slice(0, 400),
          match: body.match,
          services: body.services,
          alertnameRegex: body.alertnameRegex,
          keywordRegex: body.keywordRegex,
          categories: body.categories,
          severityIn: body.severityIn,
          responseTitle: String(body.responseTitle ?? body.name).slice(0, 160),
          responseBody: String(body.responseBody).slice(0, 4000),
          suggestedActions: Array.isArray(body.suggestedActions) ? body.suggestedActions.map(String) : []
        });
        app.eventBus.emit("template.updated", { id: template.id, action: "created" });
        sendJson(res, 201, { template });
        return;
      }
      const templateMatch = pathname.match(/^\/api\/templates\/([^/]+)$/);
      if (templateMatch && method === "PATCH") {
        const body = await readJson(req);
        const template = app.templates.update(decodeURIComponent(templateMatch[1]), body);
        if (!template) throw new HttpError(404, "Template not found");
        app.eventBus.emit("template.updated", { id: template.id, action: "updated" });
        sendJson(res, 200, { template });
        return;
      }

      if (pathname === "/api/knowledge" && method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const kind = url.searchParams.get("kind") || undefined;
        let docs;
        if (q) {
          docs = app.knowledge.search(q, { kind }).map(({ body, ...doc }) => doc);
        } else {
          const all = app.knowledge.all();
          docs = kind ? all[kind === "skill" ? "skills" : "wiki"] ?? [] : [...all.skills, ...all.wiki];
        }
        sendJson(res, 200, {
          docs,
          status: app.knowledge.status(),
          mcp: app.mcp.status(),
          providers: app.providers.status()
        });
        return;
      }
      if (pathname === "/api/knowledge/reload" && method === "POST") {
        const status = app.knowledge.reload();
        app.eventBus.emit("knowledge.updated", status);
        sendJson(res, 200, { ok: true, status });
        return;
      }
      const knowledgeMatch = pathname.match(/^\/api\/knowledge\/([^/]+)$/);
      if (knowledgeMatch && method === "GET") {
        const doc = app.knowledge.get(decodeURIComponent(knowledgeMatch[1]));
        if (!doc) throw new HttpError(404, "Knowledge document not found");
        sendJson(res, 200, { doc });
        return;
      }

      if (pathname === "/api/evals/overview" && method === "GET") {
        sendJson(res, 200, app.evaluator.overview());
        return;
      }

      if (pathname === "/api/experiments" && method === "GET") {
        sendJson(res, 200, {
          runs: app.experiments.list(),
          latest: app.experiments.latest()
        });
        return;
      }
      if (pathname === "/api/experiments/run" && method === "POST") {
        const body = await readJson(req);
        if (body.suite && body.suite !== "core-5") {
          throw new HttpError(400, "当前仅支持 core-5 离线回归套件");
        }
        if (body.providerMode && body.providerMode !== "rule") {
          throw new HttpError(400, "离线回归实验仅支持 providerMode=rule，避免消耗线上模型额度");
        }
        const run = await app.experiments.run({
          suite: "core-5",
          providerMode: "rule",
          name: body.name ? String(body.name).slice(0, 120) : null
        });
        sendJson(res, 201, { run });
        return;
      }
      const experimentMatch = pathname.match(/^\/api\/experiments\/([^/]+)$/);
      if (experimentMatch && method === "GET") {
        const run = app.experiments.get(decodeURIComponent(experimentMatch[1]));
        if (!run) throw new HttpError(404, "Experiment run not found");
        sendJson(res, 200, { run });
        return;
      }

      if (pathname === "/api/dataset" && method === "GET") {
        const cases = app.dataset.list({
          verdict: url.searchParams.get("verdict") || undefined,
          split: url.searchParams.get("split") || undefined,
          q: url.searchParams.get("q") || undefined
        });
        sendJson(res, 200, { cases, stats: app.dataset.stats() });
        return;
      }
      if (pathname === "/api/dataset/export" && method === "GET") {
        const verdict = url.searchParams.get("verdict") || undefined;
        const split = url.searchParams.get("split") || undefined;
        const jsonl = app.dataset.exportJsonl({ verdict, split });
        const date = new Date().toISOString().slice(0, 10).replaceAll("-", "");
        sendText(res, 200, jsonl ? `${jsonl}\n` : "", "application/x-ndjson; charset=utf-8", {
          "Content-Disposition": `attachment; filename="oncallarena-dataset-${date}.jsonl"`
        });
        return;
      }
      const datasetMatch = pathname.match(/^\/api\/dataset\/([^/]+)$/);
      if (datasetMatch && method === "PATCH") {
        const body = await readJson(req);
        const updated = app.dataset.update(decodeURIComponent(datasetMatch[1]), body);
        if (!updated) throw new HttpError(404, "Dataset case not found");
        sendJson(res, 200, { case: updated });
        return;
      }

      if (pathname === "/api/system/state" && method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? 30);
        sendJson(res, 200, app.monitor.getState(limit));
        return;
      }
      if (pathname === "/api/system/heartbeat" && method === "POST") {
        const body = await readJson(req);
        try {
          const result = app.monitor.heartbeat(body);
          sendJson(res, 202, result);
        } catch (error) {
          throw new HttpError(400, error.message);
        }
        return;
      }

      if (pathname === "/api/providers" && method === "GET") {
        sendJson(res, 200, app.providers.status(app.db.getSettings()));
        return;
      }

      if (pathname === "/api/settings" && method === "GET") {
        sendJson(res, 200, {
          settings: publicSettings(app.db),
          providers: app.providers.status(app.db.getSettings()),
          mcp: app.mcp.status(),
          knowledge: app.knowledge.status()
        });
        return;
      }
      if (pathname === "/api/settings" && method === "PATCH") {
        const body = await readJson(req);
        const patch = body.settings && typeof body.settings === "object" ? body.settings : body;
        const next = applySettingsPatch(app.db, patch);
        app.eventBus.emit("settings.updated", { fields: Object.keys(next) });
        app.queue.drain();
        sendJson(res, 200, {
          ok: true,
          settings: publicSettings(app.db),
          providers: app.providers.status(app.db.getSettings())
        });
        return;
      }

      if (pathname.startsWith("/api/")) {
        throw new HttpError(404, "API endpoint not found");
      }

      if (!["GET", "HEAD"].includes(method)) {
        throw new HttpError(405, "Method not allowed");
      }
      serveStatic(req, res, app, pathname);
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : "Internal server error";
      if (status >= 500) {
        console.error(`[oncallarena] ${method} ${pathname} failed after ${Math.round(performance.now() - started)}ms:`, error);
      }
      const headers = pathname.startsWith("/api/") ? { "Access-Control-Allow-Origin": "*" } : {};
      sendJson(res, status, {
        error: {
          message,
          ...(error instanceof HttpError && error.details ? { details: error.details } : {})
        }
      }, headers);
    }
  });
}
