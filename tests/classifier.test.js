import test from "node:test";
import assert from "node:assert/strict";
import { classifyAlert, normalizeSeverity } from "../src/core/classifier.js";

test("classifies common incident families and normalizes severity", () => {
  const slowQuery = classifyAlert({
    service: "checkout-api",
    alertname: "CheckoutP99LatencyHigh",
    severity: "critical",
    message: "Slow query duration=2.1s rows_examined=482000 Using filesort"
  });
  assert.equal(slowQuery.category, "latency");
  assert.equal(slowQuery.severity, "critical");

  const canary = classifyAlert({
    service: "payment-service",
    alertname: "Payment5xxRateHigh",
    severity: "p0",
    message: "canary rollout payment-service v2.18.3 increased 5xx rate to 16.8%"
  });
  assert.equal(canary.category, "deployment");
  assert.equal(canary.severity, "critical");

  const poison = classifyAlert({
    service: "notification-worker",
    alertname: "NotificationConsumerLagGrowing",
    severity: "warning",
    message: "partition 3 poison message retry loop, consumer lag growing",
    labels: { category: "queue" }
  });
  assert.equal(poison.category, "queue");
  assert.equal(poison.severity, "medium");

  const cache = classifyAlert({
    service: "edge-gateway",
    alertname: "EdgeGatewayLatencyHigh",
    severity: "high",
    message: "redis cache hit ratio collapsed and hot keys mass expire",
    labels: { category: "cache" }
  });
  assert.equal(cache.category, "cache");

  const noise = classifyAlert({
    service: "edge-gateway",
    alertname: "NightlyHeartbeatJitter",
    severity: "info",
    message: "scheduled synthetic probe warning",
    labels: { probe: "nightly", scheduled: "02:00" }
  });
  assert.equal(noise.category, "noise");
  assert.equal(noise.severity, "low");

  assert.equal(normalizeSeverity("SEV1"), "critical");
  assert.equal(normalizeSeverity("major"), "high");
  assert.equal(normalizeSeverity("warn"), "medium");
  assert.equal(normalizeSeverity("p4"), "low");
});
