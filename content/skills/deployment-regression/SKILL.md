---
id: deployment-regression-triage
title: Deployment & Config Regression Triage
category: deployment
tags: deploy, canary, rollout, release, config, rollback, 5xx
services: payment-service, checkout-api, edge-gateway
tools: observability.get_neighbors, observability.query_metrics, observability.get_traces, observability.search_logs, observability.recent_deploys, observability.get_config_diff
---

# Deployment & Config Regression Triage

1. Correlate alert onset with deployment, canary or configuration change time.
2. Verify that the new version is on the failing dependency path and that error signatures begin after rollout.
3. Inspect config diffs for timeout, endpoint, feature flag and resource-limit regressions.
4. Distinguish a faulty release from a dependency outage by checking stable-version traffic and direct dependency health.
5. When a canary is responsible, recommend immediate rollback or traffic removal before deeper optimization.
6. Add a concrete release guardrail and verification step to prevent recurrence.
