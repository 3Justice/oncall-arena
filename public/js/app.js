import { api } from "./api.js";
import { icon } from "./icons.js";
import { scoreRing, sparkline, topologyView } from "./charts.js";
import {
  categoryLabel,
  esc,
  evidenceSourceLabel,
  fmtCompact,
  fmtDateTime,
  fmtDuration,
  fmtMs,
  fmtScore,
  fmtTime,
  fmtTokens,
  kindLabel,
  plainText,
  policyActionLabel,
  providerLabel,
  resolutionLabel,
  severityLabel,
  shortId,
  sourceIcon,
  sourceLabel,
  stageLabel,
  statusLabel,
  timeAgo,
  truncate
} from "./utils.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const NAV_ITEMS = [
  { id: "overview", label: "运行概览", icon: "overview", href: "#/overview" },
  { id: "incidents", label: "事件", icon: "incidents", href: "#/incidents" },
  { id: "noise", label: "噪声与模板", icon: "noise", href: "#/noise" },
  { id: "knowledge", label: "知识与工具", icon: "knowledge", href: "#/knowledge" },
  { id: "evaluation", label: "评测与数据", icon: "evaluation", href: "#/evaluation" }
];

const PAGE_TITLES = {
  overview: "运行概览",
  incidents: "事件",
  incident: "事件详情",
  noise: "噪声与模板",
  knowledge: "知识与工具",
  evaluation: "评测与数据",
  settings: "设置"
};

const SHOWCASE_STEPS = [
  { title: "告警汇入", sub: "50 条信号 / 10 秒", tag: "Signal storm" },
  { title: "本地路由", sub: "去重 · 合并 · L1–L3", tag: "Local decision" },
  { title: "联合取证", sub: "MCP × Skill × Wiki", tag: "Tool-use trace" },
  { title: "根因报告", sub: "快速研判 → 深度分析", tag: "Root cause" },
  { title: "评测回流", sub: "Trace → Eval → Dataset", tag: "Eval flywheel" }
];
const SHOWCASE_STEP_MS = 5200;
const SHOWCASE_REDUCED_MOTION = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

const state = {
  route: { name: "overview", id: null, query: {} },
  overview: null,
  overviewCache: null,
  system: null,
  incident: null,
  incidentsData: null,
  noiseData: null,
  knowledgeData: null,
  evalsData: null,
  datasetData: null,
  experimentsData: null,
  experimentsRunning: false,
  settingsData: null,
  filters: {
    incidents: { q: "", tier: "", category: "", service: "" },
    knowledgeTab: "all",
    knowledgeQ: "",
    datasetTab: "all",
    datasetQ: ""
  },
  modal: null,
  refreshing: false,
  refreshQueued: false,
  refreshTimer: null,
  systemTimer: null,
  sse: null,
  showcaseStep: 0,
  showcasePlaying: !SHOWCASE_REDUCED_MOTION,
  showcaseTimer: null,
  showcaseRemaining: SHOWCASE_STEP_MS,
  showcaseStartedAt: 0,
  renderedAt: Date.now()
};

