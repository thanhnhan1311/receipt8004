// Network layer for the web app. Every request the app makes goes through netFetch(), so one switch
// decides whether it travels over the Nym mixnet or the open internet.
//
// Private mode (Nym): chain reads, relayer calls, agent files and images all leave through the
// mixnet, so the RPC provider and the relayer see a Nym exit address instead of yours. A leak guard
// then blocks any request that tries to go around the mixnet, at two levels:
//   1. a Content-Security-Policy that the browser itself enforces (connect-src and img-src), and
//   2. wrappers on fetch, XMLHttpRequest, WebSocket, EventSource and sendBeacon on the page.
// Both record what they stop, and the Privacy page shows it.
//
// The only requests left on the open internet are the app's own static files (the same bytes for
// everyone, from the host that served the page) and the mixnet client's connection to Nym itself.

const MODE_KEY = "receipt8004.net.v1";
const MEASURE_KEY = "receipt8004.net.measure.v1";

/** Hosts the Nym client itself must reach: the Nym API and its fallbacks. Entry gateways use wss:. */
export const NYM_INFRA = [
  "https://validator.nymtech.net",
  "https://*.nymtech.net",
  "https://*.nymtech.cc",
  "https://nymvpn.com",
  "https://*.nymvpn.com",
  "https://nym-frontdoor.vercel.app",
  "https://nym-frontdoor.global.ssl.fastly.net",
  "https://nymvpn-frontdoor.global.ssl.fastly.net",
  "https://cdn1.media-platform.net",
  "https://edge1.streaming-gateway.com",
];

/** Flows the app knows about, in the order the Privacy page lists them. */
export const FLOWS = {
  static: { label: "App files", what: "HTML, scripts, config.json and the zk circuit files" },
  rpc: { label: "Chain reads", what: "Payer groups, nullifier checks, scores and balances over BSC JSON-RPC" },
  relayer: { label: "Relayer API", what: "Agent list, reviews, ticket watch and claim, and posting your review" },
  metadata: { label: "Agent files", what: "Each agent's ERC-8004 registration file (https or IPFS)" },
  image: { label: "Agent images", what: "Agent avatars from their registration files" },
  echo: { label: "IP echo", what: "Diagnostics: which address a server sees" },
};

// ------------------------------------------------------------------ mode

// Read once per page load. The guard is installed for this mode, so the mode must not change under
// it (for example when another tab flips the setting); switching always reloads.
const MODE = (() => {
  try {
    return localStorage.getItem(MODE_KEY) === "nym" ? "nym" : "direct";
  } catch {
    return "direct";
  }
})();
export const netMode = () => MODE;
export const isPrivate = () => MODE === "nym";

/** Switching modes reloads the page: the browser policy that guards private mode cannot be lifted. */
export function setNetMode(mode) {
  try {
    localStorage.setItem(MODE_KEY, mode === "nym" ? "nym" : "direct");
  } catch {}
  location.reload();
}

// ------------------------------------------------------------------ log

const subs = new Set();
export const onNet = (fn) => (subs.add(fn), () => subs.delete(fn));
const emit = () => subs.forEach((fn) => fn());

/** Live counters per flow: route, requests, failures, last and median latency. */
export const log = new Map();
/** Requests the guard stopped. */
export const blocked = [];

function record(flow, url, route, ms, ok) {
  const key = `${flow}|${route}`;
  const e = log.get(key) ?? { flow, route, hosts: new Set(), count: 0, failed: 0, ms: [] };
  e.hosts.add(url.host || url.protocol);
  e.count += 1;
  if (!ok) e.failed += 1;
  if (ms != null) e.ms.push(ms), e.ms.length > 50 && e.ms.shift();
  log.set(key, e);
  emit();
}

function noteBlocked(via, url, reason) {
  blocked.unshift({ at: Date.now(), via, url: String(url).slice(0, 160), reason });
  blocked.length > 50 && blocked.pop();
  console.warn(`[receipt8004 leak guard] blocked ${via} to ${url}: ${reason}`);
  emit();
}

// ------------------------------------------------------------------ tunnel

export const tunnel = { state: "off", error: null, startedMs: null };
let tunnelP = null;
let directFetch = (...a) => fetch(...a);

