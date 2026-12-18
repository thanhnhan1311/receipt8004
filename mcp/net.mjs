// Network layer for the Node tools (the MCP server and the routing report).
//
// With nym on (RECEIPT8004_NYM=1 for the MCP server), every request the tool makes goes through the
// Nym mixnet with @nymproject/mix-fetch, and two guards keep it there:
//   1. globalThis.fetch only reaches the Nym API itself; anything else is refused, so a library
//      that calls fetch() directly cannot go around the mixnet.
//   2. a socket audit hears about every TCP connection the process opens (node:diagnostics_channel)
//      and flags any that goes to one of the tool's real destinations, such as the RPC or relayer.
// There is no fallback: if the mixnet is down, requests fail.
import dc from "node:diagnostics_channel";

/** The Nym client's own infrastructure: the Nym API and its fallbacks. Entry gateways vary. */
export const NYM_INFRA = [
  /(^|\.)nymtech\.net$/,
  /(^|\.)nymtech\.cc$/,
  /(^|\.)nymvpn\.com$/,
  /^nym-frontdoor\.vercel\.app$/,
  /^nym(vpn)?-frontdoor\.global\.ssl\.fastly\.net$/,
  /^cdn1\.media-platform\.net$/,
  /^edge1\.streaming-gateway\.com$/,
];
export const isNymInfra = (host) => NYM_INFRA.some((re) => re.test(String(host).toLowerCase()));

const hostOf = (input) => {
  try {
    return new URL(typeof input === "string" || input instanceof URL ? input : input.url).hostname.toLowerCase();
  } catch {
    return "";
  }
};

/**
 * @param {object} o
 * @param {boolean} o.nym             route through the mixnet
 * @param {string[]} o.destinations   URLs or hosts the tool talks to; a direct socket to one is a leak
 * @param {object} [o.tunnelOpts]     passed to setupMixTunnel
 * @param {Function} [o.loadMixFetch] for tests: returns { setupMixTunnel, mixFetch }
 */
export function createNet({ nym = false, destinations = [], tunnelOpts = {}, loadMixFetch } = {}) {
  const realFetch = globalThis.fetch;
  const forbidden = new Set(destinations.map((d) => (d.includes("://") ? hostOf(d) : d.toLowerCase())).filter(Boolean));
  const forbiddenIps = new Set();
  const net = {
    nym,
    connections: [], // every TCP connection: { at, host, ip, port }
    leaks: [], // connections to a destination while in nym mode
    blocked: [], // direct fetch() calls the guard refused
    flows: new Map(), // flow -> { route, count, failed, ms: [] }
    tunnel: { state: nym ? "off" : "not used", ms: null, error: null },
  };

  // --- socket audit (both modes: in direct mode it learns the destinations' addresses)
  const onSocket = ({ socket }) => {
    socket.once("connect", () => {
      const c = { at: Date.now(), host: String(socket._host ?? "").toLowerCase(), ip: socket.remoteAddress, port: socket.remotePort };
      net.connections.push(c);
      // By name, or by address when the name is not a Nym host (shared CDN addresses are not leaks).
      const isDest = forbidden.has(c.host) || forbidden.has(c.ip) || (forbiddenIps.has(c.ip) && !isNymInfra(c.host));
      if (!net.nym || net.tunnel.state === "off") {
        if (isDest && c.ip) forbiddenIps.add(c.ip);
        return;
      }
      if (isDest) net.leaks.push(c);
    });
  };
  dc.subscribe("net.client.socket", onSocket);

  // --- fetch guard (nym mode only)
  const guardFetch = (input, init) => {
    const host = hostOf(input);
    if (isNymInfra(host)) return realFetch(input, init);
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    net.blocked.push({ at: Date.now(), url: url.slice(0, 160) });
    return Promise.reject(new TypeError(`Blocked by the Receipt8004 leak guard: ${url} would skip the Nym mixnet.`));
  };

  let mixP = null;
  net.start = () => {
    if (!net.nym) return Promise.resolve(null);
    mixP ??= (async () => {
      net.tunnel.state = "connecting";
      const t0 = performance.now();
      globalThis.fetch = guardFetch;
      try {
        const m = loadMixFetch ? await loadMixFetch() : await import("@nymproject/mix-fetch");
        await m.setupMixTunnel({ connectTimeoutMs: 60_000, ...tunnelOpts });
        net.tunnel.state = "ready";
        net.tunnel.ms = Math.round(performance.now() - t0);
        return m.mixFetch;
      } catch (e) {
        net.tunnel.state = "failed";
        net.tunnel.error = e?.message ?? String(e);
        throw new Error(`Could not connect to the Nym mixnet (${net.tunnel.error}). Nothing was sent outside it.`);
      }
    })();
    return mixP;
  };

  /** fetch() for the tool: through the mixnet in nym mode, never around it. */
  net.fetch = async (input, init = {}, flow = "other") => {
    const route = net.nym ? "mixnet" : "direct";
    const t0 = performance.now();
    const f = net.flows.get(flow) ?? { route, count: 0, failed: 0, ms: [] };
    net.flows.set(flow, f);
    f.count += 1;
    try {
      const res = net.nym ? await (await net.start())(input, init) : await realFetch(input, init);
      f.ms.push(Math.round(performance.now() - t0));
      if (!res.ok) f.failed += 1;
      return res;
    } catch (e) {
      f.failed += 1;
      throw e;
    }
  };
  /** For viem: http(url, { fetchFn: net.rpcFetch }). */
  net.rpcFetch = (input, init) => net.fetch(input, init, "rpc");
  /** The real fetch, for the routing report's "without mixnet" column only. */
  net.directFetch = (input, init) => realFetch(input, init);

  /** Switches a direct-mode net to the mixnet (the report measures both in one run). */
  net.goPrivate = () => {
    net.nym = true;
    net.tunnel.state = "off";
    return net.start();
  };

  net.close = () => {
    dc.unsubscribe("net.client.socket", onSocket);
    globalThis.fetch = realFetch;
  };
  net.destinationIps = () => [...forbiddenIps];
  net.addDestinations = (list) => list.forEach((d) => forbidden.add(d.includes("://") ? hostOf(d) : d.toLowerCase()));
  return net;
}

export const median = (xs) => {
  const s = xs.filter((v) => v != null).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};
export const p90 = (xs) => {
  const s = xs.filter((v) => v != null).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)] : null;
};
