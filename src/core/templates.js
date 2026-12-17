import { nowIso, parseJson, toJson } from "./utils.js";
import { randomUUID } from "node:crypto";

const DEFAULT_TEMPLATES = [
  {
    id: "tpl_synthetic_probe",
    name: "夜间合成探针抖动",
    description: "staging 合成探针单点超过阈值，无生产影响。",
    match: {
      categories: ["noise"],
      alertname_regex: "Synthetic|Probe",
      keyword_regex: "synthetic|probe|staging",
      severity_in: ["low", "medium", "info"]
    },
    response_title: "已知噪声：合成探针",
    response_body:
      "该告警来自 staging 合成探针，当前仅单个样本抖动且未观察到生产流量、错误率或延迟异常。按已知噪声处理，不升级人工，不启动深度 Agent 分析。",
    suggested_actions: [
      "确认探针采样窗口与计划任务一致",
      "若连续 15 分钟超过阈值，再升级为 L2 快速研判"
    ]
  },
  {
    id: "tpl_autoscaler_warmup",
    name: "自动扩缩容预热延迟",
    description: "扩容窗口内的短暂延迟告警。",
    match: {
      alertname_regex: "Warmup|ScaleOut",
      keyword_regex: "warm.?up|scale.?out|autoscaler",
      severity_in: ["low", "medium"]
    },
    response_title: "预计内的扩容预热延迟",
    response_body:
      "告警与自动扩容窗口重合，属于实例预热期间的预期延迟。当前没有错误率或用户影响信号，模板直接返回，不产生 Agent 调用。",
    suggested_actions: [
      "观察扩容完成后 5 分钟内是否自动恢复",
      "若超过预热窗口仍异常，再进入 L2 分析"
    ]
  },
  {
    id: "tpl_backup_job",
    name: "备份任务时长告警",
    description: "非业务时段备份任务超时，未影响查询延迟。",
    match: {
      services: ["mysql-orders"],
      alertname_regex: "BackupJobSlow",
      keyword_regex: "backup|dump|snapshot",
      severity_in: ["low", "medium"]
    },
    response_title: "备份任务时长偏长",
    response_body:
      "mysql-orders 的备份任务超出计划时长，但业务查询 p99 与错误率均处于基线范围。按定时噪声模板处理，记录到每日摘要即可。",
    suggested_actions: [
      "检查备份窗口和快照大小",
      "若查询 p99 同步升高，立即升级为 L3 分析"
    ]
  }
];

function regexMatches(pattern, value) {
  if (!pattern) return true;
  try {
    return new RegExp(pattern, "i").test(String(value ?? ""));
  } catch {
    return false;
  }
}

export class TemplateService {
  constructor(db) {
    this.db = db;
    this.seedDefaults();
  }

  seedDefaults() {
    for (const template of DEFAULT_TEMPLATES) {
      const existing = this.db.get("SELECT id FROM templates WHERE id = ?", [template.id]);
      if (existing) continue;
      const ts = nowIso();
      this.db.run(
        `INSERT INTO templates(
          id, name, description, match, response_title, response_body, suggested_actions,
          enabled, hit_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
        [
          template.id,
          template.name,
          template.description,
          toJson(template.match),
          template.response_title,
          template.response_body,
          toJson(template.suggested_actions),
          ts,
          ts
        ]
      );
    }
  }

  hydrate(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      match: parseJson(row.match, {}),
      responseTitle: row.response_title,
      responseBody: row.response_body,
      suggestedActions: parseJson(row.suggested_actions, []),
      enabled: Boolean(row.enabled),
      hitCount: row.hit_count,
      lastHitAt: row.last_hit_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  list() {
    return this.db
      .all("SELECT * FROM templates ORDER BY enabled DESC, hit_count DESC, created_at ASC")
      .map((row) => this.hydrate(row));
  }

  get(id) {
    return this.hydrate(this.db.get("SELECT * FROM templates WHERE id = ?", [id]));
  }

  create(input) {
    const id = input.id ?? `tpl_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const ts = nowIso();
    const match = input.match ?? {
      services: input.services ?? [],
      alertname_regex: input.alertnameRegex ?? "",
      keyword_regex: input.keywordRegex ?? "",
      categories: input.categories ?? [],
      severity_in: input.severityIn ?? ["low", "medium"]
    };
    this.db.run(
      `INSERT INTO templates(
        id, name, description, match, response_title, response_body, suggested_actions,
        enabled, hit_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [
        id,
        input.name,
        input.description ?? "",
        toJson(match),
        input.responseTitle ?? input.name,
        input.responseBody,
        toJson(input.suggestedActions ?? []),
        input.enabled === false ? 0 : 1,
        ts,
        ts
      ]
    );
    return this.get(id);
  }

  update(id, patch) {
    const current = this.get(id);
    if (!current) return null;
    const next = {
      name: patch.name ?? current.name,
      description: patch.description ?? current.description,
      match: patch.match ?? current.match,
      responseTitle: patch.responseTitle ?? current.responseTitle,
      responseBody: patch.responseBody ?? current.responseBody,
      suggestedActions: patch.suggestedActions ?? current.suggestedActions,
      enabled: patch.enabled === undefined ? current.enabled : Boolean(patch.enabled)
    };
    this.db.run(
      `UPDATE templates SET
        name = ?, description = ?, match = ?, response_title = ?, response_body = ?,
        suggested_actions = ?, enabled = ?, updated_at = ?
       WHERE id = ?`,
      [
        next.name,
        next.description,
        toJson(next.match),
        next.responseTitle,
        next.responseBody,
        toJson(next.suggestedActions),
        next.enabled ? 1 : 0,
        nowIso(),
        id
      ]
    );
    return this.get(id);
  }

  recordHit(id) {
    this.db.run(
      "UPDATE templates SET hit_count = hit_count + 1, last_hit_at = ?, updated_at = ? WHERE id = ?",
      [nowIso(), nowIso(), id]
    );
  }

  match(alert, classification) {
    const candidates = [];
    for (const template of this.list().filter((item) => item.enabled)) {
      const rule = template.match ?? {};
      let score = 0;
      if (rule.services?.length) {
        if (!rule.services.includes(alert.service)) continue;
        score += 3;
      }
      if (rule.categories?.length) {
        if (!rule.categories.includes(classification.category)) continue;
        score += 3;
      }
      if (rule.severity_in?.length && !rule.severity_in.includes(classification.severity)) {
        continue;
      }
      if (rule.alertname_regex) {
        if (!regexMatches(rule.alertname_regex, alert.alertname)) continue;
        score += 4;
      }
      if (rule.keyword_regex) {
        const haystack = `${alert.alertname} ${alert.message} ${JSON.stringify(alert.labels)}`;
        if (!regexMatches(rule.keyword_regex, haystack)) continue;
        score += 2;
      }
      if (rule.labels && typeof rule.labels === "object") {
        const labelsMatch = Object.entries(rule.labels).every(
          ([key, expected]) => String(alert.labels?.[key] ?? "") === String(expected)
        );
        if (!labelsMatch) continue;
        score += 2;
      }
      candidates.push({ template, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0]?.template ?? null;
  }
}
