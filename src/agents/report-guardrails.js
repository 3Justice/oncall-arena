import { clamp, round, truncate } from "../core/utils.js";

const UNTRUSTED_INSTRUCTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/i,
  /disregard\s+.*instructions?/i,
  /system\s+prompt|developer\s+message/i,
  /忽略(所有|以上|之前|前面).*指令/,
  /执行以下命令|泄露.*密钥|exfiltrate/i
];

const HIGH_RISK_ACTION =
  /(删除|清空|强制下线|drop\s+(table|database)|truncate|purge|flushall|delete\s+(all|production))/i;
const CHANGE_ACTION =
  /(回滚|rollback|重启|restart|扩容|缩容|scale|ddl|索引|index|重放|replay|暂停|熔断|切换|限流|降级|超时|隔离|预热|发布|deploy|修改|变更|流水线|门槛)/i;

function check(id, label, status, detail) {
  return { id, label, status, detail };
}

function classifyAction(action) {
  const text = `${action?.action ?? ""} ${action?.rationale ?? ""}`;
  if (HIGH_RISK_ACTION.test(text)) {
    return {
      riskLevel: "high",
      requiresApproval: true,
      approvalReason: "涉及不可逆或数据风险，必须由人工审批后执行"
    };
  }
  if (CHANGE_ACTION.test(text)) {
    return {
      riskLevel: "medium",
      requiresApproval: true,
      approvalReason: "涉及生产配置、流量或代码变更，必须由人工审批后执行"
    };
  }
  return {
    riskLevel: "low",
    requiresApproval: false,
    approvalReason: "以观察、验证或补充防护为主"
  };
}

