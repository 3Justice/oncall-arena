import { clamp, truncate } from "../core/utils.js";

const PRIORITIES = new Set(["P0", "P1", "P2"]);

export function extractJsonObject(text) {
  if (text && typeof text === "object") return text;
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function toText(value, fallback = "") {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map((item) => toText(item)).filter(Boolean).join("\n");
  return String(value);
}

function toConfidence(value, fallback = 0.6) {
  if (typeof value === "string" && value.trim().endsWith("%")) {
    return clamp(Number.parseFloat(value) / 100, 0, 1);
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return clamp(numeric > 1 ? numeric / 100 : numeric, 0, 1);
}

export function normalizeActions(actions, verification = []) {
  const list = Array.isArray(actions) ? actions : actions ? [actions] : [];
  const normalized = list
    .map((entry, index) => {
      if (typeof entry === "string") {
        return {
          priority: index === 0 ? "P0" : "P1",
          action: entry,
          rationale: "",
          verification: verification[index] ?? ""
        };
      }
      if (!entry || typeof entry !== "object") return null;
      const priority = String(entry.priority ?? (index === 0 ? "P0" : "P1")).toUpperCase();
      return {
        priority: PRIORITIES.has(priority) ? priority : "P1",
        action: toText(entry.action ?? entry.title ?? entry.step),
        rationale: toText(entry.rationale ?? entry.reason ?? entry.why),
        verification: toText(entry.verification ?? entry.verify ?? entry.check)
      };
    })
    .filter((entry) => entry && entry.action);
  if (!normalized.length) {
    return [
      {
        priority: "P1",
        action: "人工复核告警现场与证据，确认后再执行任何变更",
        rationale: "模型未返回可执行建议，保守处理以避免误操作",
        verification: "确认根因和影响范围后再继续"
      }
    ];
  }
  return normalized;
}

function normalizeHypotheses(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list
    .map((entry) => {
      if (typeof entry === "string") return { name: truncate(entry, 120), status: "open", rationale: "" };
      if (!entry || typeof entry !== "object") return null;
      return {
        name: truncate(toText(entry.name ?? entry.hypothesis ?? entry.title), 120),
        status: toText(entry.status ?? entry.verdict ?? "open"),
        rationale: toText(entry.rationale ?? entry.reason ?? entry.evidence)
      };
    })
    .filter((entry) => entry && entry.name);
}

export function normalizeReport(input, options = {}) {
  const raw = extractJsonObject(input) ?? (typeof input === "string" ? { executiveSummary: input } : input ?? {});
  const nested = raw.report && typeof raw.report === "object" ? raw.report : raw;
  const report = nested;
  const available = options.availableEvidenceIds ? new Set(options.availableEvidenceIds) : null;
  const refs = Array.isArray(report.evidenceRefs)
    ? report.evidenceRefs
    : Array.isArray(report.evidence_refs)
      ? report.evidence_refs
      : Array.isArray(report.citations)
        ? report.citations
        : [];
  const evidenceRefs = [
    ...new Set(
      refs
        .map((entry) => (typeof entry === "string" ? entry : entry?.id ?? entry?.evidenceId))
        .filter((id) => typeof id === "string" && id && (!available || available.has(id)))
    )
  ];
  const verification = Array.isArray(report.verification)
    ? report.verification.map((entry) => toText(entry)).filter(Boolean)
    : toText(report.verification)
      ? [toText(report.verification)]
      : [];
  const nextSteps = Array.isArray(report.nextSteps ?? report.next_steps)
    ? (report.nextSteps ?? report.next_steps).map((entry) => toText(entry)).filter(Boolean)
    : toText(report.nextSteps ?? report.next_steps)
      ? [toText(report.nextSteps ?? report.next_steps)]
      : [];

  return {
    executiveSummary:
      toText(report.executiveSummary ?? report.executive_summary ?? report.summary) ||
      "已完成证据采集，但未生成执行摘要。",
    rootCause:
      toText(report.rootCause ?? report.root_cause ?? report.cause) ||
      "证据不足以确定唯一根因，需要人工复核。",
    confidence: toConfidence(report.confidence, 0.55),
    impact: toText(report.impact),
    evidenceRefs,
    hypotheses: normalizeHypotheses(report.hypotheses),
    actions: normalizeActions(report.actions ?? report.recommendations, verification),
    verification,
    nextSteps,
    metadata: {
      ...(report.metadata && typeof report.metadata === "object" ? report.metadata : {}),
      ...(options.metadata ?? {})
    }
  };
}

export function normalizeFastSummary(input, fallback = {}) {
  const raw = extractJsonObject(input) ?? (typeof input === "string" ? { summary: input } : input ?? {});
  const nested = raw.summary && typeof raw.summary === "object" ? raw.summary : raw;
  return {
    title: toText(nested.title, fallback.title ?? "快速研判"),
    summary: toText(nested.summary ?? nested.executiveSummary, fallback.summary ?? "暂无摘要"),
    highlights: Array.isArray(nested.highlights ?? nested.key_points)
      ? (nested.highlights ?? nested.key_points).map((entry) => toText(entry)).filter(Boolean)
      : [],
    hypotheses: Array.isArray(nested.hypotheses ?? nested.initial_hypotheses)
      ? (nested.hypotheses ?? nested.initial_hypotheses).map((entry) => toText(entry)).filter(Boolean)
      : [],
    confidence: toConfidence(nested.confidence, fallback.confidence ?? 0.6)
  };
}
