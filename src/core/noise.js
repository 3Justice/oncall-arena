import { nowIso, newId } from "./utils.js";

function utcHour(iso) {
  return new Date(iso).getUTCHours();
}

function hourWindow(hours) {
  const counts = new Map();
  for (const hour of hours) counts.set(hour, (counts.get(hour) ?? 0) + 1);
  const peak = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  return `${String(peak).padStart(2, "0")}:00 UTC`;
}

export class NoiseService {
  constructor(db, eventBus = null) {
    this.db = db;
    this.eventBus = eventBus;
  }

  hydrate(row) {
    if (!row) return null;
    return {
      id: row.id,
      fingerprint: row.fingerprint,
      service: row.service,
      alertname: row.alertname,
      category: row.category,
      severity: row.severity,
      patternType: row.pattern_type,
      daysSeen: row.days_seen,
      occurrences: row.occurrences,
      typicalWindow: row.typical_window,
      recommendation: row.recommendation,
      summary: row.summary,
      status: row.status,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      updatedAt: row.updated_at
    };
  }

  scan(lookbackDays = 14) {
    const settings = this.db.getSettings();
    const since = new Date(Date.now() - lookbackDays * 86400000).toISOString();
    const rows = this.db.all(
      `SELECT fingerprint, service, alertname, category, severity, received_at
       FROM alerts WHERE received_at >= ? ORDER BY received_at ASC`,
      [since]
    );
    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row.fingerprint)) groups.set(row.fingerprint, []);
      groups.get(row.fingerprint).push(row);
    }

    const findings = [];
    for (const [fingerprint, entries] of groups.entries()) {
      const first = entries[0];
      const severity = entries.some((entry) => entry.severity === "critical")
        ? "critical"
        : entries.some((entry) => entry.severity === "high")
          ? "high"
          : first.severity;
      if (severity === "critical") continue;
      const days = new Set(entries.map((entry) => entry.received_at.slice(0, 10)));
      const hours = entries.map((entry) => utcHour(entry.received_at));
      const tolerance = Number(settings.noiseHourTolerance ?? 1);
      let maxNearSameHour = 0;
      for (let hour = 0; hour < 24; hour += 1) {
        const near = hours.filter((candidate) => {
          const diff = Math.abs(candidate - hour);
          return Math.min(diff, 24 - diff) <= tolerance;
        }).length;
        maxNearSameHour = Math.max(maxNearSameHour, near);
      }
      const minDays = Number(settings.noiseMinDays ?? 3);
      const minOccurrences = Number(settings.noiseMinOccurrences ?? 5);
      const scheduled = first.category === "noise" || first.alertname.toLowerCase().includes("synthetic");
      const dailyRecurring =
        days.size >= minDays && maxNearSameHour >= minDays && maxNearSameHour / entries.length >= 0.6;
      const highFrequency =
        entries.length >= minOccurrences &&
        (first.severity === "low" || scheduled) &&
        (first.category === "noise" || entries.length >= Math.max(10, minOccurrences * 2));
      if (!dailyRecurring && !highFrequency) continue;

      const patternType = dailyRecurring ? "daily_recurring" : "high_frequency";
      const recommendation = scheduled || first.category === "noise" ? "template_only" : "batch_digest";
      const window = hourWindow(hours);
      const summary = dailyRecurring
        ? `该告警在最近 ${days.size} 天中于 ${window} 附近重复出现 ${entries.length} 次，峰值时段固定且无 critical 升级，建议模板直返并进入每日摘要。`
        : `该告警近 ${lookbackDays} 天出现 ${entries.length} 次，属于高频低风险噪声，建议去重合并并按批摘要处理。`;
      findings.push({
        fingerprint,
        service: first.service,
        alertname: first.alertname,
        category: first.category,
        severity,
        pattern_type: patternType,
        days_seen: days.size,
        occurrences: entries.length,
        typical_window: window,
        recommendation,
        summary,
        first_seen_at: entries[0].received_at,
        last_seen_at: entries.at(-1).received_at
      });
    }

    const existing = new Map(
      this.db.all("SELECT id, fingerprint, status FROM noise_findings").map((row) => [row.fingerprint, row])
    );
    const ts = nowIso();
    for (const finding of findings) {
      const current = existing.get(finding.fingerprint);
      const id = current?.id ?? newId("noise");
      const status = current?.status ?? "candidate";
      this.db.run(
        `INSERT INTO noise_findings(
          id, fingerprint, service, alertname, category, severity, pattern_type,
          days_seen, occurrences, typical_window, recommendation, summary, status,
          first_seen_at, last_seen_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(fingerprint) DO UPDATE SET
          service = excluded.service, alertname = excluded.alertname, category = excluded.category,
          severity = excluded.severity, pattern_type = excluded.pattern_type, days_seen = excluded.days_seen,
          occurrences = excluded.occurrences, typical_window = excluded.typical_window,
          recommendation = excluded.recommendation, summary = excluded.summary,
          status = excluded.status, first_seen_at = excluded.first_seen_at,
          last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at`,
        [
          id,
          finding.fingerprint,
          finding.service,
          finding.alertname,
          finding.category,
          finding.severity,
          finding.pattern_type,
          finding.days_seen,
          finding.occurrences,
          finding.typical_window,
          finding.recommendation,
          finding.summary,
          status,
          finding.first_seen_at,
          finding.last_seen_at,
          ts,
          ts
        ]
      );
    }
    this.db.setSetting("noiseLastScanAt", ts);
    this.eventBus?.emit("noise", { scanned: findings.length, at: ts });
    return this.list();
  }

  list() {
    const active = new Set(
      this.db
        .all("SELECT fingerprint FROM noise_findings WHERE status != 'dismissed'")
        .map((row) => row.fingerprint)
    );
    return this.db
      .all(
        `SELECT * FROM noise_findings
         WHERE fingerprint IN (${[...active].map(() => "?").join(",") || "''"})
         ORDER BY occurrences DESC, updated_at DESC`
      , [...active])
      .map((row) => this.hydrate(row));
  }

  findForFingerprint(fingerprint) {
    const row = this.db.get(
      "SELECT * FROM noise_findings WHERE fingerprint = ? AND status != 'dismissed'",
      [fingerprint]
    );
    if (!row) return null;
    return {
      id: row.id,
      service: row.service,
      alertname: row.alertname,
      patternType: row.pattern_type,
      daysSeen: row.days_seen,
      occurrences: row.occurrences,
      typicalWindow: row.typical_window,
      recommendation: row.recommendation,
      summary: row.summary
    };
  }

  setStatus(id, status) {
    this.db.run("UPDATE noise_findings SET status = ?, updated_at = ? WHERE id = ?", [
      status,
      nowIso(),
      id
    ]);
    return this.hydrate(this.db.get("SELECT * FROM noise_findings WHERE id = ?", [id]));
  }
}
