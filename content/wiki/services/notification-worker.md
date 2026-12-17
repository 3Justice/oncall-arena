---
id: wiki-notification-worker
title: Notification Worker Service Card
type: wiki
tags: notification-worker, kafka, consumer, poison, dlq, offset
services: notification-worker, kafka-orders
categories: queue, errors
---

# Notification Worker

- **Tier:** 2
- **Owner:** growth
- **SLO:** consumer lag < 5,000 for 5 minutes; notification delay < 2 minutes
- **Upstream event stream:** kafka-orders, partition `order-events-3`

## Failure isolation

- Repeated failures at one offset with flat progress indicate a poison message.
- Redirect the offending message to a dead-letter topic, preserve payload and headers, then continue consumption.
- Replay from DLQ only after fixing schema compatibility; silent skipping is not acceptable.
- Verify that lag decreases and notification delay returns below SLO.
