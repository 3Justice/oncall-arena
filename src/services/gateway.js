import { classifyAlert, SEVERITY_ORDER } from "../core/classifier.js";
import { newId, nowIso, parseJson, sha1, toJson } from "../core/utils.js";

const NON_ENTITY_LABELS = new Set([
  "team",
  "owner",
  "category",
  "scheduled",
  "probe",
  "signal",
  "description",
  "runbook",
  "dashboard",
  "severity"
]);

function normalizeLabels(labels) {
  if (!labels) return {};
  if (typeof labels === "string") {
    try {
      return JSON.parse(labels);
    } catch {
      return {};
    }
  }
  return { ...labels };
}

export function normalizeAlert(input = {}) {
  const labels = normalizeLabels(input.labels);
  const rawSeverity = input.severity ?? labels.severity ?? "medium";
  return {
    externalId: input.externalId ?? input.id ?? null,
    source: String(input.source ?? input.labels?.source ?? "manual").trim() || "manual",
    service: String(input.service ?? labels.service ?? "unknown").trim() || "unknown",
    alertname: String(input.alertname ?? input.name ?? "UnknownAlert").trim() || "UnknownAlert",
    severity: rawSeverity,
    message: String(input.message ?? input.summary ?? ""),
    labels,
    value: input.value === undefined || input.value === null ? null : Number(input.value)
  };
}

export function buildFingerprint(alert, classification) {
  const entity = Object.keys(alert.labels ?? {})
    .filter((key) => !NON_ENTITY_LABELS.has(key))
    .sort()
    .map((key) => `${key}=${String(alert.labels[key])}`)
    .join("&");
  const severity = classification?.severity ?? alert.severity ?? "medium";
  return sha1(
    [alert.source, alert.service, alert.alertname, severity, entity].join("|")
  );
}

export class Gateway {
  constructor({
    db,
    eventBus,
    policy,
    templates,
    noise,
    queue,
    engine,
    incidents,
    demoState
  }) {
    this.db = db;
    this.eventBus = eventBus;
    this.policy = policy;
    this.templates = templates;
    this.noise = noise;
    this.queue = queue;
    this.engine = engine;
    this.incidents = incidents;
    this.demoState = demoState;
  }

