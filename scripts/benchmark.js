#!/usr/bin/env node
import { runBenchmarkSuite } from "../src/services/benchmark-suite.js";

const includeFailed = process.argv.includes("--json");

runBenchmarkSuite({ providerMode: "rule", suite: "core-5" })
  .then((result) => {
    if (includeFailed) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("");
      console.log("  OncallArena  ·  Core fault regression suite");
      console.log("");
      for (const item of result.cases) {
        const score = item.evaluation?.overall ?? 0;
        const mark = item.passed ? "PASS" : "FAIL";
        console.log(
          `  ${mark.padEnd(4)}  ${item.id.padEnd(16)}  eval=${score.toFixed(2)}  guardrail=${
            item.guardrails?.passed ? "pass" : "review"
          }  tools=${item.toolCalls}  ${item.durationMs}ms`
        );
      }
      console.log("");
      console.log(
        `  ${result.passedCases}/${result.totalCases} passed · avg eval ${result.metrics.averageEval.toFixed(
          2
        )} · grounding ${result.metrics.grounding.toFixed(2)} · tools ${result.metrics.averageToolCalls} · ${result.durationMs}ms`
      );
      console.log("");
    }
    process.exitCode = result.passedCases === result.totalCases ? 0 : 1;
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