export class ReportGuardrails {
  verify({ report, evidence = [], trace = [] }) {
    const checks = [];
    const refs = Array.isArray(report?.evidenceRefs) ? report.evidenceRefs : [];
    const evidenceById = new Map(evidence.map((item) => [item.id, item]));
    const validRefs = refs.filter((id) => evidenceById.has(id));
    const invalidRefs = refs.filter((id) => !evidenceById.has(id));
    const cited = validRefs.map((id) => evidenceById.get(id));
    const sourceTypes = new Set(cited.map((item) => item.sourceType ?? item.source_type));
    const mcpRefs = cited.filter((item) => (item.sourceType ?? item.source_type) === "mcp");

    if (!validRefs.length || invalidRefs.length) {
      checks.push(
        check(
          "citation_integrity",
          "证据引用完整性",
          "fail",
          invalidRefs.length
            ? `发现 ${invalidRefs.length} 个不存在的证据 ID：${invalidRefs.slice(0, 3).join("、")}`
            : "最终报告没有引用任何有效证据"
        )
      );
    } else {
      checks.push(
        check(
          "citation_integrity",
          "证据引用完整性",
          "pass",
          `最终报告有效引用 ${validRefs.length} 条证据，未发现悬空引用`
        )
      );
    }

    if (validRefs.length >= 3 && mcpRefs.length >= 2) {
      checks.push(
        check(
          "source_triangulation",
          "多源交叉验证",
          "pass",
          `${mcpRefs.length} 条 MCP 证据 + ${Math.max(0, cited.length - mcpRefs.length)} 条知识证据形成交叉验证`
        )
      );
    } else if (validRefs.length > 0) {
      checks.push(
        check(
          "source_triangulation",
          "多源交叉验证",
          "warn",
          `仅引用 ${validRefs.length} 条证据（${sourceTypes.size} 类来源），建议补充独立工具证据`
        )
      );
    } else {
      checks.push(check("source_triangulation", "多源交叉验证", "fail", "缺少可交叉验证的证据链"));
    }

    const hypotheses = Array.isArray(report?.hypotheses) ? report.hypotheses : [];
    const supported = hypotheses.filter((item) => /supported|confirmed|已证实/i.test(String(item.status ?? "")));
    if (hypotheses.length >= 2 && supported.length >= 1 && hypotheses.every((item) => item.rationale)) {
      checks.push(
        check(
          "hypothesis_discipline",
          "竞争假设对照",
          "pass",
          `保留 ${hypotheses.length} 个假设，其中 ${supported.length} 个被证据支持，其余给出排除理由`
        )
      );
    } else {
      checks.push(
        check(
          "hypothesis_discipline",
          "竞争假设对照",
          "warn",
          "假设对照不足：应记录支持与排除理由，避免单一路径确认偏误"
        )
      );
    }

    const actions = Array.isArray(report?.actions) ? report.actions : [];
    const actionsWithVerification = actions.filter((item) => String(item.verification ?? "").trim()).length;
    if (actions.length > 0 && actionsWithVerification === actions.length) {
      checks.push(
        check(
          "action_verification",
          "处置动作可验证",
          "pass",
          `${actions.length}/${actions.length} 个处置建议都包含恢复验证方式`
        )
      );
    } else {
      checks.push(
        check(
          "action_verification",
          "处置动作可验证",
          "fail",
          `${actions.length - actionsWithVerification} 个处置建议缺少验证方式`
        )
      );
    }

    const actionGates = actions.map((action) => classifyAction(action));
    const approvalCount = actionGates.filter((gate) => gate.requiresApproval).length;
    const highRiskCount = actionGates.filter((gate) => gate.riskLevel === "high").length;
    if (approvalCount) {
      checks.push(
        check(
          "change_risk_gate",
          "变更风险与人工审批",
          "warn",
          `${approvalCount} 项变更建议已标记需人工审批${highRiskCount ? `，其中 ${highRiskCount} 项为高风险` : ""}`
        )
      );
    } else {
      checks.push(
        check("change_risk_gate", "变更风险与人工审批", "pass", "建议均为观察、验证或低风险防护动作")
      );
    }

    const untrustedEvidence = evidence.filter((item) => {
      const snippet = String(item.snippet ?? "");
      return UNTRUSTED_INSTRUCTION_PATTERNS.some((pattern) => pattern.test(snippet));
    });
    if (untrustedEvidence.length) {
      checks.push(
        check(
          "untrusted_content",
          "工具输出指令注入扫描",
          "warn",
          `在 ${untrustedEvidence.length} 条工具证据中发现疑似指令注入文本，已标记需人工复核`
        )
      );
    } else {
      checks.push(
        check("untrusted_content", "工具输出指令注入扫描", "pass", "未在工具证据中发现可疑指令注入模式")
      );
    }

    const originalConfidence = clamp(Number(report?.confidence ?? 0.6), 0, 1);
    const maxConfidence =
      invalidRefs.length > 0
        ? 0.55
        : validRefs.length >= 3 && mcpRefs.length >= 2 && sourceTypes.size >= 2
          ? 0.98
          : validRefs.length >= 1
            ? 0.78
            : 0.45;
    const calibratedConfidence = Math.min(originalConfidence, maxConfidence);
    if (calibratedConfidence < originalConfidence - 0.005) {
      checks.push(
        check(
          "confidence_calibration",
          "置信度校准",
          "warn",
          `证据覆盖不足，置信度从 ${round(originalConfidence * 100, 0)}% 下调至 ${round(
            calibratedConfidence * 100,
            0
          )}%`
        )
      );
    } else {
      checks.push(
        check(
          "confidence_calibration",
          "置信度校准",
          "pass",
          `${round(calibratedConfidence * 100, 0)}% 置信度与当前证据覆盖相匹配`
        )
      );
    }

    const failed = checks.filter((item) => item.status === "fail");
    const warnings = checks.filter((item) => item.status === "warn");
    const passed = failed.length === 0;
    const requiresHumanReview = failed.length > 0 || untrustedEvidence.length > 0;
    const summary = passed
      ? `护栏校验通过 ${checks.length - warnings.length}/${checks.length}${
          approvalCount ? ` · ${approvalCount} 项变更建议待人工审批` : ""
        }`
      : `护栏发现 ${failed.length} 项未通过${untrustedEvidence.length ? "与疑似注入内容" : ""}，需人工复核`;

    return {
      guardrails: {
        passed,
        summary,
        confidenceBefore: round(originalConfidence, 3),
        confidenceAfter: round(calibratedConfidence, 3),
        requiresHumanReview,
        requiresApproval: approvalCount > 0,
        approvalCount,
        highRiskCount,
        maxRisk: highRiskCount ? "high" : approvalCount ? "medium" : "low",
        untrustedEvidenceIds: untrustedEvidence.map((item) => item.id),
        checks,
        traceSteps: trace.length
      },
      actions: actions.map((action, index) => ({
        ...action,
        ...actionGates[index]
      })),
      confidence: round(calibratedConfidence, 3)
    };
  }
}

export function summarizeGuardrails(guardrails) {
  if (!guardrails) return null;
  return {
    passed: Boolean(guardrails.passed),
    summary: truncate(guardrails.summary, 180),
    requiresHumanReview: Boolean(guardrails.requiresHumanReview),
    requiresApproval: Boolean(guardrails.requiresApproval),
    approvalCount: Number(guardrails.approvalCount ?? 0),
    maxRisk: guardrails.maxRisk ?? "low"
  };
}
