import { clamp, normalizeText } from "./utils.js";

export const SEVERITY_ORDER = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4
};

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

const RULES = [
  {
    category: "noise",
    patterns: [
      [/synthetic|probe|nightly|staging|dry.?run|maintenance|warmup/i, 4],
      [/定时|巡检|合成探针|演练|噪声|维护窗口/, 3]
    ]
  },
  {
    category: "deployment",
    patterns: [
      [/canary|rollout|灰度|发布/i, 4],
      [/release|deployment|deploy(ed)?|configmap|config.?diff|feature.?flag|version.?regression/i, 3]
    ]
  },
  {
    category: "queue",
    patterns: [
      [/kafka|consumer|partition|offset|dlq|dead.?letter/i, 3],
      [/consumer.?lag|queue.?lag|backlog|poison.?message|retry.?loop/i, 4]
    ]
  },
  {
    category: "cache",
    patterns: [
      [/redis|eviction|缓存/i, 3],
      [/cache.?hit|cache.?miss|hit.?ratio|cache.?ratio|stampede|hot.?key|ttl.?expir|击穿|热点.?key/i, 4]
    ]
  },
  {
    category: "resource",
    patterns: [
      [/oom|out.?of.?memory|heap|garbage.?collection|\bgc\b|memory.?pressure/i, 3],
      [/thread.?pool|connection.?pool|exhaust|saturat|cpu.?high/i, 4]
    ]
  },
  {
    category: "latency",
    patterns: [
      [/p99|p95|latency|slow.?query|query.?timeout|response.?time|duration/i, 3],
      [/filesort|rows.?examined|full.?table.?scan|延迟|超时|慢查询/i, 3]
    ]
  },
  {
    category: "errors",
    patterns: [
      [/5xx|error.?rate|exception|failed.?request|failure.?rate|unavailable/i, 3],
      [/错误率|异常|失败率/, 2]
    ]
  },
  {
    category: "dependency",
    patterns: [
      [/downstream|upstream|circuit.?breaker|dns|network|dependency/i, 2],
      [/connection.?refused|connection.?reset|upstream.?timeout/i, 3]
    ]
  },
  {
    category: "data_quality",
    patterns: [
      [/data.?quality|null.?value|stale.?data|missing.?field|duplicate.?record/i, 3],
      [/schema.?mismatch|data.?loss|数据质量|数据缺失/, 3]
    ]
  }
];

export function normalizeSeverity(value) {
  const normalized = normalizeText(value);
  if (["critical", "fatal", "p0", "sev0", "sev1"].includes(normalized)) return "critical";
  if (["high", "error", "major", "p1", "sev2"].includes(normalized)) return "high";
  if (["medium", "warning", "warn", "minor", "p2", "sev3"].includes(normalized)) return "medium";
  if (["low", "info", "notice", "p3", "p4", "sev4"].includes(normalized)) return "low";
  return "medium";
}

export function classifyAlert(input) {
  const alert = {
    service: input.service ?? "unknown",
    alertname: input.alertname ?? "UnknownAlert",
    message: input.message ?? "",
    severity: input.severity ?? "medium",
    labels: input.labels ?? {}
  };
  const text = `${alert.alertname} ${alert.message} ${JSON.stringify(alert.labels)}`;
  const scores = {};
  const matches = {};
  const explicitCategory = normalizeText(alert.labels.category);

  for (const rule of RULES) {
    scores[rule.category] = 0;
    matches[rule.category] = [];
    for (const [pattern, weight] of rule.patterns) {
      if (pattern.test(text)) {
        scores[rule.category] += weight;
        matches[rule.category].push(pattern.source);
      }
    }
    if (explicitCategory && explicitCategory === rule.category) {
      scores[rule.category] += 8;
      matches[rule.category].push("label:category");
    }
  }

  if (alert.severity === "critical" && scores.latency > 0) scores.latency += 1;
  if (alert.severity === "critical" && scores.errors > 0) scores.errors += 1;
  if (normalizeText(alert.labels.scheduled) || normalizeText(alert.labels.probe)) {
    scores.noise += 5;
    matches.noise.push("label:scheduled/probe");
  }

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [category, topScore] = ranked[0] ?? ["unknown", 0];
  const secondScore = ranked[1]?.[1] ?? 0;
  if (topScore === 0) {
    return {
      category: "unknown",
      label: CATEGORY_LABELS.unknown,
      confidence: 0.35,
      severity: normalizeSeverity(alert.severity),
      reasons: ["没有命中领域规则，进入保守快速研判"],
      scores,
      matchedRules: []
    };
  }

  const margin = topScore - secondScore;
  const confidence = clamp(0.5 + topScore * 0.055 + margin * 0.035, 0.52, 0.98);
  return {
    category,
    label: CATEGORY_LABELS[category],
    confidence: Number(confidence.toFixed(2)),
    severity: normalizeSeverity(alert.severity),
    reasons: [
      `命中 ${matches[category].length} 条 ${CATEGORY_LABELS[category]} 规则`,
      `最高分 ${topScore}，与第二候选相差 ${margin}`
    ],
    scores,
    matchedRules: matches[category]
  };
}