function parseRoute() {
  const raw = (location.hash || "#/overview").replace(/^#\/?/, "");
  const [pathPart, queryPart = ""] = raw.split("?");
  const segments = pathPart.split("/").filter(Boolean);
  const query = Object.fromEntries(new URLSearchParams(queryPart));
  if (segments[0] === "incidents") {
    if (segments[1]) return { name: "incident", id: decodeURIComponent(segments[1]), query };
    return { name: "incidents", id: null, query };
  }
  if (["noise", "knowledge", "evaluation", "settings"].includes(segments[0])) {
    return { name: segments[0], id: null, query };
  }
  return { name: "overview", id: null, query };
}

function renderShell() {
  $("#app").innerHTML = `
    <div class="sidebar-backdrop" data-close-sidebar></div>
    <aside class="sidebar" id="sidebar">
      <a class="brand" href="#/overview" aria-label="OncallArena 首页">
        <span class="brand-mark">O</span>
        <span class="brand-copy">
          <strong>OncallArena</strong>
          <span>Agent Response Lab</span>
        </span>
      </a>
      <div class="nav-section-label">工作台</div>
      <nav class="sidebar-nav" aria-label="主导航">
        ${NAV_ITEMS.map(
          (item) => `
          <a class="nav-item" data-nav="${item.id}" href="${item.href}">
            ${icon(item.icon, 17)}
            <span>${item.label}</span>
            ${item.id === "incidents" ? '<span class="nav-badge" id="nav-incident-count" hidden></span>' : ""}
          </a>`
        ).join("")}
      </nav>
      <div class="sidebar-spacer"></div>
      <nav class="sidebar-nav" aria-label="系统">
        <a class="nav-item" data-nav="settings" href="#/settings">
          ${icon("settings", 17)}
          <span>设置</span>
        </a>
      </nav>
      <div class="sidebar-status" id="sidebar-status">
        <div class="sidebar-status-head">
          <span class="status-dot" id="sidebar-status-dot"></span>
          <span id="sidebar-status-label">在线</span>
        </div>
        <p id="sidebar-status-desc">正在连接系统状态…</p>
        <div class="system-counts" id="sidebar-system-counts"></div>
      </div>
    </aside>
    <div class="main-shell">
      <header class="topbar">
        <div class="topbar-left">
          <button class="icon-btn mobile-menu" type="button" data-toggle-sidebar aria-label="打开导航">
            ${icon("menu", 19)}
          </button>
          <span class="topbar-title" id="topbar-title">运行概览</span>
        </div>
        <div class="topbar-right">
          <span class="live-pill offline" id="live-pill"><i></i><span>连接中</span></span>
          <button class="btn btn-dark btn-sm" type="button" data-open-demo>
            ${icon("plus", 14)}<span>注入告警</span>
          </button>
        </div>
      </header>
      <main class="view" id="view"></main>
    </div>`;
}

function setActiveNav(name) {
  const activeName = name === "incident" ? "incidents" : name;
  $$(".nav-item").forEach((element) => {
    element.classList.toggle("active", element.dataset.nav === activeName);
  });
  $("#topbar-title").textContent = PAGE_TITLES[name] ?? "OncallArena";
  document.title = `${PAGE_TITLES[name] ?? "OncallArena"} · OncallArena`;
}

function setLive(connected) {
  const pill = $("#live-pill");
  if (!pill) return;
  pill.classList.toggle("offline", !connected);
  pill.querySelector("span").textContent = connected ? "实时" : "重连中";
}

function updateSystemChrome(system) {
  if (!system?.summary) return;
  const summary = system.summary;
  const dot = $("#sidebar-status-dot");
  const label = $("#sidebar-status-label");
  const desc = $("#sidebar-status-desc");
  if (!dot) return;
  const status = summary.critical > 0 ? "critical" : summary.degraded > 0 ? "degraded" : "healthy";
  dot.className = `status-dot ${status === "healthy" ? "" : status}`;
  if (system.activeFault) {
    label.textContent = "演示故障进行中";
    desc.textContent = system.activeFault.label;
  } else if (status === "healthy") {
    label.textContent = "系统运行平稳";
    desc.textContent = `${summary.services} 个核心服务全部健康`;
  } else {
    label.textContent = "部分服务受影响";
    desc.textContent = `${summary.critical} 个严重 · ${summary.degraded} 个降级`;
  }
  $("#sidebar-system-counts").innerHTML = `
    <span><i class="status-dot"></i>${summary.healthy} 正常</span>
    <span><i class="status-dot degraded"></i>${summary.degraded} 降级</span>
    <span><i class="status-dot critical"></i>${summary.critical} 严重</span>`;
  const badge = $("#nav-incident-count");
  if (badge && state.overview?.kpis) {
    const count = state.overview.kpis.activeIncidents;
    badge.hidden = !count;
    badge.textContent = count || "";
  }
}

function setSkeleton() {
  $("#view").innerHTML = `
    <div class="skeleton-page">
      <div class="skeleton" style="width:110px;height:12px;margin-bottom:14px"></div>
      <div class="skeleton" style="width:min(340px,72%);height:38px;margin-bottom:12px"></div>
      <div class="skeleton" style="width:min(520px,92%);height:16px;margin-bottom:28px"></div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:14px;margin-bottom:18px">
        ${Array.from({ length: 4 }, () => '<div class="skeleton" style="height:102px;border-radius:17px"></div>').join("")}
      </div>
      <div class="skeleton" style="height:360px;border-radius:20px"></div>
    </div>`;
}

function renderError(error) {
  $("#view").innerHTML = `
    <div class="page">
      <div class="error-panel">
        ${icon("alert", 30)}
        <h2>页面暂时无法加载</h2>
        <p>${esc(error?.message ?? "未知错误")}。请确认本地服务仍在运行，然后重试。</p>
        <button class="btn btn-primary" type="button" data-refresh>${icon("refresh", 15)}重试</button>
      </div>
    </div>`;
}

function toast(message, tone = "success") {
  const root = $("#toast-root");
  if (!root) return;
  while (root.children.length >= 3) root.firstElementChild.remove();
  const element = document.createElement("div");
  element.className = `toast ${tone}`;
  element.innerHTML = `${icon(tone === "error" ? "alert" : "check", 15)}<span>${esc(message)}</span>`;
  root.appendChild(element);
  setTimeout(() => {
    element.style.transition = "opacity 160ms ease, transform 160ms ease";
    element.style.opacity = "0";
    element.style.transform = "translateY(6px)";
    setTimeout(() => element.remove(), 180);
  }, 3300);
}

function openModal(innerHtml, options = {}) {
  state.modal = { type: options.type ?? "default", blocksRefresh: Boolean(options.blocksRefresh) };
  $("#modal-root").innerHTML = `<div class="modal-overlay" data-modal-overlay><div class="modal ${options.size ?? ""}" role="dialog" aria-modal="true">${innerHtml}</div></div>`;
  document.body.style.overflow = "hidden";
  const focusable = $("#modal-root input, #modal-root textarea, #modal-root button");
  setTimeout(() => focusable?.focus({ preventScroll: true }), 60);
}

function closeModal({ refresh = false } = {}) {
  state.modal = null;
  $("#modal-root").innerHTML = "";
  document.body.style.overflow = "";
  if (refresh) refreshCurrentRoute({ silent: true });
}

function formatJson(value, maxLength = 7000) {
  let text;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value ?? "");
  }
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}\n… (已截断)`;
  return esc(text);
}

function isFormFocused() {
  const active = document.activeElement;
  return Boolean(active && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName));
}

function canAutoRefresh() {
  if (state.modal?.blocksRefresh) return false;
  if (isFormFocused()) return false;
  return true;
}

function scheduleRefresh(delay = 450) {
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(async () => {
    if (!canAutoRefresh()) return;
    await refreshCurrentRoute({ silent: true });
  }, delay);
}

function eventRelevant(type, payload) {
  const name = state.route.name;
  if (name === "settings") return false;
  if (name === "overview") return !["plan.updated", "experiment.updated"].includes(type);
  if (name === "incidents") return type.startsWith("incident.") || type === "queue.updated" || type === "alert.ingested";
  if (name === "incident") {
    if (type === "queue.updated") return false;
    return payload?.incidentId === state.route.id;
  }
  if (name === "evaluation") {
    return ["eval.updated", "dataset.updated", "incident.updated", "incident.created", "experiment.updated"].includes(type);
  }
  if (name === "noise") return ["noise.updated", "template.updated"].includes(type);
  if (name === "knowledge") return type === "knowledge.updated";
  return false;
}

function handleSseEvent(type, payload) {
  if (type === "system.updated") {
    if (state.overview) {
      state.overview.system = { ...(state.overview.system ?? {}), ...payload };
    }
    updateSystemChrome(payload);
    scheduleSystemPatch();
    return;
  }
  if (type === "incident.failed") {
    toast(`深度分析失败：${payload?.message ?? "未知错误"}`, "error");
  }
  if (eventRelevant(type, payload)) scheduleRefresh();
}

function scheduleSystemPatch() {
  clearTimeout(state.systemTimer);
  state.systemTimer = setTimeout(async () => {
    if (state.route.name !== "overview" || !state.overview) return;
    try {
      const system = await api.systemState();
      state.system = system;
      state.overview.system = system;
      if (state.overviewCache) state.overviewCache.system = system;
      const live = $("#topology-live");
      if (live) live.innerHTML = topologyView(system, state.overview.topology);
      const card = $("#overview-system-card");
      if (card) card.outerHTML = renderSystemCard(state.overview);
      updateSystemChrome(system);
    } catch {
      // Keep the last good state on transient polling failures.
    }
  }, 240);
}

function connectEvents() {
  const events = [
    "incident.created",
    "incident.updated",
    "incident.failed",
    "alert.ingested",
    "queue.updated",
    "eval.updated",
    "dataset.updated",
    "noise.updated",
    "template.updated",
    "knowledge.updated",
    "settings.updated",
    "system.updated",
    "plan.updated",
    "experiment.updated",
    "demo.reset",
    "noise.error"
  ];
  const source = new EventSource("/api/events");
  state.sse = source;
  source.onopen = () => setLive(true);
  source.onerror = () => setLive(false);
  for (const type of events) {
    source.addEventListener(type, (event) => {
      let payload = {};
      try {
        payload = JSON.parse(event.data);
      } catch {
        payload = {};
      }
      handleSseEvent(type, payload);
    });
  }
}

async function ensureOverviewCache() {
  if (state.overviewCache) return state.overviewCache;
  try {
    const overview = await api.overview();
    state.overviewCache = overview;
    if (state.route.name === "overview") state.overview = overview;
    updateSystemChrome(overview.system);
    return overview;
  } catch {
    return null;
  }
}

async function loadRouteData(route) {
  switch (route.name) {
    case "overview": {
      const overview = await api.overview();
      state.overview = overview;
      state.overviewCache = overview;
      state.system = overview.system;
      return overview;
    }
    case "incidents": {
      const data = await api.incidents({ limit: 200 });
      state.incidentsData = data;
      return data;
    }
    case "incident": {
      const incident = await api.incident(route.id);
      state.incident = incident;
      return incident;
    }
    case "noise": {
      const [noise, templates] = await Promise.all([api.noise(), api.templates()]);
      state.noiseData = { ...noise, templates: templates.templates };
      return state.noiseData;
    }
    case "knowledge": {
      const data = await api.knowledge();
      state.knowledgeData = data;
      return data;
    }
    case "evaluation": {
      const [evals, dataset, experiments] = await Promise.all([api.evals(), api.dataset(), api.experiments()]);
      state.evalsData = evals;
      state.datasetData = dataset;
      state.experimentsData = experiments;
      return { evals, dataset, experiments };
    }
    case "settings": {
      const data = await api.settings();
      state.settingsData = data;
      return data;
    }
    default:
      return null;
  }
}

function applyRoute(route, options = {}) {
  if (route.query?.service) {
    state.filters.incidents.service = route.query.service;
  }
  if (route.query?.q) {
    state.filters.incidents.q = route.query.q;
  }
  if (route.name === "incident") {
    state.filters.datasetTab = "all";
    state.filters.datasetQ = "";
  }
}

function renderCurrentRoute(options = {}) {
  const route = state.route;
  switch (route.name) {
    case "overview":
      renderOverview();
      break;
    case "incidents":
      renderIncidentsPage();
      break;
    case "incident":
      renderIncidentPage();
      break;
    case "noise":
      renderNoisePage();
      break;
    case "knowledge":
      renderKnowledgePage();
      break;
    case "evaluation":
      renderEvaluationPage();
      break;
    case "settings":
      renderSettingsPage();
      break;
    default:
      renderOverview();
  }
  if (options.preserveScroll && options.scrollY !== undefined) {
    requestAnimationFrame(() => window.scrollTo({ top: options.scrollY, behavior: "instant" }));
  }
}

async function loadCurrentRoute({ initial = false, silent = false, preserveScroll = false } = {}) {
  const route = parseRoute();
  const routeChanged = state.route.name !== route.name || state.route.id !== route.id;
  if (state.route.name === "overview" && route.name !== "overview") stopShowcaseClock();
  state.route = route;
  applyRoute(route);
  setActiveNav(route.name);
  closeSidebar();
  const scrollY = window.scrollY;
  if (!silent) setSkeleton();
  try {
    await loadRouteData(route);
    state.renderedAt = Date.now();
    renderCurrentRoute({ preserveScroll: silent || preserveScroll, scrollY });
    if (!silent && routeChanged && !preserveScroll) {
      requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: "instant" }));
    }
    if (route.name === "overview") {
      updateSystemChrome(state.overview.system);
    }
  } catch (error) {
    if (silent) toast(error.message, "error");
    else renderError(error);
  }
  if (initial) ensureOverviewCache();
}

async function refreshCurrentRoute({ silent = true } = {}) {
  if (state.refreshing) {
    state.refreshQueued = true;
    return;
  }
  state.refreshing = true;
  try {
    do {
      state.refreshQueued = false;
      await loadCurrentRoute({ silent, preserveScroll: true });
    } while (state.refreshQueued);
  } finally {
    state.refreshing = false;
  }
}

function closeSidebar() {
  $("#sidebar")?.classList.remove("open");
  $(".sidebar-backdrop")?.classList.remove("visible");
}

/* -------------------------------------------------------------------------- */
/* Overview                                                                   */
/* -------------------------------------------------------------------------- */

function showcaseIncident(overview) {
  const incidents = overview?.recentIncidents ?? [];
  return (
    incidents.find((incident) => incident.tier === "L3" && incident.category === "slow-query") ??
    incidents.find((incident) => incident.tier === "L3") ??
    incidents[0] ??
    null
  );
}

function showcaseStageElapsed() {
  const settled = Math.max(0, SHOWCASE_STEP_MS - state.showcaseRemaining);
  const running =
    state.showcasePlaying && state.showcaseTimer && state.showcaseStartedAt
      ? Math.max(0, Date.now() - state.showcaseStartedAt)
      : 0;
  return Math.min(SHOWCASE_STEP_MS, settled + running);
}

function showcaseStormMarkup() {
  const particles = [
    [-166, -94, 0, 5],
    [-98, -132, 0.18, 4],
    [12, -150, 0.36, 4],
    [126, -108, 0.54, 5],
    [184, -34, 0.72, 4],
    [174, 58, 0.9, 5],
    [108, 130, 1.08, 4],
    [6, 156, 1.26, 4],
    [-102, 124, 1.44, 5],
    [-174, 60, 1.62, 4],
    [-198, -2, 1.8, 4],
    [62, -112, 1.98, 4],
    [148, 18, 2.16, 5],
    [-54, 138, 2.34, 4]
  ];
  const dots = particles
    .map(
      ([x, y, delay, size]) =>
        `<i style="--sx:${x}px;--sy:${y}px;--delay:${delay}s;--size:${size}px"></i>`
    )
    .join("");
  return `<div class="showcase-scene showcase-storm">
    <div class="showcase-copy">
      <span class="showcase-tag tag-critical">${icon("alert", 13)}checkout-api · P99 2.18s</span>
      <h3>告警像暴雨一样涌进来</h3>
      <p>同一故障被多个监控重复上报。系统先在本地吸收风暴，不让每条信号都唤醒一次 Agent。</p>
      <div class="storm-stats">
        <div><strong>50</strong><span>条原始信号</span></div>
        <div><strong>1</strong><span>起真实故障</span></div>
      </div>
    </div>
    <div class="storm-viz" aria-hidden="true">
      <span class="storm-chip chip-a">checkout-api p99</span>
      <span class="storm-chip chip-b">mysql-orders slow</span>
      <span class="storm-chip chip-c">orders_lookup 2.1s</span>
      <div class="storm-rings"><i></i><i></i><i></i></div>
      <div class="storm-particles">${dots}</div>
      <div class="storm-core">
        <span>INCOMING</span>
        <strong>50</strong>
        <small>alerts / 10s</small>
      </div>
    </div>
  </div>`;
}

function showcaseRouteMarkup() {
  return `<div class="showcase-scene showcase-route">
    <div class="showcase-scene-head">
      <span class="showcase-tag tag-blue">${icon("layers", 13)}Local-first gateway</span>
      <h3>先本地决策，再决定谁值得被分析</h3>
      <p>49 条重复或同源信号被去重、合并，只保留 1 个调查会话。</p>
    </div>
    <div class="route-flow">
      <div class="route-node route-node-count">
        <strong>50</strong><span>原始信号</span>
      </div>
      <div class="route-link"><i></i></div>
      <div class="route-node route-node-gateway">
        <span class="route-node-icon">${icon("layers", 19)}</span>
        <div><strong>本地网关</strong><small>fingerprint · merge · budget</small></div>
      </div>
      <div class="route-link"><i></i></div>
      <div class="route-node route-node-count accent">
        <strong>1</strong><span>新建会话</span>
      </div>
    </div>
    <div class="route-reduction">
      <span><strong>−49</strong> 次重复推理</span>
      <span><strong>0</strong> 次无效唤醒</span>
      <span><strong>1</strong> 个合并会话</span>
    </div>
    <div class="tier-row">
      <div class="tier-card">
        <div class="tier-card-top"><span class="tier-code">L1</span><span class="tier-time">0 模型调用</span></div>
        <strong>模板直返</strong>
        <small>噪声命中模板，直接返回摘要</small>
      </div>
      <div class="tier-card">
        <div class="tier-card-top"><span class="tier-code">L2</span><span class="tier-time">单阶段</span></div>
        <strong>快速研判</strong>
        <small>轻量上下文，快速给出判断</small>
      </div>
      <div class="tier-card active">
        <div class="tier-card-top"><span class="tier-code">L3</span><span class="tier-picked">${icon("check", 11)}本次命中</span></div>
        <strong>深度根因</strong>
        <small>两阶段调查，多工具交叉取证</small>
      </div>
    </div>
  </div>`;
}

function showcaseToolsMarkup() {
  const tools = [
    ["branch", "get_neighbors", "checkout-api → mysql-orders", "184ms"],
    ["activity", "query_metrics", "p99 2.18s · CPU 91%", "212ms"],
    ["terminal", "search_logs", "Using filesort · key=NULL", "438ms"],
    ["branch", "get_traces", "rows_examined 184,230", "301ms"]
  ];
  const contexts = [
    ["MCP", "实时工具", "7 个只读能力"],
    ["SKILL", "slow-query-triage", "诊断路径"],
    ["WIKI", "mysql-orders", "服务知识"],
    ["TOPO", "上下游拓扑", "3 跳依赖"]
  ];
  return `<div class="showcase-scene showcase-tools">
    <div class="tools-trace">
      <div class="showcase-scene-head compact">
        <span class="showcase-tag tag-purple">${icon("tool", 13)}Tool-use trace</span>
        <h3>4 次调用，把证据串起来</h3>
      </div>
      <div class="trace-list">
        ${tools
          .map(
            ([iconName, name, detail, latency], index) => `<div class="trace-row" style="animation-delay:${120 + index * 130}ms">
              <span class="trace-icon">${icon(iconName, 14)}</span>
              <div class="trace-main"><code>${name}</code><span>${detail}</span></div>
              <span class="trace-latency">${latency}</span>
              <span class="trace-done">${icon("check", 11)}</span>
            </div>`
          )
          .join("")}
      </div>
    </div>
    <div class="context-panel">
      <div class="context-panel-head"><span><i></i>联合上下文</span><small>4 路交叉验证</small></div>
      <div class="context-map">
        <div class="context-agent">${icon("sparkles", 14)}<span>深度调查 Agent</span></div>
        <div class="context-grid">
          ${contexts
            .map(
              ([code, title, detail], index) => `<div class="context-node" style="animation-delay:${220 + index * 150}ms">
                <span class="context-code">${code}</span>
                <strong>${title}</strong>
                <small>${detail}</small>
              </div>`
            )
            .join("")}
        </div>
      </div>
    </div>
  </div>`;
}

function showcaseReportMarkup() {
  return `<div class="showcase-scene showcase-report">
    <div class="report-head">
      <div>
        <span class="showcase-tag tag-warning">${icon("check", 13)}Root cause confirmed</span>
        <h3>根因锁定：缺失复合索引</h3>
      </div>
      <div class="confidence-ring" aria-label="置信度 91%"><div><strong>91%</strong><span>置信度</span></div></div>
    </div>
    <div class="phase-row">
      <div class="phase-item done">
        <span class="phase-num">01</span>
        <div><strong>快速研判</strong><small>定位异常调用链</small></div>
        ${icon("check", 13)}
      </div>
      <span class="phase-arrow">${icon("chevronRight", 14)}</span>
      <div class="phase-item active">
        <span class="phase-num">02</span>
        <div><strong>深度根因</strong><small>工具取证 + 交叉验证</small></div>
        ${icon("check", 13)}
      </div>
    </div>
    <div class="report-card">
      <div class="report-card-main">
        <p><strong>mysql-orders</strong> 执行 <code>orders_lookup</code> 时未命中 <code>(user_id, created_at)</code> 复合索引，触发全表扫描并回表，延迟沿调用链放大。</p>
        <div class="evidence-chips"><span>key=NULL</span><span>Using filesort</span><span>rows_examined 184,230</span></div>
      </div>
      <div class="report-action">
        <span class="priority-pill">P0 建议</span>
        <strong>低峰期 online DDL 添加复合索引</strong>
        <small>验证：EXPLAIN 命中索引 · p99 回落至 SLO</small>
      </div>
    </div>
  </div>`;
}

function showcaseEvalMarkup() {
  const flow = [
    ["Trace", "12 steps"],
    ["Evidence", "7 refs"],
    ["Eval", "0.92"],
    ["Dataset", "+1 case"]
  ];
  return `<div class="showcase-scene showcase-eval">
    <div class="showcase-scene-head">
      <span class="showcase-tag tag-success">${icon("evaluation", 13)}Eval flywheel</span>
      <h3>每一次调查，都变成下一轮能力</h3>
      <p>全链路 Trace 记录每一步工具调用、证据贡献与无效动作，人工确认后回流评测集。</p>
    </div>
    <div class="eval-layout">
      <div class="eval-score-card">
        <div class="eval-score-ring" aria-label="综合评测 0.92"><div><strong>0.92</strong><span>综合评测</span></div></div>
        <div class="eval-metrics">
          <div><span>证据落地</span><strong>0.95</strong></div>
          <div><span>工具效率</span><strong>0.89</strong></div>
          <div><span>根因准确</span><strong>0.92</strong></div>
        </div>
      </div>
      <div class="eval-loop-card">
        <div class="eval-flow">
          ${flow
            .map(
              ([label, value], index) => `<div class="eval-flow-node" style="animation-delay:${180 + index * 130}ms"><strong>${label}</strong><span>${value}</span></div>${
                index < flow.length - 1 ? `<span class="eval-flow-arrow">${icon("chevronRight", 13)}</span>` : ""
              }`
            )
            .join("")}
        </div>
        <div class="eval-utility">
          <div><span><i class="utility-dot good"></i>有效取证</span><strong>10 步</strong></div>
          <div><span><i class="utility-dot muted"></i>冗余检索</span><strong>2 步 · 已标记</strong></div>
        </div>
        <div class="dataset-return">${icon("database", 14)}<span>已回流 gold case</span><small>human verified</small></div>
      </div>
    </div>
  </div>`;
}

function showcaseSceneMarkup(step) {
  switch (step) {
    case 0:
      return showcaseStormMarkup();
    case 1:
      return showcaseRouteMarkup();
    case 2:
      return showcaseToolsMarkup();
    case 3:
      return showcaseReportMarkup();
    default:
      return showcaseEvalMarkup();
  }
}

function renderShowcase(overview) {
  const step = state.showcaseStep;
  const meta = SHOWCASE_STEPS[step];
  const incident = showcaseIncident(overview);
  const incidentHref = incident ? `#/incidents/${encodeURIComponent(incident.id)}` : "#/incidents";
  const elapsed = showcaseStageElapsed();
  const playing = state.showcasePlaying;
  const stepCount = String(step + 1).padStart(2, "0");
  return `<article class="demo-story ${playing ? "is-playing" : "is-paused"}" data-showcase data-scene="${step}" style="--showcase-duration:${SHOWCASE_STEP_MS}ms">
    <div class="demo-story-head">
      <div class="demo-story-copy">
        <p class="demo-story-kicker"><span class="demo-kicker-dot"><i></i></span>Interactive demo<span>·</span>自动演示</p>
        <h2><span class="demo-title-line">从 50 条告警，</span><span class="demo-title-line">到一条可验证根因</span></h2>
        <p>看 OncallArena 如何在本地降噪、自主取证、两阶段分析，并把每次调查沉淀成评测数据。</p>
      </div>
      <div class="demo-story-controls">
        <button class="demo-round-btn dark" type="button" data-showcase-toggle aria-label="${playing ? "暂停自动演示" : "继续自动演示"}" title="${playing ? "暂停" : "播放"}">${icon(
          playing ? "pause" : "play",
          14
        )}</button>
        <button class="demo-round-btn" type="button" data-showcase-replay aria-label="从头重播" title="重播">${icon("reset", 15)}</button>
        <a class="demo-incident-link" href="${incidentHref}">查看真实事件 ${icon("arrowUpRight", 13)}</a>
      </div>
    </div>
    <div class="demo-story-body">
      <nav class="showcase-steps" aria-label="演示步骤">
        ${SHOWCASE_STEPS.map((item, index) => {
          const status = index === step ? "is-active" : index < step ? "is-complete" : "";
          return `<button class="showcase-step ${status}" type="button" data-showcase-step="${index}" ${
            index === step ? 'aria-current="step"' : ""
          }>
            <span class="showcase-step-index">${index < step ? icon("check", 12) : String(index + 1).padStart(2, "0")}</span>
            <span class="showcase-step-copy"><strong>${item.title}</strong><small>${item.sub}</small></span>
            <span class="showcase-step-track" aria-hidden="true"><i${index === step ? ` style="animation-delay:-${elapsed}ms"` : ""}></i></span>
          </button>`;
        }).join("")}
      </nav>
      <div class="demo-canvas" id="showcase-panel" aria-label="第 ${step + 1} 步：${meta.title}">
        <div class="demo-canvas-top">
          <span class="demo-step-count">${stepCount}<i>/ 05</i></span>
          <span class="demo-scene-pill">${meta.tag}</span>
        </div>
        <div class="demo-scene-stage">${showcaseSceneMarkup(step)}</div>
        <div class="demo-canvas-foot">
          <span class="demo-play-status" data-showcase-status><i></i>${playing ? "自动播放中" : "已暂停"}</span>
          <button class="demo-next-btn" type="button" data-showcase-next>下一步 ${icon("chevronRight", 13)}</button>
        </div>
      </div>
    </div>
  </article>`;
}

function syncShowcasePlaybackUI() {
  const story = $("[data-showcase]");
  if (!story) return;
  story.classList.toggle("is-playing", state.showcasePlaying);
  story.classList.toggle("is-paused", !state.showcasePlaying);
  const toggle = $("[data-showcase-toggle]", story);
  if (toggle) {
    const label = state.showcasePlaying ? "暂停自动演示" : "继续自动演示";
    toggle.innerHTML = icon(state.showcasePlaying ? "pause" : "play", 14);
    toggle.setAttribute("aria-label", label);
    toggle.title = state.showcasePlaying ? "暂停" : "播放";
  }
  const status = $("[data-showcase-status]", story);
  if (status) status.innerHTML = `<i></i>${state.showcasePlaying ? "自动播放中" : "已暂停"}`;
}

function rebuildShowcase() {
  const story = $("[data-showcase]");
  if (story && state.route.name === "overview") story.outerHTML = renderShowcase(state.overview);
}

function ensureShowcaseTimer() {
  if (!state.showcasePlaying || state.route.name !== "overview" || state.showcaseTimer) return;
  state.showcaseStartedAt = Date.now();
  state.showcaseTimer = setTimeout(advanceShowcase, Math.max(160, state.showcaseRemaining));
}

function advanceShowcase() {
  state.showcaseTimer = null;
  state.showcaseStartedAt = 0;
  if (!state.showcasePlaying || state.route.name !== "overview") return;
  state.showcaseStep = (state.showcaseStep + 1) % SHOWCASE_STEPS.length;
  state.showcaseRemaining = SHOWCASE_STEP_MS;
  rebuildShowcase();
  ensureShowcaseTimer();
}