/** Starts the mixnet tunnel once; later calls share it. Rejects (fail closed) if it cannot connect. */
export function startTunnel() {
  if (!isPrivate()) return Promise.reject(new Error("Private network mode is off."));
  tunnelP ??= (async () => {
    tunnel.state = "connecting";
    emit();
    const t0 = performance.now();
    try {
      // The mixnet client is about 6 MB compressed, so it only loads in private mode.
      const m = await import("@nymproject/mix-fetch");
      let id = sessionStorage.getItem("receipt8004.nym.client");
      if (!id) sessionStorage.setItem("receipt8004.nym.client", (id = `r8-${crypto.randomUUID()}`));
      // On an https page the browser only allows wss:, so pick a gateway that speaks TLS.
      await m.setupMixTunnel({ clientId: id, connectTimeoutMs: 60_000, forceTls: location.protocol === "https:" });
      tunnel.state = "ready";
      tunnel.startedMs = Math.round(performance.now() - t0);
      emit();
      return m.mixFetch;
    } catch (e) {
      tunnel.state = "failed";
      tunnel.error = e?.message ?? String(e);
      emit();
      throw new Error(`Could not connect to the Nym mixnet (${tunnel.error}). Nothing was sent outside it. Reload the page to try again.`);
    }
  })();
  return tunnelP;
}

// ------------------------------------------------------------------ fetch

const sameOrigin = (u) => u.origin === location.origin;
const isApi = (u) => /\/api(\/|$)/.test(u.pathname);
/** Static app files: same host as the page, never the relayer API. */
export const isStatic = (u) => (sameOrigin(u) && !isApi(u)) || u.protocol === "blob:" || u.protocol === "data:";

/**
 * fetch() for the app. In private mode every non-static request goes through the mixnet or fails;
 * there is no fallback to the open internet.
 */
export async function netFetch(input, init = {}, flow = "other") {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, location.href);
  const t0 = performance.now();
  const viaMixnet = isPrivate() && !isStatic(url);
  const route = viaMixnet ? "mixnet" : "direct";
  try {
    let res;
    if (viaMixnet) {
      const mixFetch = await startTunnel();
      const { signal, ...rest } = init;
      // A request can stall inside the mixnet. Give up on it after a while instead of waiting
      // forever, and try reads once more (a second try usually takes a fresh route).
      const method = String(rest.method ?? "GET").toUpperCase();
      const retryable = method === "GET" || flow === "rpc";
      const attempts = retryable ? 2 : 1;
      const limit = flow === "relayer" && method === "POST" ? 90_000 : 30_000;
      for (let i = 0; i < attempts; i++) {
        try {
          res = await withTimeout(mixFetch(url.href, rest), limit, signal, url);
          break;
        } catch (e) {
          if (i === attempts - 1 || signal?.aborted || e?.name === "AbortError") throw e;
        }
      }
    } else {
      res = await directFetch(url.href, init);
    }
    record(flow, url, route, Math.round(performance.now() - t0), res.ok);
    return res;
  } catch (e) {
    record(flow, url, route, null, false);
    throw e;
  }
}

/** Rejects after `ms` or when `signal` aborts; the mixnet request itself may still finish later. */
function withTimeout(p, ms, signal, url) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`No answer through the mixnet from ${url.host} after ${ms / 1000} s`)), ms);
    const abort = () => {
      clearTimeout(t);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    if (signal) {
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
    }
    p.then(
      (v) => (clearTimeout(t), signal?.removeEventListener("abort", abort), resolve(v)),
      (e) => (clearTimeout(t), signal?.removeEventListener("abort", abort), reject(e)),
    );
  });
}

/** viem's http transport takes this as fetchFn, so every RPC call uses the same route. */
export const rpcFetch = (input, init) => netFetch(input, init, "rpc");
export const rpcTimeout = () => (isPrivate() ? 75_000 : 15_000);

// ------------------------------------------------------------------ guard

/**
 * Installs the leak guard. Call before anything else touches the network. In direct mode it only
 * keeps a handle on the real fetch.
 */
