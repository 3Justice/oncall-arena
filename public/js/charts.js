import { esc, fmtMs, severityLabel, statusLabel } from "./utils.js";

export function sparkline(values = [], options = {}) {
  const width = options.width ?? 76;
  const height = options.height ?? 24;
  const stroke = options.stroke ?? "#0071e3";
  const strokeWidth = options.strokeWidth ?? 1.6;
  const nums = (values ?? []).map(Number).filter(Number.isFinite);
  if (!nums.length) return "";
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const range = max - min || 1;
  const pad = 2.5;
  const points = nums
    .map((value, index) => {
      const x = nums.length === 1 ? width / 2 : pad + (index / (nums.length - 1)) * (width - pad * 2);
      const y = height - pad - ((value - min) / range) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return `<svg class="sparkline" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true"><polyline points="${points}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

export function scoreRing(score, options = {}) {
  const size = options.size ?? 84;
  const stroke = options.stroke ?? 7;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const normalized = Math.max(0, Math.min(1, Number(score) || 0));
  const dash = normalized * circumference;
  const color =
    options.color ?? (normalized >= 0.85 ? "#248a3d" : normalized >= 0.7 ? "#b25000" : "#d70015");
  return `<div class="score-ring" style="width:${size}px;height:${size}px">
    <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">
      <circle cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke="rgba(0,0,0,.07)" stroke-width="${stroke}"/>
      <circle cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round"
        stroke-dasharray="${dash.toFixed(2)} ${circumference.toFixed(2)}" transform="rotate(-90 ${size / 2} ${size / 2})"/>
    </svg>
    <span class="score-ring-value">${normalized.toFixed(2)}</span>
  </div>`;
}

const HEALTH_COLORS = {
  healthy: { dot: "#34c759", bg: "#ffffff", border: "#e5e5ea" },
  degraded: { dot: "#ff9f0a", bg: "#fffaf2", border: "#ffe2bf" },
  critical: { dot: "#ff3b30", bg: "#fff6f5", border: "#ffd4cf" }
};

const SERVICE_SHORT = {
  "edge-gateway": "Edge Gateway",
  "checkout-api": "Checkout API",
  "order-service": "Order",
  "inventory-service": "Inventory",
  "payment-service": "Payment",
  "cache-redis": "Redis Cache",
  "mysql-orders": "MySQL Orders",
  "kafka-orders": "Kafka Orders",
  "notification-worker": "Notification"
};

export function topologyView(system, topology) {
  if (!system?.services?.length) {
    return `<div class="empty-state compact">正在采集系统状态…</div>`;
  }
  const serviceById = new Map(system.services.map((service) => [service.id, service]));
  const nodes = system.services.map((service) => {
    const cx = Number(service.x) + 55;
    const cy = Number(service.y) + 34;
    return { ...service, cx, cy };
  });
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const edges = (topology?.edges ?? [])
    .map((edge) => {
      const source = nodeById.get(edge.source);
      const target = nodeById.get(edge.target);
      if (!source || !target) return "";
      const critical = source.status === "critical" || target.status === "critical";
      const degraded = source.status === "degraded" || target.status === "degraded";
      const stroke = critical ? "#ff9f8f" : degraded ? "#f3c58a" : "#cfcfd6";
      const midX = (source.cx + target.cx) / 2;
      const midY = (source.cy + target.cy) / 2 + (source.cy === target.cy ? 0 : (target.cy > source.cy ? -12 : 12));
      return `<path class="topology-edge" d="M ${source.cx} ${source.cy} Q ${midX} ${midY} ${target.cx} ${target.cy}" stroke="${stroke}"><title>${esc(edge.source)} → ${esc(edge.target)} · ${esc(edge.type ?? "")}</title></path>`;
    })
    .join("");
  const nodeMarkup = nodes
    .map((node) => {
      const colors = HEALTH_COLORS[node.status] ?? HEALTH_COLORS.healthy;
      const x = node.cx - 65;
      const y = node.cy - 26;
      const p99 = node.current?.latency_ms ?? 0;
      const name = SERVICE_SHORT[node.id] ?? node.name ?? node.id;
      const spark = sparkline(node.series?.map((item) => item.latency_ms) ?? [], {
        width: 30,
        height: 14,
        stroke: colors.dot,
        strokeWidth: 1.4
      });
      return `<g class="topology-node ${node.status}" data-service="${esc(node.id)}" transform="translate(${x} ${y})" tabindex="0" role="button" aria-label="${esc(node.name)} ${statusLabel(node.status)}">
        <title>${esc(node.name)} · p99 ${fmtMs(p99)} · ${severityLabel(node.status === "critical" ? "critical" : node.status === "degraded" ? "high" : "low")}</title>
        <rect width="130" height="52" rx="14" fill="${colors.bg}" stroke="${colors.border}" stroke-width="1"/>
        ${
          node.status === "critical"
            ? `<circle cx="16" cy="16" r="8" fill="none" stroke="#ff3b30" stroke-width="1.2" opacity=".35" class="pulse-ring"/>`
            : ""
        }
        <circle cx="16" cy="16" r="4" fill="${colors.dot}"/>
        <text x="27" y="19.5" class="topo-name">${esc(name)}</text>
        <text x="13" y="39" class="topo-p99">${fmtMs(p99)}</text>
        <g transform="translate(90 30)">${spark}</g>
      </g>`;
    })
    .join("");
  return `<svg class="topology-svg" viewBox="0 0 1040 420" role="img" aria-label="服务依赖拓扑与实时健康状态">
    <defs>
      <filter id="nodeShadow" x="-20%" y="-30%" width="140%" height="170%">
        <feDropShadow dx="0" dy="2" stdDeviation="2.2" flood-color="#000" flood-opacity=".045"/>
      </filter>
    </defs>
    <g class="topology-edges">${edges}</g>
    <g class="topology-nodes">${nodeMarkup.replaceAll('rx="14"', 'rx="14" filter="url(#nodeShadow)"')}</g>
  </svg>`;
}