function stopShowcaseClock() {
  if (state.showcaseTimer) {
    const elapsed = Math.max(0, Date.now() - state.showcaseStartedAt);
    state.showcaseRemaining = Math.max(160, state.showcaseRemaining - elapsed);
  }
  clearTimeout(state.showcaseTimer);
  state.showcaseTimer = null;
  state.showcaseStartedAt = 0;
}

function pauseShowcase() {
  if (!state.showcasePlaying) return;
  const elapsed = state.showcaseStartedAt ? Math.max(0, Date.now() - state.showcaseStartedAt) : 0;
  state.showcaseRemaining = Math.max(160, state.showcaseRemaining - elapsed);
  state.showcasePlaying = false;
  clearTimeout(state.showcaseTimer);
  state.showcaseTimer = null;
  state.showcaseStartedAt = 0;
  syncShowcasePlaybackUI();
}

function resumeShowcase() {
  if (state.showcasePlaying) return;
  state.showcasePlaying = true;
  ensureShowcaseTimer();
  syncShowcasePlaybackUI();
}

function toggleShowcase() {
  if (state.showcasePlaying) pauseShowcase();
  else resumeShowcase();
}

function jumpShowcaseStep(index) {
  const next = ((Number(index) % SHOWCASE_STEPS.length) + SHOWCASE_STEPS.length) % SHOWCASE_STEPS.length;
  clearTimeout(state.showcaseTimer);
  state.showcaseTimer = null;
  state.showcaseStartedAt = 0;
  state.showcaseStep = next;
  state.showcaseRemaining = SHOWCASE_STEP_MS;
  rebuildShowcase();
  ensureShowcaseTimer();
}

function replayShowcase() {
  clearTimeout(state.showcaseTimer);
  state.showcaseTimer = null;
  state.showcaseStartedAt = 0;
  state.showcaseStep = 0;
  state.showcaseRemaining = SHOWCASE_STEP_MS;
  state.showcasePlaying = true;
  rebuildShowcase();
  ensureShowcaseTimer();
  $("[data-showcase-replay]")?.focus({ preventScroll: true });
}

function incidentStatusMarkup(incident) {
  const active = ["queued", "investigating"].includes(incident.status);
  return `<span class="status-text ${active ? "active" : ""}"><i class="status-dot ${incident.status === "completed" ? "" : "muted"}"></i>${esc(
    resolutionLabel(incident.resolutionStatus)
  )}</span>`;
}

function incidentRowMarkup(incident) {
  const tierClass = incident.tier === "L3" ? "blue" : incident.tier === "L2" ? "orange" : incident.tier === "L1" ? "green" : "";
  return `<a class="incident-row" href="#/incidents/${encodeURIComponent(incident.id)}">
    <div class="incident-main">
      <div class="incident-title">${esc(incident.title)}</div>
      <div class="incident-sub">${esc(incident.service)} · ${esc(categoryLabel(incident.category))} · ${shortId(incident.id)}</div>
    </div>
    <div><span class="badge ${tierClass}">${esc(incident.tier ?? "—")}</span></div>
    <div>${incidentStatusMarkup(incident)}</div>
    <div class="incident-sub">${esc(timeAgo(incident.lastSeenAt))}</div>
    <div class="incident-sub" style="text-align:right;font-variant-numeric:tabular-nums">${fmtScore(incident.evalScore)}</div>
  </a>`;
}

function renderFunnelCard(overview) {
  const gateway = overview.gateway;
  const queue = overview.queue;
  const raw = Math.max(1, gateway.processedAlerts);
  const width = (value) => `${Math.max(value > 0 ? 3 : 0, Math.min(100, (value / raw) * 100)).toFixed(1)}%`;
  return `<article class="card">
    <div class="card-head">
      <div>
        <h2>请求处理漏斗</h2>
        <p>所有告警先在本地决定是否值得交给 Agent</p>
      </div>
      <span class="badge green">降噪 ${gateway.reductionRate}%</span>
    </div>
    <div class="funnel-list">
      <div class="funnel-row"><span class="funnel-label">原始告警</span><div class="funnel-track"><div class="funnel-fill" style="width:${width(raw)}"></div></div><span class="funnel-value">${fmtCompact(gateway.processedAlerts)}</span></div>
      <div class="funnel-row"><span class="funnel-label">去重 / 合并</span><div class="funnel-track"><div class="funnel-fill green" style="width:${width(gateway.reduced)}"></div></div><span class="funnel-value">${fmtCompact(gateway.reduced)}</span></div>
      <div class="funnel-row"><span class="funnel-label">新建会话</span><div class="funnel-track"><div class="funnel-fill blue" style="width:${width(overview.kpis.totalIncidents)}"></div></div><span class="funnel-value">${overview.kpis.totalIncidents}</span></div>
      <div class="funnel-row"><span class="funnel-label">深度调查</span><div class="funnel-track"><div class="funnel-fill orange" style="width:${width(gateway.deepSessions)}"></div></div><span class="funnel-value">${gateway.deepSessions}</span></div>
    </div>
    <div class="tier-split">
      <div class="tier-cell"><strong>${gateway.tiers.L1 ?? 0}</strong><span>L1 本地直返</span></div>
      <div class="tier-cell"><strong>${gateway.tiers.L2 ?? 0}</strong><span>L2 快速研判</span></div>
      <div class="tier-cell"><strong>${gateway.tiers.L3 ?? 0}</strong><span>L3 深度根因</span></div>
    </div>
    <div class="fast-foot" style="margin-top:12px">
      <span>Agent 队列 ${queue.active}/${queue.concurrency}</span>
      <span>等待 ${queue.pending}</span>
      <span>完成 ${queue.completed}</span>
    </div>
  </article>`;
}

function renderSystemCard(overview) {
  const system = overview.system;
  const summary = system.summary;
  const fault = system.activeFault;
  return `<article class="card" id="overview-system-card">
    <div class="card-head" style="margin-bottom:12px">
      <div>
        <h2>当前系统</h2>
        <p>持续记录服务健康与延迟趋势</p>
      </div>
      <span class="badge ${summary.critical ? "red" : summary.degraded ? "orange" : "green"}">${summary.critical ? "故障中" : summary.degraded ? "受影响" : "健康"}</span>
    </div>
    <div class="system-health">
      <div class="system-health-main"><i class="status-dot ${summary.critical ? "critical" : summary.degraded ? "degraded" : ""}"></i>${
        fault ? esc(fault.label) : "全部服务运行正常"
      }</div>
    </div>
    <p class="system-health-desc">${esc(fault ? fault.description : "最近一次巡检未发现延迟、错误率或资源异常。")}</p>
    <div class="system-mini-grid">
      <div class="mini-stat"><strong>${summary.healthy}</strong><span>正常</span></div>
      <div class="mini-stat"><strong>${summary.degraded}</strong><span>受影响</span></div>
      <div class="mini-stat"><strong>${summary.critical}</strong><span>严重</span></div>
    </div>
  </article>`;
}

function renderOverview() {
  const overview = state.overview;
  if (!overview) return;
  const k = overview.kpis;
  const recent = overview.recentIncidents ?? [];
  const digests = overview.categoryDigests ?? [];
  const queueText = k.queuePending > 0 ? `排队 ${k.queuePending} · 并发 ${k.queueConcurrency}` : `并发 ${k.queueConcurrency} · 空闲`;
  $("#view").innerHTML = `
    <section class="page">
      <div class="page-heading">
        <div>
          <p class="eyebrow">Command Center</p>
          <h1>运行概览</h1>
          <p class="lede">从高频告警到可验证根因，观察每一次本地决策、工具取证与评测回流。</p>
        </div>
        <div class="heading-actions">
          <button class="btn btn-secondary" type="button" data-refresh>${icon("refresh", 15)}刷新</button>
          <button class="btn btn-primary" type="button" data-open-demo>${icon("plus", 15)}注入演示告警</button>
        </div>
      </div>

      ${renderShowcase(overview)}

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-top"><span>活跃事件</span><span class="kpi-icon">${icon("activity", 16)}</span></div>
          <div class="kpi-value">${k.activeIncidents}<small>/ ${k.totalIncidents}</small></div>
          <div class="kpi-sub">${k.completedIncidents} 起已自动完成</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-top"><span>网关降噪</span><span class="kpi-icon">${icon("layers", 16)}</span></div>
          <div class="kpi-value positive">${k.reductionRate}<small>%</small></div>
          <div class="kpi-sub">${overview.gateway.duplicates} 去重 · ${overview.gateway.merges} 合并</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-top"><span>Agent 会话</span><span class="kpi-icon">${icon("sparkles", 16)}</span></div>
          <div class="kpi-value">${k.deepSessions}</div>
          <div class="kpi-sub">L1 ${overview.gateway.tiers.L1 ?? 0} · L2 ${overview.gateway.tiers.L2 ?? 0} · L3 ${overview.gateway.tiers.L3 ?? 0}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-top"><span>分析队列</span><span class="kpi-icon">${icon("cpu", 16)}</span></div>
          <div class="kpi-value">${k.queueActive}<small>/ ${k.queueConcurrency}</small></div>
          <div class="kpi-sub">${esc(queueText)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-top"><span>平均评测</span><span class="kpi-icon">${icon("evaluation", 16)}</span></div>
          <div class="kpi-value">${fmtScore(k.avgEval)}</div>
          <div class="kpi-sub">证据落地 ${fmtScore(overview.evaluation.grounding)} · 工具效率 ${fmtScore(overview.evaluation.toolEfficiency)}</div>
        </div>
      </div>

      <div class="overview-grid">
        <article class="card">
          <div class="card-head">
            <div>
              <h2>服务拓扑</h2>
              <p>实时健康、P99 与依赖方向 · 点击节点查看相关事件</p>
            </div>
            <div class="legend">
              <span><i class="status-dot"></i>正常</span>
              <span><i class="status-dot degraded"></i>受影响</span>
              <span><i class="status-dot critical"></i>严重</span>
            </div>
          </div>
          <div class="topology-wrap" id="topology-live">${topologyView(overview.system, overview.topology)}</div>
        </article>
        <div class="stack">
          ${renderFunnelCard(overview)}
          ${renderSystemCard(overview)}
        </div>
      </div>

      <div class="overview-grid">
        <article class="card">
          <div class="card-head">
            <div>
              <h2>近期事件</h2>
              <p>每次事件只保留一个会话，持续合并新的信号</p>
            </div>
            <a class="text-link" href="#/incidents">查看全部 ${icon("chevronRight", 13)}</a>
          </div>
          ${
            recent.length
              ? `<div class="incident-list">${recent.slice(0, 6).map(incidentRowMarkup).join("")}</div>`
              : `<div class="empty-state compact"><strong>还没有事件</strong>注入一条演示告警，观察完整处理链。</div>`
          }
        </article>
        <article class="card">
          <div class="card-head">
            <div>
              <h2>分类洞察</h2>
              <p>按故障类别持续沉淀模式</p>
            </div>
            <span class="badge outline">${digests.length} 类</span>
          </div>
          ${
            digests.length
              ? `<div class="digest-list">${digests
                  .slice(0, 5)
                  .map(
                    (digest) => `<div class="digest-item">
                      <div class="digest-head"><strong>${esc(digest.label)}</strong><span>${digest.incidentCount} 起 · ${digest.deepCount} 深度</span></div>
                      <p>${esc(digest.summary)}</p>
                    </div>`
                  )
                  .join("")}</div>`
              : `<div class="empty-state compact">完成分析后将自动生成分类摘要。</div>`
          }
        </article>
      </div>
    </section>`;
  updateSystemChrome(overview.system);
  ensureShowcaseTimer();
  const badge = $("#nav-incident-count");
  if (badge) {
    badge.hidden = !k.activeIncidents;
    badge.textContent = k.activeIncidents || "";
  }
}

/* -------------------------------------------------------------------------- */
/* Incidents                                                                  */
/* -------------------------------------------------------------------------- */

