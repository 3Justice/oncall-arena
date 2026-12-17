---
id: wiki-oncall-response
title: Oncall Response Playbook
type: wiki
tags: oncall, triage, evidence, safety, report, workflow
categories: latency, resource, queue, deployment, cache, errors
---

# Oncall Response Playbook

## Three-tier handling

1. **L1 Template:** known noise, scheduled alerts or deduplicated bursts. Return a template immediately and allocate no model calls.
2. **L2 Fast triage:** single medium/low-risk event or backpressure mode. Produce a short, evidence-aware summary only.
3. **L3 Deep investigation:** critical/high-impact incidents. Run bounded tools across topology, metrics, logs, traces, deploys, config and knowledge.

## Evidence rules

- Every root-cause claim must cite at least one tool observation.
- Prefer the smallest set of tools that separates competing hypotheses.
- Repeated identical tool calls are redundant unless new time-window data is requested.
- Do not propose production mutations before the immediate rollback or containment step.

## Report structure

1. Current impact and affected user journey.
2. Root cause with cited evidence.
3. Immediate containment or rollback.
4. Verification signal.
5. Prevention and follow-up.
