import { classifyAlert } from "../core/classifier.js";
import { newId, nowIso, toJson } from "../core/utils.js";
import { SCENARIOS } from "../demo/scenarios.js";
import { buildFingerprint, normalizeAlert } from "./gateway.js";

const L2_ALERT = {
  source: "prometheus",
  service: "checkout-api",
  alertname: "CheckoutClientErrorRate",
  severity: "medium",
  message: "checkout-api 4xx rate elevated to 3.2% over 5m; downstream health unchanged.",
  labels: { env: "prod", region: "cn-sh", team: "checkout", category: "errors" }
};

export class DemoBootstrap {
  constructor({ db, gateway, noise, demoState }) {
    this.db = db;
    this.gateway = gateway;
    this.noise = noise;
    this.demoState = demoState;
  }

  insertHistoricalNoise(alerts) {
    const base = new Date();
    base.setUTCMinutes(0, 0, 0);
    base.setUTCHours(Math.max(0, base.getUTCHours() - 2));
    const timestamps = [];
    for (let day = 1; day <= 5; day += 1) {
      timestamps.push(new Date(base.getTime() - day * 86400000));
    }
    timestamps.push(new Date(base.getTime() - 2 * 86400000 + 9 * 60000));
    timestamps.push(new Date(base.getTime() - 4 * 86400000 + 11 * 60000));
    const template = alerts.find((item) => item.alertname.includes("Synthetic")) ?? alerts[0];
    if (!template) return 0;
    for (const timestamp of timestamps) {
      const alert = normalizeAlert({
        ...template,
        externalId: `seed-noise-${timestamp.getTime()}`
      });
      const classification = classifyAlert(alert);
      const fingerprint = buildFingerprint(alert, classification);
      this.db.run(
        `INSERT INTO alerts(
          id, external_id, fingerprint, source, service, alertname, category, severity, message,
          labels, value, status, incident_id, received_at, processed_at, deduped, processing_action, classification
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'resolved', NULL, ?, ?, 1, 'historical_noise_seed', ?)`,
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
          timestamp.toISOString(),
          timestamp.toISOString(),
          toJson(classification)
        ]
      );
    }
    return timestamps.length;
  }

  ageIncident(incidentId, minutes) {
    if (!incidentId) return;
    const target = new Date(Date.now() - minutes * 60000).toISOString();
    this.db.run(
      `UPDATE incidents SET first_seen_at = ?, created_at = ?, last_seen_at = ?, completed_at = ?, updated_at = ?
       WHERE id = ?`,
      [target, target, target, target, target, incidentId]
    );
    this.db.run("UPDATE alerts SET received_at = ?, processed_at = ? WHERE incident_id = ?", [
      target,
      target,
      incidentId
    ]);
  }

  async seedIfNeeded() {
    if (this.db.getSetting("seeded_v1", false)) return { seeded: false };
    const scenarioAlerts = Object.values(SCENARIOS).map((scenario) => scenario.alert);
    this.insertHistoricalNoise(scenarioAlerts);
    this.noise.scan();
    const incidentIds = [];

    this.demoState.set("slow-query");
    const slow = await this.gateway.ingestAlert(SCENARIOS["slow-query"].alert, {
      scenarioId: "slow-query",
      waitForDeep: true
    });
    incidentIds.push(slow.incidentId);

    this.demoState.set("bad-canary");
    const canary = await this.gateway.ingestAlert(SCENARIOS["bad-canary"].alert, {
      scenarioId: "bad-canary",
      waitForDeep: true
    });
    incidentIds.push(canary.incidentId);

    this.demoState.clear();
    const medium = await this.gateway.ingestAlert(L2_ALERT, { waitForDeep: true });
    incidentIds.push(medium.incidentId);

    this.demoState.set("synthetic-noise");
    const noise = await this.gateway.ingestAlert(SCENARIOS["synthetic-noise"].alert, {
      scenarioId: "synthetic-noise",
      waitForDeep: true
    });
    incidentIds.push(noise.incidentId);

    const ages = [38, 27, 18, 12];
    for (let i = 0; i < incidentIds.length; i += 1) this.ageIncident(incidentIds[i], ages[i]);
    this.demoState.set("slow-query");
    this.noise.scan();
    this.db.setSetting("seeded_v1", true);
    this.db.setSetting("seededAt", nowIso());
    return {
      seeded: true,
      incidentIds,
      noiseFindings: this.noise.list().length
    };
  }
}