function filteredIncidents() {
  const items = state.incidentsData?.incidents ?? [];
  const { q, tier, category, service } = state.filters.incidents;
  const needle = q.trim().toLowerCase();
  return items.filter((incident) => {
    if (tier && incident.tier !== tier) return false;
    if (category && incident.category !== category) return false;
    if (service && incident.service !== service) return false;
    if (needle) {
      const haystack = `${incident.title} ${incident.service} ${incident.alertname} ${incident.rootCause ?? ""} ${incident.categoryLabel ?? ""}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });
}

function renderIncidentsTable() {
  const list = filteredIncidents();
  const total = state.incidentsData?.total ?? 0;
  const count = $("#incidents-count");
  if (count) count.textContent = `${list.length} / ${total} 起事件`;
  const container = $("#incidents-list");
  if (!container) return;
  if (!list.length) {
    container.innerHTML = `<div class="empty-state"><strong>没有匹配的事件</strong>调整筛选条件，或者从右上角注入一条演示告警。</div>`;
    return;
  }
  container.innerHTML = `<div class="table-wrap"><table class="data-table">
    <thead><tr><th>事件</th><th>服务</th><th>分类</th><th>层级</th><th>状态</th><th>最近发生</th><th>评测</th></tr></thead>
    <tbody>${list
      .map((incident) => {
        const tierClass = incident.tier === "L3" ? "blue" : incident.tier === "L2" ? "orange" : "green";
        return `<tr class="clickable" data-incident-link="${esc(incident.id)}">
          <td><a class="cell-title" href="#/incidents/${encodeURIComponent(incident.id)}">${esc(incident.title)}</a><div class="cell-sub">${shortId(incident.id)} · ${esc(incident.categoryLabel ?? categoryLabel(incident.category))}</div></td>
          <td><span class="badge">${esc(incident.service)}</span></td>
          <td><span class="muted-text">${esc(categoryLabel(incident.category))}</span></td>
          <td><span class="badge ${tierClass}">${esc(incident.tier)}</span></td>
          <td>${incidentStatusMarkup(incident)}</td>
          <td><span class="muted-text">${esc(timeAgo(incident.lastSeenAt))}</span></td>
          <td><span class="mono">${fmtScore(incident.evalScore)}</span></td>
        </tr>`;
      })
      .join("")}</tbody>
  </table></div>`;
}

function renderIncidentsPage() {
  const items = state.incidentsData?.incidents ?? [];
  const allCategories = [...new Set(items.map((incident) => incident.category))].sort();
  const filters = state.filters.incidents;
  $("#view").innerHTML = `
    <section class="page">
      <div class="page-heading">
        <div>
          <p class="eyebrow">Incidents</p>
          <h1>事件</h1>
          <p class="lede">合并、去重后的统一事件会话。打开任意事件查看两阶段研判、完整证据链与评测结果。</p>
        </div>
        <div class="heading-actions">
          <button class="btn btn-secondary" type="button" data-refresh>${icon("refresh", 15)}刷新</button>
          <button class="btn btn-primary" type="button" data-open-demo>${icon("plus", 15)}注入告警</button>
        </div>
      </div>
      <div class="toolbar">
        <div class="search-field">
          ${icon("search", 15)}
          <input class="input" id="incident-search" type="search" placeholder="搜索事件、服务或根因…" value="${esc(filters.q)}" autocomplete="off" />
        </div>
        <select class="select" id="incident-tier" aria-label="按层级筛选">
          <option value="">全部层级</option>
          ${["L1", "L2", "L3"].map((tier) => `<option value="${tier}" ${filters.tier === tier ? "selected" : ""}>${tier}</option>`).join("")}
        </select>
        <select class="select" id="incident-category" aria-label="按分类筛选">
          <option value="">全部分类</option>
          ${allCategories.map((category) => `<option value="${esc(category)}" ${filters.category === category ? "selected" : ""}>${esc(categoryLabel(category))}</option>`).join("")}
        </select>
        ${filters.service ? `<button class="badge blue" type="button" data-clear-service title="清除服务筛选">${esc(filters.service)} ${icon("x", 12)}</button>` : ""}
        <span class="muted-text" id="incidents-count" style="margin-left:auto;font-size:12px"></span>
      </div>
      <div class="card table-card" style="padding:0">
        <div id="incidents-list"></div>
      </div>
    </section>`;
  renderIncidentsTable();
}

/* -------------------------------------------------------------------------- */
/* Incident detail                                                            */
/* -------------------------------------------------------------------------- */

function renderFastSection(incident) {
  const fast = incident.fastSummary;
  if (!fast) {
    return `<div class="empty-state compact">快速研判尚未生成。</div>`;
  }
  const generatedAt = fast.generatedAt ?? incident.firstSeenAt;
  const summaryText = fast.summary ?? fast.summary?.summary ?? "";
  const highlights = fast.highlights ?? [];
  const hypotheses = fast.hypotheses ?? [];
  const actions = fast.suggestedActions ?? [];
  return `<div class="fast-box">
    <div class="section-kicker"><span>${incident.tier === "L1" ? "本地直返" : "阶段 01 · 快速研判"}</span><span>${esc(timeAgo(generatedAt))}</span></div>
    <h3>${esc(fast.title ?? "快速研判")}</h3>
    <p>${esc(summaryText)}</p>
    ${
      highlights.length
        ? `<div class="chip-row">${highlights.map((item) => `<span class="chip">${esc(item)}</span>`).join("")}</div>`
        : ""
    }
    ${
      hypotheses.length
        ? `<div class="fast-foot">${hypotheses.map((item) => `<span>待验证：${esc(item)}</span>`).join("")}</div>`
        : ""
    }
    ${
      actions.length
        ? `<ul class="plain-list" style="margin-top:11px">${actions.map((item) => `<li><i class="bullet"></i><span>${esc(item)}</span></li>`).join("")}</ul>`
        : ""
    }
    <div class="fast-foot">
      <span>${esc(providerLabel(fast.provider ?? incident.provider))}${fast.model ? ` · ${esc(fast.model)}` : ""}</span>
      ${incident.triageLatencyMs !== null && incident.triageLatencyMs !== undefined ? `<span>${fmtDuration(incident.triageLatencyMs)}</span>` : ""}
      ${fast.cached ? `<span>模板缓存</span>` : ""}
      ${fast.fallbackReason ? `<span class="warning">已降级：${esc(fast.fallbackReason)}</span>` : ""}
    </div>
  </div>`;
}

function hypothesisBadge(status) {
  const normalized = String(status ?? "").toLowerCase();
  if (["supported", "confirmed", "已证实"].includes(normalized)) return `<span class="badge green">已证实</span>`;
  if (["rejected", "ruled_out", "排除"].includes(normalized)) return `<span class="badge outline">已排除</span>`;
  if (["likely", "supported?"].includes(normalized)) return `<span class="badge blue">高度可能</span>`;
  return `<span class="badge orange">待验证</span>`;
}

const PLAN_TASK_STATUS = {
  completed: "已完成",
  skipped: "已跳过",
  running: "进行中",
  pending: "待执行",
  failed: "失败"
};

const PLAN_PHASE_LABELS = {
  fast_triage: "快速研判",
  deep_context: "上下文检索",
  deep_investigation: "深度取证",
  guardrail: "护栏校验",
  completed: "已完成",
  awaiting_review: "待人工复核",
  deep_failed: "执行失败",
  recovered: "已恢复"
};

function planStatusBadge(status) {
  const map = {
    completed: ["green", "调查完成"],
    active: ["blue", "调查中"],
    awaiting_review: ["orange", "待人工复核"],
    failed: ["red", "执行失败"]
  };
  const [tone, label] = map[status] ?? ["outline", status ?? "—"];
  return `<span class="badge ${tone}">${esc(label)}</span>`;
}

function renderPlanCard(incident) {
  const plan = incident.plan;
  if (!plan) return "";
  const tasks = plan.tasks ?? [];
  const done = tasks.filter((task) => ["completed", "skipped"].includes(task.status)).length;
  const percent = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
  const budget = plan.budget ?? {};
  const checkpoint = plan.checkpoint ?? {};
  const history = [...(plan.history ?? [])].slice(-5).reverse();
  const taskIcon = (status) => {
    if (status === "completed") return icon("check", 12);
    if (status === "running") return icon("loader", 12);
    if (status === "failed") return icon("x", 12);
    if (status === "skipped") return icon("minus", 12);
    return icon("clock", 12);
  };
  return `<article class="card plan-card">
    <div class="card-head">
      <div><h2>调查计划</h2><p>Planner 拆解任务 · Executor 工具取证 · Verifier 校验结论，支持检查点恢复</p></div>
      <div class="plan-head-badges">
        ${checkpoint.recoveredAt ? `<span class="badge outline">${icon("reset", 11)}已恢复</span>` : ""}
        ${planStatusBadge(plan.status)}
      </div>
    </div>
    <div class="plan-progress">
      <div class="plan-progress-track"><i style="width:${percent}%"></i></div>
      <span>${done}/${tasks.length} 任务完成</span>
      <span class="plan-run">Run ${esc(shortId(plan.runId))}</span>
    </div>
    <div class="plan-task-list">
      ${tasks
        .map(
          (task) => `<div class="plan-task ${esc(task.status)}">
            <span class="plan-task-icon ${esc(task.status)}">${taskIcon(task.status)}</span>
            <div class="plan-task-copy">
              <div class="plan-task-title">
                <strong>${esc(task.title)}</strong>
                <span class="plan-task-status">${esc(PLAN_TASK_STATUS[task.status] ?? task.status)}</span>
              </div>
              <p>${esc(task.detail ?? "")}</p>
            </div>
            ${task.evidenceIds?.length ? `<span class="plan-ev-count">${task.evidenceIds.length} 证据</span>` : ""}
          </div>`
        )
        .join("")}
    </div>
    ${
      plan.hypotheses?.length
        ? `<div class="plan-hypotheses">
            <div class="report-label">${icon("branch", 14)}假设收敛</div>
            <div class="hypothesis-list">
              ${plan.hypotheses
                .map(
                  (item) => `<div class="hypothesis-item">${hypothesisBadge(item.status)}<div><strong>${esc(item.name)}</strong><p>${esc(item.rationale ?? "")}</p></div></div>`
                )
                .join("")}
            </div>
          </div>`
        : ""
    }
    <div class="plan-meta">
      <div><span>工具预算</span><strong>${budget.usedToolCalls ?? 0} / ${budget.maxToolCalls ?? 18}</strong></div>
      <div><span>最近工具</span><strong class="mono">${esc(checkpoint.lastTool ?? "—")}</strong></div>
      <div><span>检查点阶段</span><strong>${esc(PLAN_PHASE_LABELS[checkpoint.phase] ?? checkpoint.phase ?? "—")}</strong></div>
      <div><span>历史记录</span><strong>${(plan.history ?? []).length} 条</strong></div>
    </div>
    ${
      history.length
        ? `<details class="plan-history"><summary>查看计划执行历史（最近 ${history.length} 条）</summary>
            <div class="plan-history-list">
              ${history
                .map(
                  (entry) => `<div class="plan-history-row">
                    <span class="plan-history-time">${esc(fmtTime(entry.at))}</span>
                    <span class="plan-history-label">${esc(entry.label ?? "")}</span>
                    <span class="plan-history-detail">${esc(entry.detail ?? "")}</span>
                  </div>`
                )
                .join("")}
            </div>
          </details>`
        : ""
    }
  </article>`;
}

function renderGuardrails(guardrails) {
  if (!guardrails) return "";
  const checks = guardrails.checks ?? [];
  const passCount = checks.filter((item) => item.status === "pass").length;
  const tone = !guardrails.passed ? "red" : guardrails.requiresHumanReview || guardrails.requiresApproval ? "orange" : "green";
  const label = !guardrails.passed
    ? "需人工复核"
    : guardrails.requiresHumanReview
      ? "含可疑内容"
      : guardrails.requiresApproval
        ? "通过 · 有审批项"
        : "护栏通过";
  return `<div class="guardrail-panel ${guardrails.passed ? "ok" : "review"}">
    <div class="guardrail-head">
      <div class="guardrail-title">${icon("shield", 15)}<span>报告护栏</span><span class="badge ${tone}">${label}</span></div>
      <p class="guardrail-summary">${esc(guardrails.summary ?? "")}</p>
    </div>
    <div class="guardrail-meta">
      <span>${passCount}/${checks.length} 项通过</span>
      ${guardrails.requiresApproval ? `<span class="guardrail-warn-text">${guardrails.approvalCount} 项变更待人工审批</span>` : "<span>无待审批变更</span>"}
      ${guardrails.highRiskCount ? `<span class="guardrail-danger-text">${guardrails.highRiskCount} 项高风险</span>` : ""}
      <span>校验轨迹 ${guardrails.traceSteps ?? 0} 步</span>
    </div>
    <div class="guardrail-checks">
      ${checks
        .map(
          (item) => `<div class="guardrail-check ${esc(item.status)}">
            <span class="guardrail-dot ${esc(item.status)}"></span>
            <div><strong>${esc(item.label)}</strong><p>${esc(item.detail)}</p></div>
          </div>`
        )
        .join("")}
    </div>
  </div>`;
}

function renderDeepReport(report) {
  const confidence = Math.round((Number(report.confidence) || 0) * 100);
  const actionBadge = (priority) => {
    const p = String(priority ?? "P1").toUpperCase();
    return `<span class="badge ${p === "P0" ? "red" : p === "P1" ? "orange" : ""}">${esc(p)}</span>`;
  };
  const riskBadge = (action) => {
    if (!action?.requiresApproval) return "";
    const high = action.riskLevel === "high";
    return `<span class="badge ${high ? "red" : "orange"} action-risk-badge">${high ? "高风险" : "变更"} · 需审批</span>`;
  };
  return `
    <div class="deep-box">
      <div class="section-kicker"><span>阶段 02 · 深度根因</span><span>证据融合报告</span></div>
      <div class="report-body"><p>${esc(report.executiveSummary)}</p></div>
      ${renderGuardrails(report.guardrails)}
      <div class="report-block">
        <div class="report-label">${icon("sparkles", 14)}根因判断</div>
        <div class="root-cause-box">
          <p>${esc(report.rootCause)}</p>
          <div class="confidence-row"><span>置信度 ${confidence}%</span><span class="confidence-bar"><i style="width:${confidence}%"></i></span></div>
        </div>
      </div>
      ${report.impact ? `<div class="report-block"><div class="report-label">${icon("activity", 14)}影响范围</div><p class="muted-text" style="font-size:12.5px;line-height:1.6">${esc(report.impact)}</p></div>` : ""}
      ${
        report.hypotheses?.length
          ? `<div class="report-block">
              <div class="report-label">${icon("branch", 14)}假设对照</div>
              <div class="hypothesis-list">
                ${report.hypotheses
                  .map(
                    (item) => `<div class="hypothesis-item">${hypothesisBadge(item.status)}<div><strong>${esc(item.name)}</strong><p>${esc(item.rationale)}</p></div></div>`
                  )
                  .join("")}
              </div>
            </div>`
          : ""
      }
      ${
        report.actions?.length
          ? `<div class="report-block">
              <div class="report-label">${icon("shield", 14)}处置建议</div>
              <ol class="action-list">
                ${report.actions
                  .map(
                    (action) => `<li class="action-item">
                      <div class="action-top">${actionBadge(action.priority)}<div class="action-text">${esc(action.action)}</div>${riskBadge(action)}</div>
                      ${action.rationale ? `<p class="action-note">${esc(action.rationale)}</p>` : ""}
                      ${action.requiresApproval ? `<div class="action-approval">${icon("shield", 12)}<span>${esc(action.approvalReason ?? "需人工审批后执行")}</span></div>` : ""}
                      ${action.verification ? `<div class="action-verify">${icon("check", 13)}<span>${esc(action.verification)}</span></div>` : ""}
                    </li>`
                  )
                  .join("")}
              </ol>
            </div>`
          : ""
      }
      ${
        (report.verification?.length || report.nextSteps?.length)
          ? `<div class="two-col-mini">
              ${
                report.verification?.length
                  ? `<div><div class="report-label">${icon("check", 14)}恢复验证</div><ul class="plain-list">${report.verification.map((item) => `<li><i class="bullet"></i><span>${esc(item)}</span></li>`).join("")}</ul></div>`
                  : ""
              }
              ${
                report.nextSteps?.length
                  ? `<div><div class="report-label">${icon("arrowUpRight", 14)}后续动作</div><ul class="plain-list">${report.nextSteps.map((item) => `<li><i class="bullet"></i><span>${esc(item)}</span></li>`).join("")}</ul></div>`
                  : ""
              }
            </div>`
          : ""
      }
    </div>`;
}

function renderDeepSection(incident) {
  const report = incident.deepReport;
  if (report) return renderDeepReport(report);
  if (incident.status === "queued" || incident.status === "investigating") {
    return `<div class="analyzing-box">
      ${icon("loader", 20)}
      <div><strong>Agent 正在沿上下游取证</strong><span>读取指标、trace、日志、发布与配置，证据与步骤会实时出现在下方。</span></div>
    </div>`;
  }
  if (incident.resolutionStatus === "fast_only") {
    return `<div class="notice" style="margin-top:14px">${icon("alert", 16)}<div>深度调查未完成，已保留快速研判结果。${incident.metadata?.error ? `错误：${esc(incident.metadata.error)}` : ""}</div></div>`;
  }
  if (incident.tier === "L2") {
    return `<div class="notice blue" style="margin-top:14px">${icon("info", 16)}<div>本地策略判断该告警无需启动多步 Agent，只保留 L2 快速研判，避免多余会话与成本。</div></div>`;
  }
  if (incident.tier === "L1") {
    return "";
  }
  return "";
}

function renderStepper(incident) {
  const fastDone = Boolean(incident.fastSummary);
  const local = incident.tier === "L1";
  const deepDone = Boolean(incident.deepReport);
  const deepRunning = ["queued", "investigating"].includes(incident.status);
  const secondState = local ? "" : deepDone ? "done" : deepRunning ? "running" : "";
  const secondIcon = deepDone ? icon("check", 13) : deepRunning ? icon("loader", 13) : "02";
  const secondTitle = local ? "跳过 Agent" : incident.tier === "L2" ? "跳过深度调查" : "深度根因";
  const secondSub = local
    ? "不调用模型"
    : deepDone
      ? `${fmtDuration(incident.deepLatencyMs)} · 证据 ${incident.evidence.length} 条`
      : deepRunning
        ? "工具取证中"
        : incident.tier === "L2"
          ? "按策略跳过"
          : "等待完成";
  return `<div class="stepper">
    <div class="step-item ${fastDone ? "done" : ""}">
      <span class="step-number">${fastDone ? icon("check", 13) : "01"}</span>
      <div class="step-copy"><strong>${local ? "本地直返" : "快速研判"}</strong><span>${
        incident.tier === "L1" ? "模板 / 噪声策略 · 零模型调用" : fastDone ? `${fmtDuration(incident.triageLatencyMs)} · 先给出现场摘要` : "生成中"
      }</span></div>
    </div>
    <div class="step-connector"></div>
    <div class="step-item ${secondState}">
      <span class="step-number">${secondIcon}</span>
      <div class="step-copy"><strong>${secondTitle}</strong><span>${secondSub}</span></div>
    </div>
  </div>`;
}

function renderEvidence(incident) {
  const evidence = [...(incident.evidence ?? [])].sort(
    (a, b) => Number(b.usedInFinal) - Number(a.usedInFinal) || String(a.createdAt).localeCompare(String(b.createdAt))
  );
  if (!evidence.length) {
    return `<div class="empty-state"><strong>${incident.tier === "L1" || incident.tier === "L2" ? "没有启动外部取证" : "暂无证据"}</strong>${
      incident.tier === "L1" ? "该告警由本地模板/噪声策略直接返回。" : incident.tier === "L2" ? "L2 只输出快速研判，不调用 MCP 工具。" : "关联知识或工具结果将出现在这里。"
    }</div>`;
  }
  const usedCount = evidence.filter((item) => item.usedInFinal).length;
  return `<div class="evidence-summary" style="margin-bottom:12px">${usedCount} / ${evidence.length} 条证据被最终报告引用</div>
    <div class="evidence-grid">
      ${evidence
        .map(
          (item) => `<article class="evidence-card ${item.usedInFinal ? "used" : ""}">
            <div class="evidence-head">
              <span class="evidence-kind">${icon(sourceIcon(item.sourceType), 13)}${esc(evidenceSourceLabel(item.sourceType))}</span>
              <span class="evidence-title" title="${esc(item.sourceId)}">${esc(item.title)}</span>
              ${
                item.usedInFinal
                  ? `<span class="used-flag">${icon("check", 12)}已引用</span>`
                  : `<span class="used-flag muted">未引用</span>`
              }
            </div>
            <p>${esc(item.snippet)}</p>
            <details><summary>查看原始数据</summary><pre class="json-block">${formatJson(item.payload)}</pre></details>
          </article>`
        )
        .join("")}
    </div>`;
}

function renderTrace(incident) {
  const trace = incident.trace ?? [];
  if (!trace.length) {
    return `<div class="empty-state compact">该事件还没有执行步骤。</div>`;
  }
  return `<div class="trace-list">
    ${trace
      .map((step) => {
        const flags = [];
        if (step.kind === "tool") {
          if (step.duplicateStep) flags.push('<span class="flag dup">重复调用</span>');
          else if (step.useful === true) flags.push('<span class="flag used">已采用</span>');
          else if (step.useful === false) flags.push('<span class="flag unused">未采用</span>');
        }
        const meta = [];
        if (step.durationMs) meta.push(fmtDuration(step.durationMs));
        if (step.inputTokens || step.outputTokens) meta.push(`${fmtTokens(step.inputTokens)} / ${fmtTokens(step.outputTokens)} tok`);
        return `<div class="trace-step ${esc(step.kind)}">
          <div class="trace-seq">${String(step.seq).padStart(2, "0")}</div>
          <div class="trace-body">
            <div class="trace-head">
              <span class="trace-name">${esc(step.name)}</span>
              <span class="badge outline">${esc(kindLabel(step.kind))}</span>
              <span class="trace-stage">${esc(stageLabel(step.stage))}</span>
              ${meta.length ? `<span class="trace-meta">${meta.map(esc).join(" · ")}</span>` : ""}
            </div>
            <p class="trace-summary">${esc(step.summary || "—")}</p>
            ${flags.length ? `<div class="trace-flags">${flags.join("")}</div>` : ""}
            <details><summary>查看输入 / 输出</summary><pre class="json-block">${formatJson({
              input: step.input,
              output: step.output
            })}</pre></details>
          </div>
        </div>`;
      })
      .join("")}
  </div>`;
}

function renderAlertsCard(incident) {
  const alerts = incident.alerts ?? [];
  if (!alerts.length) return "";
  const first = alerts.slice(0, 3);
  const rest = alerts.slice(3);
  const alertLine = (alert) => `<div class="alert-item">
    <span class="status-dot ${alert.severity === "critical" ? "critical" : alert.severity === "high" ? "degraded" : ""}"></span>
    <span class="alert-message" title="${esc(alert.message)}">${esc(alert.message)}</span>
    ${alert.deduped ? '<span class="badge outline">已去重</span>' : alert.processingAction === "merge" || alert.processingAction === "escalate_merge" ? '<span class="badge blue">已合并</span>' : ""}
    <span class="faint-text" style="font-size:11px;white-space:nowrap">${esc(timeAgo(alert.receivedAt))}</span>
  </div>`;
  return `<article class="card">
    <div class="card-head">
      <div><h2>会话信号</h2><p>同一会话持续吸收重复与相关告警，不重复启动 Agent</p></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end">
        <span class="badge">${incident.alertCount} 告警</span>
        ${incident.duplicateCount ? `<span class="badge green">${incident.duplicateCount} 去重</span>` : ""}
        ${incident.mergedCount ? `<span class="badge blue">${incident.mergedCount} 合并</span>` : ""}
      </div>
    </div>
    <div class="alert-feed">
      ${first.map(alertLine).join("")}
      ${
        rest.length
          ? `<details><summary style="cursor:pointer;font-size:11.5px;color:var(--blue)">展开其余 ${rest.length} 条信号</summary><div class="alert-feed" style="margin-top:8px">${rest.map(alertLine).join("")}</div></details>`
          : ""
      }
    </div>
  </article>`;
}

function renderEvaluationRail(incident) {
  const evaluation = incident.evaluation;
  if (!evaluation) {
    return `<article class="card rail-card">
      <div class="card-head" style="margin-bottom:10px"><div><h2>评测</h2><p>分析完成后自动评分</p></div></div>
      <div class="skeleton" style="height:84px;border-radius:14px"></div>
    </article>`;
  }
  const dims = [
    ["证据落地", evaluation.grounding],
    ["工具效率", evaluation.toolEfficiency],
    ["安全", evaluation.safety],
    ["完整度", evaluation.completeness]
  ];
  const notes = evaluation.details?.notes ?? [];
  return `<article class="card rail-card">
    <div class="card-head" style="margin-bottom:13px">
      <div><h2>评测</h2><p>自动评分 · 可持续回流</p></div>
      ${evaluation.humanVerdict && evaluation.humanVerdict !== "pending" ? `<span class="badge ${evaluation.humanVerdict === "correct" ? "green" : evaluation.humanVerdict === "incorrect" ? "red" : "outline"}">${evaluation.humanVerdict === "correct" ? "人工确认" : evaluation.humanVerdict === "incorrect" ? "人工否定" : "待复核"}</span>` : ""}
    </div>
    <div class="score-row">
      ${scoreRing(evaluation.overall, { size: 78, stroke: 6.5 })}
      <div class="score-copy"><strong>综合得分</strong><span>${evaluation.usefulSteps} 个有效步骤 · ${evaluation.uselessSteps} 个低效步骤</span></div>
    </div>
    <div class="dimension-list">
      ${dims
        .map(
          ([label, value]) => `<div class="dimension-row"><span>${label}</span><div class="dimension-track"><i style="width:${Math.round((Number(value) || 0) * 100)}%"></i></div><strong>${fmtScore(value)}</strong></div>`
        )
        .join("")}
    </div>
    <div class="eval-foot"><span>共 ${evaluation.totalSteps} 个轨迹步骤</span><span>${fmtTime(evaluation.updatedAt)} 更新</span></div>
    ${notes.length ? `<div class="eval-notes">${notes.slice(0, 2).map((note) => `<div>${esc(note)}</div>`).join("")}</div>` : ""}
  </article>`;
}

function renderFeedbackRail(incident) {
  const verdict = incident.datasetCase?.verdict ?? "pending";
  return `<article class="card rail-card">
    <div class="card-head" style="margin-bottom:8px">
      <div><h2>人工反馈</h2><p>修正后的样本会进入数据集或隔离集</p></div>
    </div>
    <div class="form-field">
      <label class="form-label" for="feedback-root-cause">真实根因（可选）</label>
      <textarea class="textarea" id="feedback-root-cause" rows="3" placeholder="补充或修正根因，帮助沉淀高质量样本…"></textarea>
    </div>
    <div class="form-field" style="margin-top:9px">
      <input class="input" id="feedback-notes" type="text" placeholder="备注（可选）" autocomplete="off" />
    </div>
    <div class="feedback-buttons">
      <button class="feedback-btn ${verdict === "correct" ? "selected" : ""}" type="button" data-feedback="correct">${icon("check", 14)}结论正确</button>
      <button class="feedback-btn negative ${verdict === "incorrect" ? "selected" : ""}" type="button" data-feedback="incorrect">${icon("x", 14)}结论有误</button>
    </div>
    <button class="btn btn-ghost btn-sm" style="width:100%;margin-top:6px" type="button" data-feedback="unknown">暂不判定 / 待复核</button>
  </article>`;
}

function renderRoutingRail(incident) {
  const meta = incident.metadata ?? {};
  const provider = incident.provider ?? meta.fastProvider ?? "local";
  const fallback = meta.fallbackReason ?? meta.fastFallbackReason;
  return `<article class="card rail-card">
    <div class="card-head" style="margin-bottom:10px">
      <div><h2>路由与用量</h2><p>本地策略决定是否启动 Agent</p></div>
      <span class="badge ${incident.tier === "L3" ? "blue" : incident.tier === "L2" ? "orange" : "green"}">${esc(incident.tier ?? "—")}</span>
    </div>
    <div class="kv-list">
      <div class="kv-row"><span>决策</span><span>${esc(policyActionLabel(incident.policyDecision))}</span></div>
      <div class="kv-row"><span>Provider</span><span>${esc(providerLabel(provider))}</span></div>
      <div class="kv-row"><span>Model</span><span class="mono">${esc(incident.model ?? "—")}</span></div>
      <div class="kv-row"><span>Tokens</span><span>${fmtTokens(incident.inputTokens)} in · ${fmtTokens(incident.outputTokens)} out</span></div>
      <div class="kv-row"><span>估算成本</span><span>$${Number(incident.costUsd ?? 0).toFixed(4)}</span></div>
      <div class="kv-row"><span>首次发生</span><span>${esc(fmtDateTime(incident.firstSeenAt))}</span></div>
      <div class="kv-row"><span>快速研判</span><span>${incident.triageLatencyMs != null ? fmtDuration(incident.triageLatencyMs) : "—"}</span></div>
      ${incident.deepLatencyMs != null ? `<div class="kv-row"><span>深度调查</span><span>${fmtDuration(incident.deepLatencyMs)}</span></div>` : ""}
    </div>
    ${
      incident.policyReasons?.length
        ? `<ul class="reason-list">${incident.policyReasons.map((reason) => `<li><i class="bullet"></i><span>${esc(reason)}</span></li>`).join("")}</ul>`
        : ""
    }
    ${fallback ? `<div class="notice" style="margin-top:11px">${icon("alert", 15)}<div>Fallback：${esc(fallback)}</div></div>` : ""}
  </article>`;
}

function renderIncidentPage() {
  const incident = state.incident;
  if (!incident) return;
  const tierClass = incident.tier === "L3" ? "blue" : incident.tier === "L2" ? "orange" : "green";
  const sevClass = incident.severity === "critical" || incident.severity === "high" ? "negative" : incident.severity === "medium" ? "warning" : "positive";
  const hasAnalysisCard = incident.tier !== "L1" || Boolean(incident.fastSummary);
  $("#view").innerHTML = `
    <section class="page">
      <a class="back-link" href="#/incidents">${icon("arrowLeft", 15)}返回事件</a>
      <div class="detail-heading">
        <div>
          <p class="eyebrow">Incident · ${shortId(incident.id)}</p>
          <h1>${esc(incident.title)}</h1>
          <div class="detail-meta">
            <span>${icon("layers", 14)}${esc(incident.service)}</span>
            <span><i class="status-dot ${incident.severity === "critical" ? "critical" : incident.severity === "high" ? "degraded" : ""}"></i>${esc(severityLabel(incident.severity))}</span>
            <span>${esc(categoryLabel(incident.category))}</span>
            <span>${icon("clock", 14)}${esc(timeAgo(incident.firstSeenAt))}发生</span>
            <span>${incident.alertCount} 条信号</span>
          </div>
        </div>
        <div class="detail-status">
          <span class="badge ${tierClass}">${esc(incident.tier)}</span>
          ${incidentStatusMarkup(incident)}
        </div>
      </div>

      <div class="detail-grid">
        <div class="stack">
          ${
            hasAnalysisCard
              ? `<article class="card">
                  <div class="card-head" style="margin-bottom:14px">
                    <div><h2>${incident.tier === "L1" ? "本地直返" : "两阶段分析"}</h2><p>${
                      incident.tier === "L1" ? "已知噪声与模板直接返回，不消耗模型调用" : incident.tier === "L2" ? "先给出可读摘要，避免不必要调查" : "快速研判先止血，深度调查再收敛根因"
                    }</p></div>
                    ${incident.confidence != null ? `<span class="badge outline">置信度 ${Math.round(Number(incident.confidence) * 100)}%</span>` : ""}
                  </div>
                  ${renderStepper(incident)}
                  ${renderFastSection(incident)}
                  ${renderDeepSection(incident)}
                </article>`
              : ""
          }
          ${renderPlanCard(incident)}
          <article class="card">
            <div class="card-head">
              <div><h2>证据</h2><p>MCP 工具、Skill 与 Wiki 的联合取证，标注是否进入最终报告</p></div>
              <span class="badge outline">${(incident.evidence ?? []).length} 条</span>
            </div>
            ${renderEvidence(incident)}
          </article>
          ${renderAlertsCard(incident)}
          <article class="card">
            <div class="card-head">
              <div><h2>执行轨迹</h2><p>每一步工具调用、推理与结论都可回放、可评测</p></div>
              <span class="badge outline">${(incident.trace ?? []).length} 步</span>
            </div>
            ${renderTrace(incident)}
          </article>
        </div>
        <div class="stack">
          ${renderEvaluationRail(incident)}
          ${renderFeedbackRail(incident)}
          ${renderRoutingRail(incident)}
        </div>
      </div>
    </section>`;
}

/* -------------------------------------------------------------------------- */
/* Demo modal                                                                 */
/* -------------------------------------------------------------------------- */

async function openDemoModal() {
  let overview = state.overview ?? state.overviewCache;
  if (!overview) overview = await ensureOverviewCache();
  const presets = overview?.presets ?? [];
  const dotClass = (severity) => (severity === "critical" ? "critical" : severity === "high" ? "degraded" : "");
  openModal(
    `<div class="modal-head">
      <div>
        <p class="eyebrow">Live Demo</p>
        <h2>注入一条现场告警</h2>
        <p>观察本地降噪 → 三层路由 → 两阶段取证 → 评测与数据集回流。所有工具均为只读。</p>
      </div>
      <button class="icon-btn" type="button" data-close-modal aria-label="关闭">${icon("x", 18)}</button>
    </div>
    <div class="demo-grid" id="demo-grid">
      ${presets
        .map(
          (preset) => `<button class="demo-option" type="button" data-demo-preset="${esc(preset.id)}">
            <i class="status-dot ${dotClass(preset.severity)}"></i>
            <span class="demo-option-copy">
              <span class="demo-option-top"><strong>${esc(preset.label)}</strong><span class="badge ${preset.expectedTier === "L3" ? "blue" : preset.expectedTier === "L2" ? "orange" : "green"}">${esc(preset.expectedTier)}</span></span>
              <p>${esc(preset.description)}</p>
            </span>
          </button>`
        )
        .join("")}
    </div>
    <div class="modal-foot">
      <button class="btn btn-ghost btn-sm" type="button" data-demo-reset>${icon("reset", 14)}清除当前故障场景</button>
      <span class="modal-foot-note">本地环境 · 自动合并重复信号 · 不会调用写操作</span>
    </div>`,
    { type: "demo", blocksRefresh: true, size: "wide" }
  );
}

async function injectDemoPreset(preset, button) {
  $$("#demo-grid .demo-option").forEach((item) => (item.disabled = true));
  if (button) button.innerHTML = `<span class="status-dot degraded"></span><span class="demo-option-copy"><strong>正在注入…</strong><p>网关正在判定去重与路由层级</p></span>`;
  try {
    const result = await api.demoInject(preset, {
      count: preset === "duplicate-burst" ? 40 : undefined
    });
    closeModal();
    if (result.deduplicated && !result.created) {
      toast(`命中已有会话 · 去重 ${result.deduplicated} 条 · 未新建 Agent 会话`);
    } else if (result.submitted > 1) {
      toast(`${result.submitted} 条并发告警 → 新建 ${result.created} · 去重 ${result.deduplicated} · 合并 ${result.merged}`);
    } else if (result.tier === "L1") {
      toast("已由本地模板直返 · 未调用模型");
    } else if (result.tier === "L2") {
      toast("已完成 L2 快速研判 · 未启动深度调查");
    } else if (result.merged) {
      toast(result.escalated ? "已合并到已有会话并升级为 L3" : "已合并到已有会话");
    } else {
      toast("已进入 L3 深度根因调查");
    }
    if (state.route.name !== "overview") {
      location.hash = "#/overview";
    } else {
      await refreshCurrentRoute({ silent: true });
    }
  } catch (error) {
    toast(error.message, "error");
    $$("#demo-grid .demo-option").forEach((item) => (item.disabled = false));
    await openDemoModal();
  }
}

/* -------------------------------------------------------------------------- */
/* Noise & templates                                                          */
/* -------------------------------------------------------------------------- */

function renderNoisePage() {
  const data = state.noiseData;
  const findings = data.findings ?? [];
  const templates = data.templates ?? [];
  $("#view").innerHTML = `
    <section class="page">
      <div class="page-heading">
        <div>
          <p class="eyebrow">Noise Control</p>
          <h1>噪声与模板</h1>
          <p class="lede">让重复、定时和已知无害的告警在本地结束，不进入模型上下文。</p>
        </div>
        <div class="heading-actions">
          <button class="btn btn-secondary" type="button" data-rescan-noise>${icon("refresh", 15)}重新扫描</button>
          <button class="btn btn-primary" type="button" data-new-template>${icon("plus", 15)}新建模板</button>
        </div>
      </div>

      <div class="card-head" style="padding:0 2px 10px">
        <div><h2 style="margin:0;font-size:16px">每日 / 高频噪声</h2><p class="card-title-sub">基于历史重复模式自动识别，最近扫描 ${esc(timeAgo(data.lastScanAt))}</p></div>
        <span class="badge ${findings.length ? "orange" : "green"}">${findings.length} 项发现</span>
      </div>
      <div style="margin-bottom:24px">
        ${
          findings.length
            ? findings
                .map(
                  (finding) => `<article class="noise-card">
                    <div>
                      <div class="noise-meta">
                        <span class="badge ${finding.patternType === "daily_recurring" ? "orange" : ""}">${finding.patternType === "daily_recurring" ? "每日复发" : "高频低风险"}</span>
                        <span>${esc(finding.service)}</span><span>·</span><span>${esc(categoryLabel(finding.category))}</span><span>·</span><span>${finding.daysSeen} 天 / ${finding.occurrences} 次</span>
                        ${finding.typicalWindow ? `<span>· ${esc(finding.typicalWindow)}</span>` : ""}
                      </div>
                      <h3>${esc(finding.alertname)}</h3>
                      <p>${esc(finding.summary)}</p>
                    </div>
                    <div class="noise-actions">
                      <span class="badge ${finding.recommendation === "template_only" ? "green" : "blue"}">${finding.recommendation === "template_only" ? "模板直返" : "批摘要"}</span>
                      ${finding.status === "candidate" ? `<button class="mini-action" type="button" data-noise-id="${esc(finding.id)}" data-noise-status="acknowledged">确认</button>` : `<span class="badge outline">已确认</span>`}
                      <button class="mini-action bad" type="button" data-noise-id="${esc(finding.id)}" data-noise-status="dismissed">忽略</button>
                    </div>
                  </article>`
                )
                .join("")
            : `<div class="card"><div class="empty-state compact"><strong>没有发现噪声模式</strong>至少需要 3 天、同一时段附近的重复低风险告警。</div></div>`
        }
      </div>

      <div class="card-head" style="padding:0 2px 12px">
        <div><h2 style="margin:0;font-size:16px">本地模板库</h2><p class="card-title-sub">命中后直接返回答案，critical 默认绕过模板保护</p></div>
        <span class="badge outline">${templates.filter((template) => template.enabled).length} / ${templates.length} 已启用</span>
      </div>
      <div class="template-grid">
        ${templates
          .map((template) => {
            const match = template.match ?? {};
            const chips = [
              match.alertname_regex && `告警 /${match.alertname_regex}/`,
              match.keyword_regex && `关键词 /${match.keyword_regex}/`,
              ...(match.services ?? []).map((service) => `服务 ${service}`),
              ...(match.categories ?? []).map((category) => categoryLabel(category)),
              ...(match.severity_in ?? []).map((severity) => severityLabel(severity))
            ].filter(Boolean);
            return `<article class="template-card">
              <div class="template-head">
                <div><h3>${esc(template.name)}</h3><p style="margin:3px 0 0;font-size:11.5px">${esc(template.description || "本地直返模板")}</p></div>
                <label class="toggle" title="${template.enabled ? "点击停用" : "点击启用"}">
                  <input type="checkbox" data-template-toggle="${esc(template.id)}" ${template.enabled ? "checked" : ""} aria-label="启用 ${esc(template.name)}" />
                  <span class="toggle-track"></span>
                </label>
              </div>
              <div class="chip-row" style="margin:0 0 11px">${chips.map((chip) => `<span class="chip">${esc(chip)}</span>`).join("")}</div>
              <div class="template-response"><strong>${esc(template.responseTitle)}</strong><div style="margin-top:3px">${esc(truncate(template.responseBody, 150))}</div></div>
              <div class="fast-foot"><span>命中 ${template.hitCount ?? 0} 次</span>${template.lastHitAt ? `<span>最近 ${esc(timeAgo(template.lastHitAt))}</span>` : ""}<span>${template.enabled ? "本地直返" : "已停用"}</span></div>
            </article>`;
          })
          .join("")}
      </div>
    </section>`;
}

function openTemplateModal() {
  openModal(
    `<form id="template-form">
      <div class="modal-head">
        <div><p class="eyebrow">Local Template</p><h2>新建直返模板</h2><p>当告警命中条件且非 critical 时，本地返回，不调用模型。</p></div>
        <button class="icon-btn" type="button" data-close-modal aria-label="关闭">${icon("x", 18)}</button>
      </div>
      <div class="form-grid">
        <div class="form-field full"><label class="form-label" for="tpl-name">模板名称</label><input class="input" id="tpl-name" name="name" required placeholder="例如：夜间定时任务抖动" /></div>
        <div class="form-field"><label class="form-label" for="tpl-alert-regex">告警名正则</label><input class="input" id="tpl-alert-regex" name="alertnameRegex" placeholder="Synthetic|Probe" /></div>
        <div class="form-field"><label class="form-label" for="tpl-keyword-regex">关键词正则</label><input class="input" id="tpl-keyword-regex" name="keywordRegex" placeholder="nightly|staging" /></div>
        <div class="form-field"><label class="form-label" for="tpl-services">服务（逗号分隔）</label><input class="input" id="tpl-services" name="services" placeholder="edge-gateway, checkout-api" /></div>
        <div class="form-field">
          <span class="form-label">适用级别</span>
          <div class="chip-row" style="margin-top:7px">
            ${["low", "medium", "high"]
              .map((sev) => `<label class="chip" style="cursor:pointer;padding:5px 9px"><input type="checkbox" name="severityIn" value="${sev}" ${sev === "low" || sev === "medium" ? "checked" : ""} style="margin:0 4px 0 0"/>${severityLabel(sev)}</label>`)
              .join("")}
          </div>
        </div>
        <div class="form-field full"><label class="form-label" for="tpl-response-title">返回标题</label><input class="input" id="tpl-response-title" name="responseTitle" placeholder="已知噪声：夜间巡检" /></div>
        <div class="form-field full"><label class="form-label" for="tpl-response-body">返回内容</label><textarea class="textarea" id="tpl-response-body" name="responseBody" rows="3" required placeholder="解释为什么这是已知噪声，以及何时需要升级…"></textarea></div>
        <div class="form-field full"><label class="form-label" for="tpl-actions">建议动作（每行一条）</label><textarea class="textarea" id="tpl-actions" name="actions" rows="2" placeholder="确认计划任务窗口&#10;持续超过 15 分钟再升级"></textarea></div>
      </div>
      <div class="modal-foot">
        <span class="modal-foot-note">模板命中会实时累加，可在评测视图中观察直返比例。</span>
        <div style="display:flex;gap:8px"><button class="btn btn-secondary" type="button" data-close-modal>取消</button><button class="btn btn-primary" type="submit">创建模板</button></div>
      </div>
    </form>`,
    { type: "template", blocksRefresh: true }
  );
}

async function createTemplateFromForm() {
  const form = $("#template-form");
  if (!form) return;
  const data = new FormData(form);
  const name = String(data.get("name") ?? "").trim();
  const responseBody = String(data.get("responseBody") ?? "").trim();
  if (!name || !responseBody) {
    toast("请填写模板名称和返回内容", "error");
    return;
  }
  const services = String(data.get("services") ?? "")
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean);
  const severityIn = data.getAll("severityIn").map(String);
  const actions = String(data.get("actions") ?? "")
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);
  try {
    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    await api.templateCreate({
      name,
      alertnameRegex: String(data.get("alertnameRegex") ?? "").trim(),
      keywordRegex: String(data.get("keywordRegex") ?? "").trim(),
      services,
      severityIn: severityIn.length ? severityIn : ["low", "medium"],
      responseTitle: String(data.get("responseTitle") ?? "").trim() || name,
      responseBody,
      suggestedActions: actions
    });
    closeModal();
    toast("模板已创建并启用");
    await refreshCurrentRoute({ silent: true });
  } catch (error) {
    toast(error.message, "error");
    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.disabled = false;
  }
}

/* -------------------------------------------------------------------------- */
/* Knowledge                                                                  */
/* -------------------------------------------------------------------------- */

function renderKnowledgePage() {
  const data = state.knowledgeData;
  const mcp = data.mcp;
  const docs = data.docs ?? [];
  $("#view").innerHTML = `
    <section class="page">
      <div class="page-heading">
        <div>
          <p class="eyebrow">Tools & Knowledge</p>
          <h1>知识与工具</h1>
          <p class="lede">MCP 只读工具提供现场事实，Skill 与 Wiki 把排查方法和系统上下文交给 Agent。</p>
        </div>
        <div class="heading-actions">
          <button class="btn btn-secondary" type="button" data-knowledge-reload>${icon("refresh", 15)}重新加载知识库</button>
        </div>
      </div>

      <div class="mcp-grid">
        ${(mcp.servers ?? [])
          .map(
            (server) => `<article class="mcp-card">
              <div class="mcp-head">
                <div style="display:flex;align-items:center;gap:8px"><i class="status-dot ${server.connected ? "" : "muted"}"></i><strong>${esc(server.label)}</strong></div>
                <span class="badge outline">${esc(server.transport)}</span>
              </div>
              <div class="fast-foot" style="margin-top:8px"><span>${server.toolCount} 个工具</span><span>${server.connected ? "已连接" : "未连接"}</span><span>${data.status.skills} Skills · ${data.status.wiki} Wiki</span></div>
              <details><summary style="cursor:pointer;font-size:11.5px;color:var(--blue);margin-top:8px">查看已注册工具</summary>
                <div class="mcp-tools">${(server.tools ?? []).map((tool) => `<span class="chip" title="${esc(tool.description ?? "")}">${esc(tool.raw ?? tool.name ?? tool.qualifiedName ?? "")}</span>`).join("")}</div>
              </details>
            </article>`
          )
          .join("")}
        ${
          mcp.errors?.length
            ? `<div class="notice" style="margin-bottom:0">${icon("info", 16)}<div>${esc(mcp.errors.join(" · "))}</div></div>`
            : ""
        }
      </div>

      <div class="toolbar">
        <div class="knowledge-tabs" role="tablist">
          ${[
            ["all", "全部"],
            ["skill", "Skills"],
            ["wiki", "Wiki"]
          ]
            .map(([value, label]) => `<button class="seg-tab ${state.filters.knowledgeTab === value ? "active" : ""}" type="button" data-knowledge-tab="${value}">${label}</button>`)
            .join("")}
        </div>
        <div class="search-field">
          ${icon("search", 15)}
          <input class="input" id="knowledge-search" type="search" placeholder="搜索知识、标签或服务…" value="${esc(state.filters.knowledgeQ)}" autocomplete="off" />
        </div>
        <span class="muted-text" id="knowledge-count" style="font-size:12px"></span>
      </div>
      <div class="knowledge-grid" id="knowledge-grid"></div>
    </section>`;
  refreshKnowledgeGrid();
}

function refreshKnowledgeGrid() {
  const docs = state.knowledgeData?.docs ?? [];
  const tab = state.filters.knowledgeTab;
  const q = state.filters.knowledgeQ.trim().toLowerCase();
  const filtered = docs.filter((doc) => {
    if (tab === "skill" && doc.kind !== "skill") return false;
    if (tab === "wiki" && doc.kind !== "wiki") return false;
    if (!q) return true;
    const haystack = `${doc.title} ${doc.description} ${(doc.tags ?? []).join(" ")} ${(doc.services ?? []).join(" ")} ${(doc.categories ?? []).join(" ")} ${doc.path}`.toLowerCase();
    return haystack.includes(q);
  });
  $$("[data-knowledge-tab]").forEach((button) => button.classList.toggle("active", button.dataset.knowledgeTab === tab));
  const count = $("#knowledge-count");
  if (count) count.textContent = `${filtered.length} 篇文档`;
  const grid = $("#knowledge-grid");
  if (!grid) return;
  if (!filtered.length) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1"><strong>没有匹配的知识文档</strong>换个关键词或切换分类。</div>`;
    return;
  }
  grid.innerHTML = filtered
    .map(
      (doc) => `<button class="knowledge-card" type="button" data-knowledge-id="${esc(doc.id)}">
        <div class="knowledge-card-top">
          <span class="badge ${doc.kind === "skill" ? "purple" : "blue"}">${doc.kind === "skill" ? "Skill" : "Wiki"}</span>
          ${icon("arrowUpRight", 15)}
        </div>
        <h3>${esc(doc.title)}</h3>
        <p>${esc(plainText(doc.description))}</p>
        <div class="chip-row" style="margin:0 0 12px">${(doc.tags ?? [])
          .slice(0, 4)
          .map((tag) => `<span class="chip">${esc(tag)}</span>`)
          .join("")}</div>
        <div class="knowledge-card-foot"><span class="mono">${esc(doc.path ?? doc.id)}</span><span>${icon("chevronRight", 13)}</span></div>
      </button>`
    )
    .join("");
}

async function openKnowledgeDoc(id) {
  try {
    const { doc } = await api.knowledgeDoc(id);
    openModal(
      `<div class="modal-head">
        <div>
          <div style="display:flex;align-items:center;gap:7px;margin-bottom:8px"><span class="badge ${doc.kind === "skill" ? "purple" : "blue"}">${doc.kind === "skill" ? "Skill" : "Wiki"}</span><span class="badge outline">${esc(doc.id)}</span></div>
          <h2>${esc(doc.title)}</h2>
          <p>${esc((doc.services ?? []).join(" · ") || "通用值班知识")}</p>
        </div>
        <button class="icon-btn" type="button" data-close-modal aria-label="关闭">${icon("x", 18)}</button>
      </div>
      <div class="chip-row" style="margin:0 0 13px">${[...(doc.tags ?? []), ...(doc.categories ?? []).map(categoryLabel)]
        .map((tag) => `<span class="chip">${esc(tag)}</span>`)
        .join("")}</div>
      <pre class="doc-body">${esc(doc.body)}</pre>
      <div class="modal-foot"><span class="modal-foot-note mono">${esc(doc.path)}</span><button class="btn btn-primary btn-sm" type="button" data-close-modal>完成</button></div>`,
      { type: "doc", blocksRefresh: false, size: "wide" }
    );
  } catch (error) {
    toast(error.message, "error");
  }
}

/* -------------------------------------------------------------------------- */
/* Evaluation & dataset                                                       */
/* -------------------------------------------------------------------------- */

function filteredDatasetCases() {
  const cases = state.datasetData?.cases ?? [];
  const tab = state.filters.datasetTab;
  const q = state.filters.datasetQ.trim().toLowerCase();
  return cases.filter((item) => {
    if (tab !== "all" && item.verdict !== tab) return false;
    if (!q) return true;
    const haystack = `${item.incident?.title ?? ""} ${item.incident?.rootCause ?? ""} ${item.actual?.rootCause ?? ""} ${item.expected?.root_cause ?? ""} ${item.notes ?? ""}`.toLowerCase();
    return haystack.includes(q);
  });
}

function datasetVerdictBadge(verdict) {
  if (verdict === "correct") return `<span class="badge green">正确</span>`;
  if (verdict === "incorrect") return `<span class="badge red">有误</span>`;
  if (verdict === "unknown") return `<span class="badge outline">待复核</span>`;
  return `<span class="badge orange">待判定</span>`;
}

function renderDatasetRows() {
  const cases = filteredDatasetCases();
  const tbody = $("#dataset-tbody");
  if (!tbody) return;
  const count = $("#dataset-count");
  if (count) count.textContent = `${cases.length} 条样本`;
  if (!cases.length) {
    tbody.innerHTML = `<tr><td colspan="6"><div class="empty-state compact"><strong>没有匹配的数据样本</strong>事件完成后会自动生成待评测样本。</div></td></tr>`;
    return;
  }
  tbody.innerHTML = cases
    .map((item) => {
      const actual = item.actual?.rootCause ?? item.incident?.rootCause ?? "—";
      const expected = item.expected?.root_cause ?? "—";
      return `<tr>
        <td><a class="cell-title" href="#/incidents/${encodeURIComponent(item.incidentId)}">${esc(item.incident?.title ?? "事件")}</a><div class="cell-sub">${esc(item.incident?.service ?? "")} · ${esc(item.incident?.tier ?? "")} · ${shortId(item.incidentId)}</div></td>
        <td><div class="root-preview" title="${esc(actual)}">${esc(actual)}</div></td>
        <td><div class="root-preview" title="${esc(expected)}">${esc(expected)}</div></td>
        <td><span class="mono">${fmtScore(item.scores?.overall ?? item.incident?.evalScore)}</span></td>
        <td>${datasetVerdictBadge(item.verdict)}<div class="cell-sub">${esc(item.split === "quarantine" ? "隔离集" : "训练集")}</div></td>
        <td><div class="row-actions">
          <button class="mini-action good" type="button" data-dataset-action="accept" data-dataset-id="${esc(item.id)}">接受</button>
          <button class="mini-action bad" type="button" data-dataset-action="reject" data-dataset-id="${esc(item.id)}">拒绝</button>
          <button class="mini-action" type="button" data-dataset-action="pending" data-dataset-id="${esc(item.id)}">待定</button>
        </div></td>
      </tr>`;
    })
    .join("");
}

function renderExperimentsCard() {
  const data = state.experimentsData;
  const latest = data?.latest ?? null;
  const runs = data?.runs ?? [];
  const running = state.experimentsRunning || latest?.status === "running";
  const metrics = latest?.metrics ?? null;
  const cases = latest?.cases ?? [];
  const statusTone = latest?.status === "passed" ? "green" : latest?.status === "failed" ? "red" : "orange";
  const statusText = latest?.status === "passed" ? "通过" : latest?.status === "failed" ? "未通过" : "运行中";
  const historyRuns = runs.filter((run) => run.id !== latest?.id && run.status !== "running");
  return `<article class="card experiment-card">
    <div class="card-head">
      <div><h2>离线回归实验</h2><p>隔离数据库重放 5 类故障，校验根因、处置动作、护栏与计划完成率，形成可对比的 Agent 基线</p></div>
      <div class="experiment-actions">
        ${latest ? `<span class="badge ${statusTone}">${statusText}</span>` : ""}
        <button class="btn btn-primary btn-sm" type="button" data-run-experiment ${running ? "disabled" : ""}>
          ${running ? icon("loader", 14, "spin") : icon("play", 14)}${running ? "正在运行…" : latest ? "重新运行基准" : "运行基准"}
        </button>
      </div>
    </div>
    ${
      latest && latest.status !== "running"
        ? `<div class="experiment-metrics">
            <div><span>通过用例</span><strong>${latest.passedCases}<small> / ${latest.totalCases}</small></strong></div>
            <div><span>平均评测</span><strong>${fmtScore(metrics?.averageEval)}</strong></div>
            <div><span>护栏通过率</span><strong>${Math.round((metrics?.guardrailPassRate ?? 0) * 100)}%</strong></div>
            <div><span>计划完成率</span><strong>${Math.round((metrics?.planCompletionRate ?? 0) * 100)}%</strong></div>
            <div><span>平均工具调用</span><strong>${metrics?.averageToolCalls ?? "—"}</strong></div>
            <div><span>平均耗时</span><strong>${fmtDuration(metrics?.averageDurationMs)}</strong></div>
          </div>
          <div class="experiment-case-list">
            ${cases
              .map(
                (item) => `<div class="experiment-case ${item.passed ? "pass" : "fail"}">
                  <span class="experiment-case-dot"></span>
                  <div class="experiment-case-copy">
                    <strong>${esc(item.name ?? item.id)}</strong>
                    <span>${item.guardrails?.passed ? "护栏通过" : "护栏待复核"}${item.plan?.completed ? " · 计划完成" : ""} · ${item.toolCalls ?? 0} 次工具调用</span>
                  </div>
                  <span class="experiment-case-score">${fmtScore(item.evaluation?.overall)}</span>
                  <span class="experiment-case-time">${fmtDuration(item.durationMs)}</span>
                </div>`
              )
              .join("")}
          </div>
          <div class="experiment-foot">
            <span>基线 ${esc(latest.suite ?? "core-5")} · ${esc(latest.provider ?? "rule")} · ${esc(fmtDateTime(latest.completedAt ?? latest.createdAt))}</span>
            <span>隔离环境运行，不污染当前工作台数据</span>
          </div>
          ${
            historyRuns.length
              ? `<details class="experiment-history"><summary>查看历史实验（${historyRuns.length} 次）</summary>
                  <div class="experiment-history-list">
                    ${historyRuns
                      .map(
                        (run) => `<div class="experiment-history-row">
                          <span>${esc(fmtDateTime(run.completedAt ?? run.createdAt))}</span>
                          <strong>${run.passedCases}/${run.totalCases}</strong>
                          <span>eval ${fmtScore(run.metrics?.averageEval)}</span>
                          <span class="badge ${run.status === "passed" ? "green" : run.status === "failed" ? "red" : "orange"}">${run.status === "passed" ? "通过" : run.status === "failed" ? "失败" : "运行中"}</span>
                        </div>`
                      )
                      .join("")}
                  </div>
                </details>`
              : ""
          }`
        : running
          ? `<div class="experiment-running">${icon("loader", 18)}<div><strong>正在隔离环境重放故障场景</strong><span>依次验证 slow-query、bad-canary、retry-storm、kafka-poison、cache-stampede。</span></div></div>`
          : `<div class="empty-state compact"><strong>还没有实验基线</strong>运行 core-5 套件，生成第一份可对比的 Agent 回归基线。</div>`
    }
  </article>`;
}

function renderEvaluationPage() {
  const evals = state.evalsData;
  const dataset = state.datasetData;
  const summary = evals.summary;
  const tab = state.filters.datasetTab;
  const verdictCounts = dataset.stats?.byVerdict ?? {};
  const total = dataset.stats?.total ?? 0;
  const toolRows = (evals.tools ?? [])
    .map((tool) => {
      const duplicateText = tool.duplicates ? ` · 重复 ${tool.duplicates}` : "";
      const rate = Math.round((tool.usefulRate ?? 0) * 100);
      return `<div class="bar-row">
        <div class="bar-label"><strong>${esc(tool.name.replace("observability.", ""))}</strong><small>${tool.calls} 次 · 平均 ${fmtDuration(tool.avgDurationMs)}${duplicateText}</small></div>
        <div class="bar-track"><i style="width:${rate}%"></i></div>
        <span class="bar-value">${rate}%</span>
      </div>`;
    })
    .join("");
  const categoryRows = (evals.categories ?? [])
    .map((item) => {
      const rate = Math.round((item.overall ?? 0) * 100);
      return `<div class="bar-row">
        <div class="bar-label"><strong>${esc(categoryLabel(item.category))}</strong><small>${item.evaluations} 次评估 · 工具 ${fmtScore(item.toolEfficiency)}</small></div>
        <div class="bar-track"><i style="width:${rate}%"></i></div>
        <span class="bar-value">${fmtScore(item.overall)}</span>
      </div>`;
    })
    .join("");
  const tierCells = ["L1", "L2", "L3"]
    .map((tier) => {
      const item = evals.tiers?.find((entry) => entry.tier === tier);
      return `<div class="tier-cell"><strong>${item ? fmtScore(item.overall) : "—"}</strong><span>${tier} · ${item?.count ?? 0} 次</span></div>`;
    })
    .join("");
  const datasetTabs = [
    ["all", `全部 ${total}`],
    ["pending", `待判定 ${verdictCounts.pending ?? 0}`],
    ["correct", `正确 ${verdictCounts.correct ?? 0}`],
    ["incorrect", `有误 ${verdictCounts.incorrect ?? 0}`]
  ]
    .map(
      ([value, label]) =>
        `<button class="seg-tab ${tab === value ? "active" : ""}" type="button" data-dataset-tab="${value}">${label}</button>`
    )
    .join("");
  $("#view").innerHTML = `
    <section class="page">
      <div class="page-heading">
        <div>
          <p class="eyebrow">Evaluation Loop</p>
          <h1>评测与数据</h1>
          <p class="lede">看每一步是否真正推动了结论，并用人工反馈持续构建可回流的数据集。</p>
        </div>
        <div class="heading-actions">
          <button class="btn btn-secondary" type="button" data-refresh>${icon("refresh", 15)}刷新</button>
          <a class="btn btn-primary" href="/api/dataset/export" download>${icon("download", 15)}导出 JSONL</a>
        </div>
      </div>

      <div class="metric-strip">
        <div class="metric-box"><span>平均评测</span><strong>${fmtScore(summary.overall)}</strong><small>${summary.evaluations} 次评估</small></div>
        <div class="metric-box"><span>证据落地</span><strong>${fmtScore(summary.grounding)}</strong><small>结论与工具证据绑定</small></div>
        <div class="metric-box"><span>工具效率</span><strong>${fmtScore(summary.toolEfficiency)}</strong><small>有效引用 / 工具调用</small></div>
        <div class="metric-box"><span>低效步骤</span><strong>${summary.uselessSteps}</strong><small>共 ${summary.totalSteps} 个轨迹步骤</small></div>
        <div class="metric-box"><span>人工复核</span><strong>${summary.humanReviewed}<small style="display:inline;font-size:15px;color:var(--muted);letter-spacing:0"> / ${summary.evaluations}</small></strong><small>反馈进入训练或隔离集</small></div>
      </div>

      ${renderExperimentsCard()}

      <div class="eval-grid">
        <article class="card">
          <div class="card-head">
            <div><h2>工具表现</h2><p>哪些工具真正被引用，哪些步骤在浪费预算</p></div>
            <span class="badge outline">${(evals.tools ?? []).length} 个工具</span>
          </div>
          ${
            evals.tools?.length
              ? `<div class="bar-table">${toolRows}</div>`
              : `<div class="empty-state compact">完成一次 L3 分析后，这里会出现工具调用质量。</div>`
          }
        </article>
        <article class="card">
          <div class="card-head">
            <div><h2>分类表现</h2><p>按故障类型观察分析质量</p></div>
          </div>
          ${
            evals.categories?.length
              ? `<div class="bar-table">${categoryRows}</div>`
              : `<div class="empty-state compact">暂无分类评测数据。</div>`
          }
          <div class="tier-split">
            ${tierCells}
          </div>
        </article>
      </div>

      <article class="card table-card">
        <div class="card-head">
          <div><h2>数据集</h2><p>事件 → 预期 → 实际 → 评分 → 人工结论，可导出 JSONL 用于训练或回归</p></div>
          <span class="badge outline" id="dataset-count"></span>
        </div>
        <div class="dataset-toolbar">
          <div class="knowledge-tabs" role="tablist">
            ${datasetTabs}
          </div>
          <div class="search-field" style="max-width:280px;margin-left:auto">
            ${icon("search", 15)}
            <input class="input" id="dataset-search" type="search" placeholder="搜索事件或根因…" value="${esc(state.filters.datasetQ)}" autocomplete="off" />
          </div>
          <span class="muted-text" style="font-size:11.5px">人工准确率 ${dataset.stats?.accuracy == null ? "—" : `${Math.round(dataset.stats.accuracy * 100)}%`}</span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>事件</th><th>实际根因</th><th>期望根因</th><th>评测</th><th>判定</th><th>回流</th></tr></thead>
            <tbody id="dataset-tbody"></tbody>
          </table>
        </div>
      </article>
    </section>`;
  renderDatasetRows();
}

async function updateDatasetCase(id, action) {
  const payload =
    action === "accept" ? { accepted: true } : action === "reject" ? { accepted: false } : { verdict: "pending" };
  try {
    await api.datasetUpdate(id, payload);
    toast(action === "accept" ? "样本已接受，进入训练集" : action === "reject" ? "样本已移入隔离集" : "样本已重置为待判定");
    await refreshCurrentRoute({ silent: true });
  } catch (error) {
    toast(error.message, "error");
  }
}

async function runExperiment(button) {
  if (state.experimentsRunning) return;
  state.experimentsRunning = true;
  if (button) {
    button.disabled = true;
    button.innerHTML = `${icon("loader", 14, "spin")}正在运行…`;
  }
  try {
    const result = await api.runExperiment();
    const run = result.run;
    state.experimentsRunning = false;
    if (run?.status === "passed") {
      toast(`回归实验通过 · ${run.passedCases}/${run.totalCases} 用例`, "success");
    } else {
      toast(`回归实验未全部通过 · ${run?.passedCases ?? 0}/${run?.totalCases ?? 5} 用例`, "error");
    }
    await refreshCurrentRoute({ silent: true });
  } catch (error) {
    state.experimentsRunning = false;
    toast(error.message, "error");
    await refreshCurrentRoute({ silent: true });
  }
}

/* -------------------------------------------------------------------------- */
/* Settings                                                                   */
/* -------------------------------------------------------------------------- */

function renderSettingsPage() {
  const data = state.settingsData;
  const settings = data.settings;
  const providers = data.providers;
  const mcp = data.mcp;
  const providerOptions = [
    ["rule", "规则 Agent", "离线、零依赖，按真实工具证据推理"],
    ["openai", "OpenAI-compatible", "OpenAI / vLLM / Ollama / LiteLLM"],
    ["webhook", "外部 / 本地 Agent", "通过轻量 Webhook 协议接入"]
  ];
  const field = (name, label, value, options = {}) => `<div class="form-field ${options.full ? "full" : ""}">
    <label class="form-label" for="set-${name}">${label}</label>
    <input class="input" id="set-${name}" name="${name}" type="${options.type ?? "text"}" value="${esc(value ?? "")}" ${options.min !== undefined ? `min="${options.min}"` : ""} ${options.max !== undefined ? `max="${options.max}"` : ""} ${options.placeholder ? `placeholder="${esc(options.placeholder)}"` : ""} />
    ${options.help ? `<p class="form-help">${esc(options.help)}</p>` : ""}
  </div>`;
  $("#view").innerHTML = `
    <section class="page">
      <div class="page-heading">
        <div>
          <p class="eyebrow">Settings</p>
          <h1>设置</h1>
          <p class="lede">切换 Agent Provider、调整本地降噪与背压边界。密钥仅从环境变量读取。</p>
        </div>
        <div class="heading-actions">
          <button class="btn btn-primary" type="button" data-save-settings>${icon("check", 15)}保存更改</button>
        </div>
      </div>

      <form id="settings-form" class="settings-grid" autocomplete="off">
        <div class="stack">
          <article class="card">
            <div class="card-head">
              <div><h2>Agent Provider</h2><p>本地规则优先；模型或外部 Agent 可作为深度调查推理器</p></div>
              <span class="badge ${providers.fallbackReason ? "orange" : "green"}">${esc(providerLabel(providers.activeProvider))}</span>
            </div>
            <div class="provider-options">
              ${providerOptions
                .map(
                  ([value, label, note]) => `<label class="provider-option">
                    <input type="radio" name="providerMode" value="${value}" ${settings.providerMode === value ? "checked" : ""} />
                    <strong>${label}</strong><span>${note}</span>
                  </label>`
                )
                .join("")}
            </div>
            ${
              providers.fallbackReason
                ? `<div class="notice" style="margin-bottom:13px">${icon("alert", 16)}<div>当前请求的 Provider 未就绪，运行时已回退到规则 Agent：${esc(providers.fallbackReason)}</div></div>`
                : `<div class="notice blue" style="margin-bottom:13px">${icon("info", 16)}<div>当前生效：${esc(providerLabel(providers.activeProvider))} · <span class="mono">${esc(providers.model)}</span></div></div>`
            }
            <div class="provider-fields ${settings.providerMode === "openai" ? "" : "hidden"}" data-provider-fields="openai">
              ${field("openaiBaseUrl", "OpenAI-compatible Base URL", settings.openaiBaseUrl, { full: true, placeholder: "http://127.0.0.1:11434/v1", help: "支持 OpenAI / vLLM / Ollama / LiteLLM 的 /chat/completions 端点。API Key 请通过环境变量 ONCALL_LLM_API_KEY 配置。" })}
              ${field("fastModel", "快速研判模型", settings.fastModel, { placeholder: "例如 qwen2.5:7b-instruct" })}
              ${field("deepModel", "深度调查模型", settings.deepModel, { placeholder: "例如 qwen2.5:32b-instruct" })}
            </div>
            <div class="provider-fields ${settings.providerMode === "webhook" ? "" : "hidden"}" data-provider-fields="webhook">
              ${field("webhookUrl", "Agent Webhook URL", settings.webhookUrl, { full: true, placeholder: "http://127.0.0.1:9000/agent", help: "协议：POST { stage, incident, context, tools, history }，返回 { tool_calls } 或 { final }。Token 通过 ONCALL_AGENT_WEBHOOK_TOKEN 配置。" })}
            </div>
            <div class="kv-list">
              <div class="kv-row"><span>OpenAI API Key</span><span><i class="status-dot ${providers.adapters?.find((item) => item.id === "openai")?.apiKeyConfigured ? "" : "muted"}" style="display:inline-block;margin-right:5px"></i>${providers.adapters?.find((item) => item.id === "openai")?.apiKeyConfigured ? "环境变量已配置" : "未配置（本地模型可留空）"}</span></div>
              <div class="kv-row"><span>Webhook Token</span><span><i class="status-dot ${providers.adapters?.find((item) => item.id === "webhook")?.tokenConfigured ? "" : "muted"}" style="display:inline-block;margin-right:5px"></i>${providers.adapters?.find((item) => item.id === "webhook")?.tokenConfigured ? "环境变量已配置" : "未配置"}</span></div>
            </div>
          </article>

          <article class="card">
            <div class="card-head">
              <div><h2>网关与队列</h2><p>限制新建会话与并发深度分析，保护模型预算</p></div>
            </div>
            <div class="settings-form-grid">
              ${field("dedupeWindowMinutes", "精确去重窗口（分钟）", settings.dedupeWindowMinutes, { type: "number", min: 1, max: 1440, help: "同 fingerprint 仅计数，不重开分析" })}
              ${field("mergeWindowMinutes", "会话合并窗口（分钟）", settings.mergeWindowMinutes, { type: "number", min: 1, max: 1440, help: "同服务 + 分类复用已有会话" })}
              ${field("deepConcurrency", "深度分析并发", settings.deepConcurrency, { type: "number", min: 1, max: 8, help: "同时运行的 L3 会话上限" })}
              ${field("maxDeepQueue", "最大等待队列", settings.maxDeepQueue, { type: "number", min: 0, max: 100, help: "达到上限后自动降级为 L2" })}
            </div>
          </article>
        </div>

        <div class="stack">
          <article class="card">
            <div class="card-head">
              <div><h2>噪声与模板保护</h2><p>每日巡检与直返模板的本地边界</p></div>
            </div>
            <div class="settings-form-grid">
              ${field("noiseMinDays", "最少重复天数", settings.noiseMinDays, { type: "number", min: 1, max: 14 })}
              ${field("noiseMinOccurrences", "最少出现次数", settings.noiseMinOccurrences, { type: "number", min: 1, max: 10000 })}
              ${field("noiseHourTolerance", "同小时容差（± 小时）", settings.noiseHourTolerance, { type: "number", min: 0, max: 3 })}
            </div>
            <div style="margin-top:12px">
              <div class="toggle-row">
                <div><strong>自动抑制噪声</strong><span>低风险重复告警直接模板摘要</span></div>
                <label class="toggle"><input type="checkbox" name="noiseAutoSuppress" ${settings.noiseAutoSuppress ? "checked" : ""} /><span class="toggle-track"></span></label>
              </div>
              <div class="toggle-row">
                <div><strong>critical 绕过模板</strong><span>严重告警必须经过快速研判或深度调查</span></div>
                <label class="toggle"><input type="checkbox" name="templateCriticalBypass" ${settings.templateCriticalBypass ? "checked" : ""} /><span class="toggle-track"></span></label>
              </div>
            </div>
          </article>

          <article class="card">
            <div class="card-head">
              <div><h2>工具与知识</h2><p>MCP 和本地知识库状态</p></div>
              <span class="badge green">运行中</span>
            </div>
            <div class="kv-list">
              <div class="kv-row"><span>MCP 工具</span><span>${mcp.totalTools} 个只读工具 · ${mcp.servers?.map((server) => server.transport).join(" / ")}</span></div>
              <div class="kv-row"><span>知识文档</span><span>${data.knowledge.skills} Skills · ${data.knowledge.wiki} Wiki</span></div>
              <div class="kv-row"><span>当前 Provider</span><span>${esc(providerLabel(providers.activeProvider))}</span></div>
            </div>
            <div style="display:flex;gap:8px;margin-top:13px">
              <button class="btn btn-secondary btn-sm" type="button" data-knowledge-reload>${icon("refresh", 14)}重新加载知识库</button>
              <a class="btn btn-ghost btn-sm" href="#/knowledge">查看工具与知识 ${icon("chevronRight", 13)}</a>
            </div>
            <p class="form-help" style="margin-top:12px">密钥不会写入数据库或返回前端；环境变量：<span class="mono">ONCALL_LLM_API_KEY</span>、<span class="mono">ONCALL_AGENT_WEBHOOK_TOKEN</span>。</p>
          </article>

          <div class="sticky-save">
            <button class="btn btn-primary" style="width:100%" type="button" data-save-settings>${icon("check", 15)}保存更改</button>
          </div>
        </div>
      </form>
    </section>`;
}

function syncProviderFields() {
  const selected = $('input[name="providerMode"]:checked')?.value ?? "rule";
  $$("[data-provider-fields]").forEach((panel) => {
    panel.classList.toggle("hidden", panel.dataset.providerFields !== selected);
  });
}

async function saveSettings() {
  const form = $("#settings-form");
  if (!form) return;
  const data = new FormData(form);
  const payload = {
    providerMode: String(data.get("providerMode") ?? "rule"),
    fastModel: String(data.get("fastModel") ?? ""),
    deepModel: String(data.get("deepModel") ?? ""),
    openaiBaseUrl: String(data.get("openaiBaseUrl") ?? ""),
    webhookUrl: String(data.get("webhookUrl") ?? ""),
    dedupeWindowMinutes: Number(data.get("dedupeWindowMinutes") ?? 10),
    mergeWindowMinutes: Number(data.get("mergeWindowMinutes") ?? 15),
    deepConcurrency: Number(data.get("deepConcurrency") ?? 2),
    maxDeepQueue: Number(data.get("maxDeepQueue") ?? 8),
    noiseMinDays: Number(data.get("noiseMinDays") ?? 3),
    noiseMinOccurrences: Number(data.get("noiseMinOccurrences") ?? 5),
    noiseHourTolerance: Number(data.get("noiseHourTolerance") ?? 1),
    noiseAutoSuppress: data.get("noiseAutoSuppress") === "on",
    templateCriticalBypass: data.get("templateCriticalBypass") === "on"
  };
  const buttons = $$("[data-save-settings]");
  buttons.forEach((button) => (button.disabled = true));
  try {
    const result = await api.settingsUpdate(payload);
    state.settingsData = {
      ...state.settingsData,
      settings: result.settings,
      providers: result.providers
    };
    toast("设置已保存");
    await refreshCurrentRoute({ silent: true });
  } catch (error) {
    toast(error.message, "error");
    buttons.forEach((button) => (button.disabled = false));
  }
}

/* -------------------------------------------------------------------------- */
/* Feedback & actions                                                         */
/* -------------------------------------------------------------------------- */

async function submitFeedback(verdict, button) {
  const incidentId = state.route.id;
  if (!incidentId) return;
  const rootCause = $("#feedback-root-cause")?.value?.trim() ?? "";
  const notes = $("#feedback-notes")?.value?.trim() ?? "";
  $$("[data-feedback]").forEach((item) => (item.disabled = true));
  try {
    await api.feedback(incidentId, {
      verdict,
      expectedRootCause: rootCause || undefined,
      notes: notes || undefined
    });
    toast(
      verdict === "correct"
        ? "已标记为正确，样本进入训练集"
        : verdict === "incorrect"
          ? "已标记为有误，样本进入隔离集"
          : "已标记为待复核",
      "success"
    );
    await refreshCurrentRoute({ silent: true });
  } catch (error) {
    toast(error.message, "error");
    $$("[data-feedback]").forEach((item) => (item.disabled = false));
  }
}

async function toggleTemplate(id, enabled, input) {
  input.disabled = true;
  try {
    await api.templateUpdate(id, { enabled });
    toast(enabled ? "模板已启用" : "模板已停用");
    await refreshCurrentRoute({ silent: true });
  } catch (error) {
    input.checked = !enabled;
    input.disabled = false;
    toast(error.message, "error");
  }
}

async function setNoiseStatus(id, status) {
  try {
    await api.noiseStatus(id, status);
    toast(status === "acknowledged" ? "已确认噪声模式" : "已忽略该噪声发现");
    await refreshCurrentRoute({ silent: true });
  } catch (error) {
    toast(error.message, "error");
  }
}

async function rescanNoise() {
  try {
    const result = await api.noiseScan();
    toast(`噪声扫描完成 · ${result.findings?.length ?? 0} 项发现`);
    await refreshCurrentRoute({ silent: true });
  } catch (error) {
    toast(error.message, "error");
  }
}

async function reloadKnowledge() {
  try {
    const result = await api.knowledgeReload();
    toast(`知识库已重新加载 · ${result.status.skills} Skills / ${result.status.wiki} Wiki`);
    if (state.route.name === "knowledge" || state.route.name === "settings") {
      await refreshCurrentRoute({ silent: true });
    }
  } catch (error) {
    toast(error.message, "error");
  }
}

/* -------------------------------------------------------------------------- */
/* Event wiring                                                               */
/* -------------------------------------------------------------------------- */

document.addEventListener("click", async (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;

  if (target.matches("[data-modal-overlay]")) {
    closeModal();
    return;
  }
  const closeButton = target.closest("[data-close-modal]");
  if (closeButton) {
    closeModal();
    return;
  }
  if (target.closest("[data-toggle-sidebar]")) {
    $("#sidebar")?.classList.toggle("open");
    $(".sidebar-backdrop")?.classList.toggle("visible");
    return;
  }
  if (target.closest("[data-close-sidebar]")) {
    closeSidebar();
    return;
  }
  if (target.closest(".sidebar a")) {
    closeSidebar();
    return;
  }
  if (target.closest("[data-open-demo]")) {
    await openDemoModal();
    return;
  }
  if (target.closest("[data-showcase-toggle]")) {
    toggleShowcase();
    return;
  }
  if (target.closest("[data-showcase-replay]")) {
    replayShowcase();
    return;
  }
  const showcaseNext = target.closest("[data-showcase-next]");
  if (showcaseNext) {
    jumpShowcaseStep(state.showcaseStep + 1);
    $("[data-showcase-next]")?.focus({ preventScroll: true });
    return;
  }
  const showcaseStep = target.closest("[data-showcase-step]");
  if (showcaseStep) {
    const index = Number(showcaseStep.dataset.showcaseStep);
    jumpShowcaseStep(index);
    $(`[data-showcase-step="${state.showcaseStep}"]`)?.focus({ preventScroll: true });
    return;
  }
  const demoButton = target.closest("[data-demo-preset]");
  if (demoButton) {
    await injectDemoPreset(demoButton.dataset.demoPreset, demoButton);
    return;
  }
  if (target.closest("[data-demo-reset]")) {
    try {
      await api.demoReset();
      closeModal();
      toast("已清除当前故障场景");
      if (state.route.name === "overview") await refreshCurrentRoute({ silent: true });
    } catch (error) {
      toast(error.message, "error");
    }
    return;
  }
  if (target.closest("[data-refresh]")) {
    await refreshCurrentRoute({ silent: false });
    return;
  }
  const topologyNode = target.closest(".topology-node[data-service]");
  if (topologyNode) {
    state.filters.incidents = { q: "", tier: "", category: "", service: topologyNode.dataset.service };
    location.hash = "#/incidents";
    return;
  }
  if (target.closest("[data-clear-service]")) {
    state.filters.incidents.service = "";
    location.hash = "#/incidents";
    return;
  }
  const incidentRow = target.closest("[data-incident-link]");
  if (incidentRow && !target.closest("a,button")) {
    location.hash = `#/incidents/${encodeURIComponent(incidentRow.dataset.incidentLink)}`;
    return;
  }
  const feedbackButton = target.closest("[data-feedback]");
  if (feedbackButton) {
    await submitFeedback(feedbackButton.dataset.feedback, feedbackButton);
    return;
  }
  if (target.closest("[data-new-template]")) {
    openTemplateModal();
    return;
  }
  if (target.closest("[data-rescan-noise]")) {
    await rescanNoise();
    return;
  }
  const noiseButton = target.closest("[data-noise-status]");
  if (noiseButton) {
    await setNoiseStatus(noiseButton.dataset.noiseId, noiseButton.dataset.noiseStatus);
    return;
  }
  const knowledgeTab = target.closest("[data-knowledge-tab]");
  if (knowledgeTab) {
    state.filters.knowledgeTab = knowledgeTab.dataset.knowledgeTab;
    refreshKnowledgeGrid();
    return;
  }
  const knowledgeCard = target.closest("[data-knowledge-id]");
  if (knowledgeCard) {
    await openKnowledgeDoc(knowledgeCard.dataset.knowledgeId);
    return;
  }
  if (target.closest("[data-knowledge-reload]")) {
    await reloadKnowledge();
    return;
  }
  const datasetTab = target.closest("[data-dataset-tab]");
  if (datasetTab) {
    state.filters.datasetTab = datasetTab.dataset.datasetTab;
    $$("[data-dataset-tab]").forEach((button) => button.classList.toggle("active", button === datasetTab));
    renderDatasetRows();
    return;
  }
  const datasetButton = target.closest("[data-dataset-action]");
  if (datasetButton) {
    await updateDatasetCase(datasetButton.dataset.datasetId, datasetButton.dataset.datasetAction);
    return;
  }
  const experimentButton = target.closest("[data-run-experiment]");
  if (experimentButton) {
    await runExperiment(experimentButton);
    return;
  }
  if (target.closest("[data-save-settings]")) {
    await saveSettings();
    return;
  }
});

document.addEventListener("input", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  if (target.id === "incident-search") {
    state.filters.incidents.q = target.value;
    renderIncidentsTable();
  } else if (target.id === "knowledge-search") {
    state.filters.knowledgeQ = target.value;
    refreshKnowledgeGrid();
  } else if (target.id === "dataset-search") {
    state.filters.datasetQ = target.value;
    renderDatasetRows();
  }
});

document.addEventListener("change", async (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.id === "incident-tier") {
    state.filters.incidents.tier = target.value;
    renderIncidentsTable();
  } else if (target.id === "incident-category") {
    state.filters.incidents.category = target.value;
    renderIncidentsTable();
  } else if (target.matches('input[name="providerMode"]')) {
    syncProviderFields();
  } else if (target.matches("[data-template-toggle]")) {
    await toggleTemplate(target.dataset.templateToggle, target.checked, target);
  }
});

