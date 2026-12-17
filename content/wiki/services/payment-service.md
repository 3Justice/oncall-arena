---
id: wiki-payment-service
title: Payment Service Service Card
type: wiki
tags: payment-service, payment, canary, 5xx, timeout, deploy
services: payment-service
categories: deployment, errors, dependency
---

# Payment Service

- **Tier:** 1
- **Owner:** payments
- **SLO:** authorization success > 99.5%, p99 < 900ms
- **Upstream:** checkout-api
- **Downstream:** provider gateway and mysql-orders

## Release guardrails

- Canary traffic must remain below 5% for the first observation window.
- A config diff to upstream timeout or endpoint requires automatic rollback review.
- 5xx or connection-refused spikes after a canary should trigger immediate traffic removal, not extended diagnosis.

## Known symptom

A 5xx spike isolated to one newly deployed version with connection-refused logs is a release regression until proven otherwise.
