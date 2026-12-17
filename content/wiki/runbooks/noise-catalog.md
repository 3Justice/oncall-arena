---
id: wiki-noise-catalog
title: Known Noise Catalog
type: wiki
tags: noise, synthetic, scheduled, maintenance, warmup, template
services: edge-gateway, checkout-api, mysql-orders
categories: noise
---

# Known Noise Catalog

These patterns should be answered from local policy or a template without invoking a deep Agent run:

1. **Nightly synthetic probe:** `SyntheticProbeLatency` from staging, low severity, single sample.
2. **Autoscaler warm-up:** `WarmupLatency` during a declared scale-out window.
3. **Backup job duration:** `BackupJobSlow` on mysql-orders outside business hours, no query latency change.
4. **Daily low-severity jitter:** repeated at the same hour for at least 3 days with no customer impact.

When severity becomes critical or production user impact is present, template bypass rules must escalate to deep analysis.