export function installGuard({ csp = true } = {}) {
  const realFetch = window.fetch.bind(window);
  directFetch = realFetch;
  if (!isPrivate()) return;

  if (csp) {
    // The browser enforces this for the page and for the mixnet worker. Remote images are blocked
    // too; agent images are fetched through the mixnet and shown from blob: URLs.
    const meta = document.createElement("meta");
    meta.httpEquiv = "Content-Security-Policy";
    meta.content = [
      `connect-src 'self' blob: data: ${NYM_INFRA.join(" ")} wss:`,
      "img-src 'self' data: blob:",
      "media-src 'none'",
      "frame-src 'none'",
      "object-src 'none'",
    ].join("; ");
    document.head.prepend(meta);
    document.addEventListener("securitypolicyviolation", (e) =>
      noteBlocked(`browser policy (${e.effectiveDirective})`, e.blockedURI, "outside the mixnet"),
    );
  }

  const allowed = (u) => {
    try {
      return isStatic(new URL(u, location.href));
    } catch {
      return false;
    }
  };
  window.fetch = (input, init) => {
    const u = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    if (allowed(u)) return realFetch(input, init);
    noteBlocked("fetch", u, "would skip the mixnet");
    return Promise.reject(new TypeError(`Blocked by the leak guard: ${u} would skip the mixnet.`));
  };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, u, ...rest) {
    if (!allowed(u)) {
      noteBlocked("XMLHttpRequest", u, "would skip the mixnet");
      throw new TypeError(`Blocked by the leak guard: ${u} would skip the mixnet.`);
    }
    return open.call(this, method, u, ...rest);
  };
  // The page itself never needs a WebSocket; the mixnet client opens its own inside its worker.
  window.WebSocket = new Proxy(window.WebSocket, {
    construct(_t, [u]) {
      noteBlocked("WebSocket", u, "would skip the mixnet");
      throw new TypeError(`Blocked by the leak guard: WebSocket to ${u}.`);
    },
  });
  window.EventSource = new Proxy(window.EventSource, {
    construct(_t, [u]) {
      noteBlocked("EventSource", u, "would skip the mixnet");
      throw new TypeError(`Blocked by the leak guard: EventSource to ${u}.`);
    },
  });
  const beacon = navigator.sendBeacon?.bind(navigator);
  if (beacon)
    navigator.sendBeacon = (u, data) => {
      if (allowed(u)) return beacon(u, data);
      noteBlocked("sendBeacon", u, "would skip the mixnet");
      return false;
    };
}

/**
 * Tries to leak on purpose, the way a careless library would, and reports what the guard did.
 * Every attempt must come back blocked.
 */
export async function leakTest(targets) {
  const out = [];
  const attempt = async (name, fn) => {
    try {
      const r = await fn();
      out.push({ name, blocked: r === "blocked", detail: r === "blocked" ? "" : String(r) });
    } catch (e) {
      out.push({ name, blocked: true, detail: e?.message ?? String(e) });
    }
  };
  await attempt(`fetch() to ${targets.rpc}`, async () => {
    await window.fetch(targets.rpc, { method: "POST", body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
    return "LEAKED: the request went out";
  });
  await attempt(`fetch() to the relayer`, async () => {
    await window.fetch(targets.relayer);
    return "LEAKED: the request went out";
  });
  await attempt(`XMLHttpRequest to ${targets.echo}`, async () => {
    const x = new XMLHttpRequest();
    x.open("GET", targets.echo);
    x.send();
    return "LEAKED: the request went out";
  });
  await attempt(`WebSocket to ${targets.ws}`, async () => {
    new WebSocket(targets.ws);
    return "LEAKED: the socket opened";
  });
  await attempt(`<img> from ${targets.image}`, () =>
    new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve("LEAKED: the image loaded");
      img.onerror = () => resolve("blocked");
      img.referrerPolicy = "no-referrer";
      img.src = `${targets.image}?leaktest=${Date.now()}`;
    }),
  );
  return out;
}

// ------------------------------------------------------------------ measurements

/** IP echo and latency results, kept per mode so the Privacy page can compare them. */
export function measurements() {
  try {
    return JSON.parse(localStorage.getItem(MEASURE_KEY) ?? "{}");
  } catch {
    return {};
  }
}
export function saveMeasurement(kind, value) {
  const all = measurements();
  all[netMode()] ??= {};
  all[netMode()][kind] = { ...value, at: Date.now() };
  try {
    localStorage.setItem(MEASURE_KEY, JSON.stringify(all));
  } catch {}
  emit();
}

export const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
export const p90 = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)];
};

/** Shows a remote image without a direct request: through the mixnet into a blob: URL. */
const imgCache = new Map();
export async function imageSrc(url) {
  if (!url) return null;
  if (!isPrivate()) return url;
  if (!imgCache.has(url)) {
    imgCache.set(
      url,
      netFetch(url, {}, "image")
        .then((r) => (r.ok ? r.blob() : null))
        .then((b) => (b && b.type.startsWith("image/") && b.size < 2_000_000 ? URL.createObjectURL(b) : null))
        .catch(() => null),
    );
  }
  return imgCache.get(url);
}