document.addEventListener("submit", async (event) => {
  if (event.target.id === "template-form") {
    event.preventDefault();
    await createTemplateFromForm();
  } else if (event.target.id === "settings-form") {
    event.preventDefault();
    await saveSettings();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.modal) {
    closeModal();
    return;
  }
  const showcaseStep =
    event.target instanceof Element ? event.target.closest("[data-showcase-step]") : null;
  if (
    showcaseStep &&
    ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "Home", "End"].includes(event.key)
  ) {
    event.preventDefault();
    let next = Number(showcaseStep.dataset.showcaseStep);
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = SHOWCASE_STEPS.length - 1;
    else if (event.key === "ArrowRight" || event.key === "ArrowDown") next += 1;
    else next -= 1;
    jumpShowcaseStep(next);
    $(`[data-showcase-step="${state.showcaseStep}"]`)?.focus({ preventScroll: true });
    return;
  }
  if (event.key === "Enter" && event.target instanceof Element && event.target.matches(".topology-node[data-service]")) {
    event.preventDefault();
    state.filters.incidents = { q: "", tier: "", category: "", service: event.target.dataset.service };
    location.hash = "#/incidents";
  }
});

window.addEventListener("hashchange", () => {
  loadCurrentRoute({ silent: false });
});

async function boot() {
  if (!location.hash) history.replaceState(null, "", "#/overview");
  renderShell();
  connectEvents();
  await loadCurrentRoute({ initial: true });
}

boot();
