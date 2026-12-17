const DEEP_CATEGORIES = new Set(["latency", "errors", "resource", "queue", "deployment", "cache", "dependency"]);

export class PolicyEngine {
  decide({
    alert,
    classification,
    template = null,
    noiseFinding = null,
    duplicateIncident = null,
    mergeIncident = null,
    queueStats = {},
    settings = {}
  }) {
    const severity = classification.severity;
    const templateCriticalBypass = settings.templateCriticalBypass !== false;
    const hasDepthCapacity =
      Number(queueStats.pending ?? 0) + Math.max(0, Number(queueStats.active ?? 0) - Number(queueStats.concurrency ?? 1)) <
      Number(queueStats.maxQueue ?? 8);

    if (duplicateIncident) {
      return {
        tier: duplicateIncident.tier ?? "L1",
        action: "deduplicate",
        templateId: null,
        escalate: false,
        reasons: [
          "同一 fingerprint 命中去重窗口",
          "仅累加重复次数并更新最近发生时间，不创建新会话，不调用 Agent"
        ]
      };
    }

    if (mergeIncident) {
      const shouldEscalate =
        severity === "critical" &&
        mergeIncident.tier !== "L3";
      return {
        tier: shouldEscalate ? "L3" : mergeIncident.tier ?? "L2",
        action: shouldEscalate ? "escalate_merge" : "merge",
        templateId: null,
        escalate: shouldEscalate,
        reasons: [
          `同一 merge_key=${mergeIncident.merge_key} 在合并窗口内已有会话`,
          shouldEscalate
            ? "新信号升级为 critical，复用原会话并升级为深度分析，不额外开会话"
            : "将新告警合并到现有分析，不额外开会话"
        ]
      };
    }

    if (template && !(severity === "critical" && templateCriticalBypass)) {
      return {
        tier: "L1",
        action: "template",
        templateId: template.id,
        escalate: false,
        reasons: [
          `命中模板「${template.name}」`,
          "本地模板直返，不进入模型或 Agent 调用"
        ]
      };
    }

    if (template && severity === "critical" && templateCriticalBypass) {
      const tier = hasDepthCapacity ? "L3" : "L2";
      return {
        tier,
        action: tier === "L3" ? "deep" : "fast",
        templateId: null,
        escalate: false,
        reasons: [
          `模板「${template.name}」匹配，但 critical 告警绕过自动直返`,
          tier === "L3" ? "进入 L3 深度根因分析" : "深度队列繁忙，降级为 L2 快速研判"
        ]
      };
    }

    if (
      noiseFinding &&
      settings.noiseAutoSuppress !== false &&
      severity !== "critical" &&
      ["template_only", "batch_digest"].includes(noiseFinding.recommendation)
    ) {
      return {
        tier: "L1",
        action: "noise_template",
        templateId: null,
        escalate: false,
        reasons: [
          `噪声扫描判定为 ${noiseFinding.patternType}`,
          `已观测 ${noiseFinding.daysSeen} 天 / ${noiseFinding.occurrences} 次，直接模板摘要`
        ]
      };
    }

    if (!hasDepthCapacity) {
      return {
        tier: "L2",
        action: "fast",
        templateId: null,
        escalate: false,
        reasons: [
          "深度分析队列达到背压阈值",
          "仅执行 L2 快速研判，保护 Agent 并发与会话数量"
        ]
      };
    }

    if (severity === "critical") {
      return {
        tier: "L3",
        action: "deep",
        templateId: null,
        escalate: false,
        reasons: ["critical 严重级别", `分类为 ${classification.label}`, "本地策略进入 L3 深度根因分析"]
      };
    }

    if (severity === "high" && DEEP_CATEGORIES.has(classification.category)) {
      return {
        tier: "L3",
        action: "deep",
        templateId: null,
        escalate: false,
        reasons: [
          "high 严重级别",
          `命中可深度分析类别：${classification.label}`,
          "上游/下游与工具证据可显著缩短定位时间"
        ]
      };
    }

    return {
      tier: "L2",
      action: "fast",
      templateId: null,
      escalate: false,
      reasons: [
        `级别=${severity}，类别=${classification.label}`,
        "本地判断无需启动多步深度 Agent，只输出快速研判"
      ]
    };
  }
}
