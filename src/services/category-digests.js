import { CATEGORY_LABELS } from "../core/classifier.js";
import { nowIso, parseJson, round, toJson, truncate } from "../core/utils.js";

export class CategoryDigestService {
  constructor(db) {
    this.db = db;
  }

  refresh(category) {
    const label = CATEGORY_LABELS[category] ?? category;
    const stats = this.db.get(
      `SELECT COUNT(*) AS incident_count,
              SUM(CASE WHEN tier = 'L3' AND resolution_status = 'analyzed' THEN 1 ELSE 0 END) AS deep_count,
              AVG(eval_score) AS avg_eval
       FROM incidents WHERE category = ?`,
      [category]
    );
    const causes = this.db
      .all(
        `SELECT root_cause, created_at FROM incidents
         WHERE category = ? AND root_cause IS NOT NULL AND root_cause != ''
         ORDER BY created_at DESC LIMIT 8`,
        [category]
      )
      .map((row) => truncate(row.root_cause, 150));
    const uniqueCauses = [...new Set(causes)].slice(0, 3);
    const deepCount = Number(stats?.deep_count ?? 0);
    const count = Number(stats?.incident_count ?? 0);
    const avgEval = stats?.avg_eval === null || stats?.avg_eval === undefined ? null : round(stats.avg_eval, 3);
    const summary = deepCount
      ? `「${label}」累计处理 ${count} 起事件，其中 ${deepCount} 起完成深度根因分析${
          avgEval === null ? "" : `，平均评测分 ${avgEval}`
        }。近期主要模式：${uniqueCauses.join("；")}。`
      : `「${label}」累计处理 ${count} 起事件，目前尚无深度根因样本；持续回流后将自动沉淀高频模式与处置模板。`;
    this.db.run(
      `INSERT INTO category_digests(category, incident_count, deep_count, avg_eval, top_causes, summary, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(category) DO UPDATE SET
         incident_count = excluded.incident_count, deep_count = excluded.deep_count,
         avg_eval = excluded.avg_eval, top_causes = excluded.top_causes,
         summary = excluded.summary, updated_at = excluded.updated_at`,
      [category, count, deepCount, avgEval, toJson(uniqueCauses), summary, nowIso()]
    );
    return this.get(category);
  }

  refreshAll() {
    const categories = this.db.all("SELECT DISTINCT category FROM incidents").map((row) => row.category);
    for (const category of categories) this.refresh(category);
    return this.list();
  }

  get(category) {
    const row = this.db.get("SELECT * FROM category_digests WHERE category = ?", [category]);
    return row ? this.hydrate(row) : null;
  }

  list() {
    return this.db
      .all("SELECT * FROM category_digests ORDER BY deep_count DESC, incident_count DESC")
      .map((row) => this.hydrate(row));
  }

  hydrate(row) {
    return {
      category: row.category,
      label: CATEGORY_LABELS[row.category] ?? row.category,
      incidentCount: row.incident_count,
      deepCount: row.deep_count,
      avgEval: row.avg_eval,
      topCauses: parseJson(row.top_causes, []),
      summary: row.summary,
      updatedAt: row.updated_at
    };
  }
}
