import fs from "node:fs";
import path from "node:path";
import { nowIso } from "./utils.js";

export class DemoStateStore {
  constructor(runtimeDir) {
    this.file = path.join(runtimeDir, "demo-state.json");
    fs.mkdirSync(runtimeDir, { recursive: true });
  }

  get() {
    try {
      const value = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return {
        scenarioId: value.scenarioId ?? null,
        active: Boolean(value.active && value.scenarioId),
        startedAt: value.startedAt ?? null
      };
    } catch {
      return { scenarioId: null, active: false, startedAt: null };
    }
  }

  set(scenarioId) {
    const state = {
      scenarioId,
      active: Boolean(scenarioId),
      startedAt: scenarioId ? nowIso() : null
    };
    fs.writeFileSync(this.file, JSON.stringify(state, null, 2));
    return state;
  }

  clear() {
    return this.set(null);
  }
}
