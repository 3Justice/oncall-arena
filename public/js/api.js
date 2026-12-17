async function request(path, options = {}) {
  const init = {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {})
    }
  };
  let response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new Error("无法连接到 OncallArena 服务");
  }
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (!response.ok) {
    throw new Error(data?.error?.message ?? `请求失败 (${response.status})`);
  }
  return data;
}

export const api = {
  overview: () => request("/api/overview"),
  incidents: (params = {}) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value) search.set(key, value);
    const query = search.toString();
    return request(`/api/incidents${query ? `?${query}` : ""}`);
  },
  incident: (id) => request(`/api/incidents/${encodeURIComponent(id)}`),
  feedback: (id, payload) =>
    request(`/api/incidents/${encodeURIComponent(id)}/feedback`, {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  demoInject: (preset, payload = {}) =>
    request("/api/demo/inject", {
      method: "POST",
      body: JSON.stringify({ preset, ...payload })
    }),
  demoReset: () => request("/api/demo/reset", { method: "POST", body: "{}" }),
  noise: () => request("/api/noise"),
  noiseScan: () => request("/api/noise/scan", { method: "POST", body: "{}" }),
  noiseStatus: (id, status) =>
    request(`/api/noise/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ status })
    }),
  templates: () => request("/api/templates"),
  templateCreate: (payload) =>
    request("/api/templates", { method: "POST", body: JSON.stringify(payload) }),
  templateUpdate: (id, payload) =>
    request(`/api/templates/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    }),
  knowledge: () => request("/api/knowledge"),
  knowledgeDoc: (id) => request(`/api/knowledge/${encodeURIComponent(id)}`),
  knowledgeReload: () => request("/api/knowledge/reload", { method: "POST", body: "{}" }),
  evals: () => request("/api/evals/overview"),
  experiments: () => request("/api/experiments"),
  runExperiment: (payload = {}) =>
    request("/api/experiments/run", {
      method: "POST",
      body: JSON.stringify({ suite: "core-5", providerMode: "rule", ...payload })
    }),
  dataset: () => request("/api/dataset"),
  datasetUpdate: (id, payload) =>
    request(`/api/dataset/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    }),
  systemState: () => request("/api/system/state?limit=24"),
  settings: () => request("/api/settings"),
  settingsUpdate: (settings) =>
    request("/api/settings", { method: "PATCH", body: JSON.stringify({ settings }) })
};
