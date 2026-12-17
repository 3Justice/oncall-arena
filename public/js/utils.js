export function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function timeAgo(iso) {
  if (!iso) return "—";
  const diff = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diff)) return "—";
  if (diff < 45_000) return "刚刚";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

export function fmtDateTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(date);
}

export function fmtTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(date);
}

export function fmtDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return "—";
  if (value < 1000) return `${Math.max(0, Math.round(value))} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(value < 10_000 ? 2 : 1)} s`;
  return `${(value / 60_000).toFixed(1)} m`;
}

export function fmtMs(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return "—";
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
}

export function fmtScore(score) {
  if (score === null || score === undefined || Number.isNaN(Number(score))) return "—";
  return Number(score).toFixed(2);
}

export function fmtPct(value, digits = 1) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return "—";
  return `${numeric.toFixed(digits)}%`;
}

export function fmtCompact(value) {
  const numeric = Number(value) || 0;
  if (Math.abs(numeric) >= 1_000_000) return `${(numeric / 1_000_000).toFixed(1)}M`;
  if (Math.abs(numeric) >= 10_000) return `${(numeric / 1000).toFixed(0)}k`;
  if (Math.abs(numeric) >= 1000) return `${(numeric / 1000).toFixed(1)}k`;
  return String(Math.round(numeric));
}

export function fmtTokens(tokens) {
  const numeric = Number(tokens) || 0;
  if (numeric === 0) return "0";
  return fmtCompact(numeric);
}

export function shortId(id) {
  if (!id) return "—";
  const tail = String(id).split("_").pop();
  return tail.slice(-6).toUpperCase();
}

export function truncate(text, length = 140) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > length ? `${value.slice(0, length - 1)}…` : value;
}

export function plainText(value) {
  return String(value ?? "")
    .replace(/```[a-z0-9_-]*/gi, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export const CATEGORY_LABELS = {
  latency: "延迟 / 性能",
  errors: "错误率 / 异常",
  resource: "资源耗尽",
  queue: "队列与消费",
  deployment: "发布与配置",
  cache: "缓存",
  dependency: "依赖与网络",
  data_quality: "数据质量",
  noise: "噪声 / 巡检",
  unknown: "未分类"
};

export function categoryLabel(category) {
  return CATEGORY_LABELS[category] ?? category ?? "未分类";
}

export const SEVERITY_LABELS = {
  critical: "严重",
  high: "高",
  medium: "中",
  low: "低"
};

export function severityLabel(severity) {
  return SEVERITY_LABELS[severity] ?? severity ?? "—";
}

export function statusLabel(status) {
  return { queued: "排队中", investigating: "调查中", completed: "已完成" }[status] ?? status ?? "—";
}

export function resolutionLabel(resolution) {
  return (
    {
      open: "处理中",
      template: "模板直返",
      noise: "噪声直返",
      summarized: "快速研判",
      analyzing: "深度调查中",
      analyzed: "深度分析",
      fast_only: "仅快速研判"
    }[resolution] ?? resolution ?? "—"
  );
}

export function policyActionLabel(action) {
  return (
    {
      deep: "深度调查",
      fast: "快速研判",
      template: "模板直返",
      noise_template: "噪声直返",
      deduplicate: "精确去重",
      merge: "合并至已有会话",
      escalate_merge: "合并并升级"
    }[action] ?? action ?? "—"
  );
}

export function providerLabel(provider) {
  return (
    {
      rule: "规则 Agent",
      openai: "模型",
      webhook: "外部 Agent",
      "rule-fallback": "规则降级",
      local: "本地策略"
    }[provider] ?? provider ?? "—"
  );
}

export function kindLabel(kind) {
  return (
    {
      policy: "路由",
      template: "模板",
      noise: "降噪",
      model: "推理",
      tool: "工具",
      context: "上下文",
      synthesis: "结论",
      plan: "计划",
      guardrail: "护栏",
      recovery: "恢复"
    }[kind] ?? kind ?? "步骤"
  );
}

export function stageLabel(stage) {
  return (
    {
      policy: "本地策略",
      triage: "快速研判",
      context: "上下文融合",
      deep: "深度调查",
      plan: "计划",
      verify: "验证",
      recovery: "恢复"
    }[stage] ?? stage ?? "—"
  );
}

export function sourceIcon(kind) {
  return { mcp: "tool", skill: "sparkles", wiki: "file" }[kind] ?? "file";
}

export function sourceLabel(kind) {
  return { mcp: "MCP 工具", skill: "Skill", wiki: "Wiki", template: "模板", policy: "策略" }[kind] ?? kind;
}

export function evidenceSourceLabel(sourceType) {
  return { mcp: "MCP", skill: "Skill", wiki: "Wiki" }[sourceType] ?? sourceType;
}
