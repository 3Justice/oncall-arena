import { newId, nowIso, parseJson, round, toJson, truncate } from "./utils.js";

export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

export function toolCallKey(name, args = {}) {
  return `${name}:${stableStringify(args ?? {})}`;
}

function joinList(value, limit = 5) {
  const items = (value ?? []).slice(0, limit);
  return items.length ? items.join("、") : "无";
}

export function summarizeToolOutput(rawName, args = {}, data = {}) {
  switch (rawName) {
    case "get_neighbors":
      return `${args.service ?? data.focus ?? "service"} 上游：${joinList(data.upstream)}；下游：${joinList(
        data.downstream
      )}；关联节点 ${data.nodes?.length ?? 0} 个`;
    case "query_metrics": {
      const current = data.current ?? {};
      const signals = data.signals?.length ? `；信号：${data.signals.join(" / ")}` : "";
      return `${args.service ?? data.service} p99=${round(current.latency_ms, 1)}ms · 错误率=${round(
        current.error_rate,
        2
      )}% · CPU=${round(current.cpu, 1)}% · 队列=${Math.round(current.queue_lag ?? 0)} · 异常分=${round(
        data.anomaly_score,
        2
      )}${signals}`;
    }
    case "search_logs": {
      const logs = data.logs ?? [];
      const important = logs.find((entry) => ["ERROR", "WARN"].includes(entry.level)) ?? logs[0];
      return `${args.service ?? data.service} 命中 ${data.count ?? logs.length} 条日志${
        important ? `；代表日志 [${important.level}] ${truncate(important.message, 190)}` : ""
      }`;
    }
    case "get_traces": {
      const traces = data.traces ?? [];
      const longest = [...traces].sort((a, b) => b.durationMs - a.durationMs)[0];
      if (!longest) return `${args.service ?? data.service} 未找到匹配 trace`;
      const slowestSpan = [...(longest.spans ?? [])].sort((a, b) => (b.selfMs ?? 0) - (a.selfMs ?? 0))[0];
      return `${args.service ?? data.service} 返回 ${traces.length} 条 trace；最长 ${longest.traceId} ${longest.operation} ${
        longest.durationMs
      }ms${longest.error ? "（error）" : ""}${
        slowestSpan ? `；关键 span：${slowestSpan.service} ${slowestSpan.operation} ${slowestSpan.selfMs ?? 0}ms` : ""
      }`;
    }
    case "recent_deploys": {
      const latest = [...(data.deploys ?? [])].sort((a, b) => (a.minutesAgo ?? 1e9) - (b.minutesAgo ?? 1e9))[0];
      return latest
        ? `${args.service ?? data.service} 最近发布 ${latest.version}（${latest.status}，${latest.minutesAgo} 分钟前）`
        : `${args.service ?? data.service} 近 24 小时无发布记录`;
    }
    case "get_config_diff": {
      const changes = data.changes ?? [];
      if (!changes.length) return `${args.service ?? data.service} 未发现近期配置变更`;
      return `${args.service ?? data.service} 配置变更：${changes
        .slice(0, 4)
        .map((change) => `${change.key} ${String(change.from)} → ${String(change.to)}`)
        .join("；")}`;
    }
    case "list_services":
      return `返回 ${data.services?.length ?? 0} 个服务的实时健康状态`;
    default:
      return truncate(JSON.stringify(data), 240);
  }
}

export class TraceRecorder {
  constructor(db) {
    this.db = db;
  }

  record({
    incidentId,
    stage = "deep",
    kind = "step",
    name,
    summary = "",
    input = null,
    output = null,
    evidenceIds = [],
    utilityScore = null,
    useful = null,
    duplicateStep = false,
    durationMs = 0,
    inputTokens = 0,
    outputTokens = 0,
    costUsd = 0
  }) {
    const seqRow = this.db.get(
      "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM trace_steps WHERE incident_id = ?",
      [incidentId]
    );
    const seq = Number(seqRow?.next_seq ?? 1);
    const id = newId("step");
    const createdAt = nowIso();
    this.db.run(
      `INSERT INTO trace_steps(
        id, incident_id, seq, stage, kind, name, summary, input, output, evidence_ids,
        utility_score, useful, duplicate_step, duration_ms, input_tokens, output_tokens,
        cost_usd, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        incidentId,
        seq,
        stage,
        kind,
        name,
        summary,
        toJson(input),
        toJson(output),
        toJson(evidenceIds),
        utilityScore,
        useful === null || useful === undefined ? null : useful ? 1 : 0,
        duplicateStep ? 1 : 0,
        Math.max(0, Math.round(Number(durationMs) || 0)),
        Math.max(0, Math.round(Number(inputTokens) || 0)),
        Math.max(0, Math.round(Number(outputTokens) || 0)),
        Number(costUsd) || 0,
        createdAt
      ]
    );
    return this.get(id);
  }

  get(id) {
    const row = this.db.get("SELECT * FROM trace_steps WHERE id = ?", [id]);
    return row ? this.hydrate(row) : null;
  }

  forIncident(incidentId) {
    return this.db
      .all("SELECT * FROM trace_steps WHERE incident_id = ? ORDER BY seq ASC", [incidentId])
      .map((row) => this.hydrate(row));
  }

  setUtility(stepId, { utilityScore, useful }) {
    this.db.run("UPDATE trace_steps SET utility_score = ?, useful = ? WHERE id = ?", [
      utilityScore,
      useful ? 1 : 0,
      stepId
    ]);
    return this.get(stepId);
  }

  usageForIncident(incidentId) {
    const row = this.db.get(
      `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(cost_usd), 0) AS cost_usd
       FROM trace_steps WHERE incident_id = ?`,
      [incidentId]
    );
    return {
      inputTokens: Number(row?.input_tokens ?? 0),
      outputTokens: Number(row?.output_tokens ?? 0),
      costUsd: Number(row?.cost_usd ?? 0)
    };
  }

  hydrate(row) {
    return {
      id: row.id,
      incidentId: row.incident_id,
      seq: row.seq,
      stage: row.stage,
      kind: row.kind,
      name: row.name,
      summary: row.summary,
      input: parseJson(row.input, null),
      output: parseJson(row.output, null),
      evidenceIds: parseJson(row.evidence_ids, []),
      utilityScore: row.utility_score,
      useful: row.useful === null ? null : Boolean(row.useful),
      duplicateStep: Boolean(row.duplicate_step),
      durationMs: row.duration_ms,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      costUsd: row.cost_usd,
      createdAt: row.created_at
    };
  }
}