  async ingestAlert(input, options = {}) {
    const alert = normalizeAlert(input);
    const classification = classifyAlert(alert);
    const fingerprint = buildFingerprint(alert, classification);
    const mergeKey = `${alert.service}:${classification.category}`;
    const settings = this.db.getSettings();
    const now = nowIso();
    const dedupeSince = new Date(Date.now() - Number(settings.dedupeWindowMinutes ?? 10) * 60000).toISOString();
    const mergeSince = new Date(Date.now() - Number(settings.mergeWindowMinutes ?? 15) * 60000).toISOString();

    const duplicateRow = this.db.get(
      `SELECT a.incident_id FROM alerts a JOIN incidents i ON i.id = a.incident_id
       WHERE a.fingerprint = ? AND a.received_at >= ?
       ORDER BY a.received_at DESC LIMIT 1`,
      [fingerprint, dedupeSince]
    );
    const duplicateIncident = duplicateRow
      ? this.db.get("SELECT * FROM incidents WHERE id = ?", [duplicateRow.incident_id])
      : null;
    const mergeIncident = duplicateIncident
      ? null
      : this.db.get(
          `SELECT * FROM incidents
           WHERE merge_key = ? AND created_at >= ? AND status NOT IN ('closed', 'ignored')
           ORDER BY created_at DESC LIMIT 1`,
          [mergeKey, mergeSince]
        );
    const template = this.templates.match(alert, classification);
    const noiseFinding = this.noise.findForFingerprint(fingerprint);
    const decision = this.policy.decide({
      alert,
      classification,
      template,
      noiseFinding,
      duplicateIncident,
      mergeIncident,
      queueStats: this.queue.stats(),
      settings
    });

    if (decision.action === "deduplicate" && duplicateIncident) {
      this.db.run(
        `INSERT INTO alerts(
          id, external_id, fingerprint, source, service, alertname, category, severity, message,
          labels, value, status, incident_id, received_at, processed_at, deduped, processing_action, classification
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'firing', ?, ?, ?, 1, 'deduplicate', ?)`,
        [
          newId("alert"),
          alert.externalId,
          fingerprint,
          alert.source,
          alert.service,
          alert.alertname,
          classification.category,
          classification.severity,
          alert.message,
          toJson(alert.labels),
          alert.value,
          duplicateIncident.id,
          now,
          now,
          toJson(classification)
        ]
      );
      this.db.run(
        `UPDATE incidents SET alert_count = alert_count + 1, duplicate_count = duplicate_count + 1,
           last_seen_at = ?, updated_at = ? WHERE id = ?`,
        [now, now, duplicateIncident.id]
      );
      this.eventBus?.emit("alert.ingested", {
        incidentId: duplicateIncident.id,
        action: "deduplicate",
        tier: duplicateIncident.tier,
        deduped: true
      });
      this.incidents.emitUpdated(duplicateIncident.id, { stage: "deduplicated" });
      return {
        accepted: true,
        created: false,
        deduped: true,
        merged: false,
        action: "deduplicate",
        tier: duplicateIncident.tier,
        incidentId: duplicateIncident.id,
        incident: this.incidents.get(duplicateIncident.id)
      };
    }

    if (mergeIncident && ["merge", "escalate_merge"].includes(decision.action)) {
      const alertId = newId("alert");
      const mergedSeverity =
        (SEVERITY_ORDER[classification.severity] ?? 0) > (SEVERITY_ORDER[mergeIncident.severity] ?? 0)
          ? classification.severity
          : mergeIncident.severity;
      this.db.transaction(() => {
        this.db.run(
          `INSERT INTO alerts(
            id, external_id, fingerprint, source, service, alertname, category, severity, message,
            labels, value, status, incident_id, received_at, processed_at, deduped, processing_action, classification
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'firing', ?, ?, ?, 0, ?, ?)`,
          [
            alertId,
            alert.externalId,
            fingerprint,
            alert.source,
            alert.service,
            alert.alertname,
            classification.category,
            classification.severity,
            alert.message,
            toJson(alert.labels),
            alert.value,
            mergeIncident.id,
            now,
            now,
            decision.action,
            toJson(classification)
          ]
        );
        this.db.run(
          `UPDATE incidents SET alert_count = alert_count + 1, merged_count = merged_count + 1,
             severity = ?, last_seen_at = ?, updated_at = ?, policy_decision = ?, policy_reasons = ?
           WHERE id = ?`,
          [
            mergedSeverity,
            now,
            now,
            decision.action,
            toJson(decision.reasons),
            mergeIncident.id
          ]
        );
      });
      if (decision.escalate) {
        this.db.run(
          `UPDATE incidents SET tier = 'L3', status = 'queued', resolution_status = 'open', completed_at = NULL, updated_at = ?
           WHERE id = ?`,
          [now, mergeIncident.id]
        );
        const existing = this.incidents.get(mergeIncident.id);
        const { fastPromise, jobPromise } = this.engine.launchL3({
          incident: existing,
          alert,
          classification,
          decision
        });
        await fastPromise;
        if (options.waitForDeep) await jobPromise;
      } else {
        this.incidents.emitUpdated(mergeIncident.id, { stage: "merged" });
      }
      this.eventBus?.emit("alert.ingested", {
        incidentId: mergeIncident.id,
        action: decision.action,
        tier: decision.tier,
        merged: true
      });
      return {
        accepted: true,
        created: false,
        deduped: false,
        merged: true,
        escalated: Boolean(decision.escalate),
        action: decision.action,
        tier: decision.tier,
        incidentId: mergeIncident.id,
        incident: this.incidents.get(mergeIncident.id)
      };
    }

    const incidentId = newId("inc");
    const alertId = newId("alert");
    const scenarioId = options.scenarioId ?? input.scenarioId ?? null;
    const initialStatus = decision.tier === "L3" ? "queued" : "investigating";
    const metadata = {
      classification: {
        category: classification.category,
        label: classification.label,
        confidence: classification.confidence,
        reasons: classification.reasons,
        scores: classification.scores
      },
      matchedTemplateId: template?.id ?? null,
      matchedNoiseFindingId: noiseFinding?.id ?? null,
      fingerprint,
      mergeKey
    };
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO incidents(
          id, merge_key, title, service, alertname, category, severity, status, resolution_status,
          tier, policy_decision, policy_reasons, alert_count, duplicate_count, merged_count,
          first_seen_at, last_seen_at, created_at, updated_at, scenario_id, metadata
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, 1, 0, 0, ?, ?, ?, ?, ?, ?)`,
        [
          incidentId,
          mergeKey,
          alert.alertname,
          alert.service,
          alert.alertname,
          classification.category,
          classification.severity,
          initialStatus,
          decision.tier,
          decision.action,
          toJson(decision.reasons),
          now,
          now,
          now,
          now,
          scenarioId,
          toJson(metadata)
        ]
      );
      this.db.run(
        `INSERT INTO alerts(
          id, external_id, fingerprint, source, service, alertname, category, severity, message,
          labels, value, status, incident_id, received_at, processed_at, deduped, processing_action, classification
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'firing', ?, ?, ?, 0, ?, ?)`,
        [
          alertId,
          alert.externalId,
          fingerprint,
          alert.source,
          alert.service,
          alert.alertname,
          classification.category,
          classification.severity,
          alert.message,
          toJson(alert.labels),
          alert.value,
          incidentId,
          now,
          now,
          decision.action,
          toJson(classification)
        ]
      );
    });
    const created = this.incidents.get(incidentId);
    this.eventBus?.emit("incident.created", {
      incidentId,
      service: alert.service,
      tier: decision.tier,
      severity: classification.severity
    });

    if (decision.tier === "L1") {
      await this.engine.handleL1({
        incident: created,
        alert,
        classification,
        decision,
        template,
        noiseFinding
      });
    } else if (decision.tier === "L2") {
      await this.engine.handleL2({
        incident: created,
        alert,
        classification,
        decision
      });
    } else {
      const { fastPromise, jobPromise } = this.engine.launchL3({
        incident: created,
        alert,
        classification,
        decision
      });
      await fastPromise;
      if (options.waitForDeep) await jobPromise;
    }
    this.eventBus?.emit("alert.ingested", {
      incidentId,
      action: decision.action,
      tier: decision.tier
    });
    return {
      accepted: true,
      created: true,
      deduped: false,
      merged: false,
      action: decision.action,
      tier: decision.tier,
      incidentId,
      incident: this.incidents.get(incidentId)
    };
  }

  async ingestMany(inputs, options = {}) {
    const results = await Promise.all(inputs.map((input) => this.ingestAlert(input, options)));
    const summary = {
      accepted: results.length,
      created: results.filter((item) => item.created).length,
      deduplicated: results.filter((item) => item.deduped).length,
      merged: results.filter((item) => item.merged).length,
      escalated: results.filter((item) => item.escalated).length,
      incidentIds: [...new Set(results.map((item) => item.incidentId))],
      tiers: results.reduce((acc, item) => {
        acc[item.tier] = (acc[item.tier] ?? 0) + (item.created ? 1 : 0);
        return acc;
      }, {})
    };
    return { ...summary, results };
  }
}
