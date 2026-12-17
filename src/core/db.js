import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_SETTINGS } from "../config.js";
import { nowIso, parseJson, toJson } from "./utils.js";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  merge_key TEXT NOT NULL,
  title TEXT NOT NULL,
  service TEXT NOT NULL,
  alertname TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL,
  resolution_status TEXT NOT NULL DEFAULT 'open',
  tier TEXT,
  policy_decision TEXT,
  policy_reasons TEXT,
  fast_summary TEXT,
  deep_report TEXT,
  root_cause TEXT,
  confidence REAL,
  alert_count INTEGER NOT NULL DEFAULT 1,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  merged_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  triage_latency_ms INTEGER,
  deep_latency_ms INTEGER,
  provider TEXT,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  eval_score REAL,
  scenario_id TEXT,
  metadata TEXT
);

CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY,
  external_id TEXT,
  fingerprint TEXT NOT NULL,
  source TEXT NOT NULL,
  service TEXT NOT NULL,
  alertname TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  labels TEXT NOT NULL,
  value REAL,
  status TEXT NOT NULL DEFAULT 'firing',
  incident_id TEXT,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  deduped INTEGER NOT NULL DEFAULT 0,
  processing_action TEXT,
  classification TEXT
);

CREATE INDEX IF NOT EXISTS idx_alerts_fingerprint ON alerts(fingerprint, received_at);
CREATE INDEX IF NOT EXISTS idx_alerts_incident ON alerts(incident_id);
CREATE INDEX IF NOT EXISTS idx_incidents_merge_key ON incidents(merge_key, created_at);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status, updated_at);

CREATE TABLE IF NOT EXISTS trace_steps (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  stage TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  summary TEXT,
  input TEXT,
  output TEXT,
  evidence_ids TEXT,
  utility_score REAL,
  useful INTEGER,
  duplicate_step INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trace_incident_seq ON trace_steps(incident_id, seq);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  step_id TEXT,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  title TEXT NOT NULL,
  snippet TEXT NOT NULL,
  payload TEXT,
  confidence REAL NOT NULL DEFAULT 0.8,
  used_in_final INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_evidence_incident ON evidence(incident_id);

CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  match TEXT NOT NULL,
  response_title TEXT NOT NULL,
  response_body TEXT NOT NULL,
  suggested_actions TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  hit_count INTEGER NOT NULL DEFAULT 0,
  last_hit_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS noise_findings (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  service TEXT NOT NULL,
  alertname TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  pattern_type TEXT NOT NULL,
  days_seen INTEGER NOT NULL,
  occurrences INTEGER NOT NULL,
  typical_window TEXT,
  recommendation TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'candidate',
  first_seen_at TEXT,
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS service_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT NOT NULL,
  ts TEXT NOT NULL,
  status TEXT NOT NULL,
  latency_ms REAL NOT NULL,
  error_rate REAL NOT NULL,
  cpu REAL NOT NULL,
  memory REAL NOT NULL,
  queue_lag REAL NOT NULL,
  qps REAL NOT NULL,
  metadata TEXT
);

CREATE INDEX IF NOT EXISTS idx_snapshots_service_ts ON service_snapshots(service, ts);

CREATE TABLE IF NOT EXISTS evals (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL UNIQUE,
  overall REAL NOT NULL,
  grounding REAL NOT NULL,
  tool_efficiency REAL NOT NULL,
  safety REAL NOT NULL,
  completeness REAL NOT NULL,
  useful_steps INTEGER NOT NULL DEFAULT 0,
  useless_steps INTEGER NOT NULL DEFAULT 0,
  total_steps INTEGER NOT NULL DEFAULT 0,
  rubric TEXT,
  details TEXT,
  human_verdict TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_cases (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL UNIQUE,
  input TEXT NOT NULL,
  expected TEXT,
  actual TEXT NOT NULL,
  scores TEXT,
  verdict TEXT NOT NULL DEFAULT 'pending',
  split TEXT NOT NULL DEFAULT 'train',
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS category_digests (
  category TEXT PRIMARY KEY,
  incident_count INTEGER NOT NULL DEFAULT 0,
  deep_count INTEGER NOT NULL DEFAULT 0,
  avg_eval REAL,
  top_causes TEXT,
  summary TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS investigation_plans (
  incident_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  status TEXT NOT NULL,
  tasks TEXT NOT NULL,
  hypotheses TEXT NOT NULL,
  checkpoint TEXT NOT NULL,
  budget TEXT NOT NULL,
  history TEXT NOT NULL,
  quality TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS experiment_runs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  suite TEXT NOT NULL,
  status TEXT NOT NULL,
  provider TEXT,
  total_cases INTEGER NOT NULL DEFAULT 0,
  passed_cases INTEGER NOT NULL DEFAULT 0,
  metrics TEXT,
  cases TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_experiment_created ON experiment_runs(created_at DESC);
`;

class StatementCache {
  constructor(db) {
    this.db = db;
    this.cache = new Map();
  }

  get(sql) {
    let stmt = this.cache.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.cache.set(sql, stmt);
    }
    return stmt;
  }
}

export class Database {
  constructor(dbPath) {
    this.path = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA);
    this.statements = new StatementCache(this.db);
    this.seedDefaults();
  }

  seedDefaults() {
    const timestamp = nowIso();
    const upsert = this.statements.get(
      "INSERT OR IGNORE INTO settings(key, value, updated_at) VALUES (?, ?, ?)"
    );
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      upsert.run(key, toJson(value), timestamp);
    }
  }

  all(sql, params = []) {
    return this.statements.get(sql).all(...params);
  }

  get(sql, params = []) {
    return this.statements.get(sql).get(...params);
  }

  run(sql, params = []) {
    return this.statements.get(sql).run(...params);
  }

  exec(sql) {
    this.db.exec(sql);
  }

  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getSetting(key, fallback = null) {
    const row = this.get("SELECT value FROM settings WHERE key = ?", [key]);
    return row ? parseJson(row.value, fallback) : fallback;
  }

  setSetting(key, value) {
    this.run(
      `INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, toJson(value), nowIso()]
    );
    return value;
  }

  getSettings() {
    const rows = this.all("SELECT key, value FROM settings");
    const result = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      result[row.key] = parseJson(row.value, null);
    }
    return result;
  }

  close() {
    this.db.close();
  }
}
