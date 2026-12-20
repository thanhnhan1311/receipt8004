// Privacy page: the network side of anonymity. Shows every outbound flow and its route, what servers
// see with and without the Nym mixnet, the leak guard at work, and the latency cost. It doubles as
// the routing report: "Download report" writes all of it to a Markdown file.
import { html, mount, $, status, errText, download } from "../ui.js";
import { cfg, pub, R, relayer, relayerSees, echoSees, relayerUrl } from "../chain.js";
import {
  FLOWS,
  NYM_INFRA,
  log,
  blocked,
  tunnel,
  onNet,
  netMode,
  isPrivate,
  setNetMode,
  startTunnel,
  leakTest,
  measurements,
  saveMeasurement,
  median,
  p90,
} from "../net.js";

const ROUNDS = 5;
let lastLeak = null;
let unsub = null;

/** Flows that never pass through netFetch, with the reason each stays where it is. */
const EXCEPTIONS = () => [
  {
    label: "Mixnet client",
    to: "Nym API and an entry gateway",
    route: "open internet, by design",
    why: "This is the way into the mixnet. The entry gateway sees your IP address but not where your requests go; the exit sees the destination but not you.",
  },
  {
    label: "Wallet transactions",
    to: "Your wallet's own RPC",
    route: "open internet, outside the page",
    why: "MetaMask and other wallets send payments through their own servers, which the page cannot reroute. A payment is public on chain by design; the review is not linked to it. To pay without connecting a wallet here, use a ticket address from any wallet or exchange.",
  },
  {
    label: "Explorer links",
    to: cfg.explorer ? new URL(cfg.explorer).host : "block explorer",
    route: "open internet, only when you click",
    why: "Opening a transaction on the explorer is a normal visit to that site in a new tab.",
  },
];

export async function privacy(main) {
  unsub?.();
  const priv = isPrivate();
  mount(
    main,
    html`
      <section style="padding-top:40px;max-width:980px" class="privacy">
        <h1 style="font-size:clamp(44px,5.4vw,68px);margin-bottom:18px">Network privacy</h1>
        <p>
          Zero knowledge hides which payer wrote a review. It cannot hide the IP address your browser uses to look up
          your receipt and to post the review. Whoever runs the RPC or the relayer could put the two together.
        </p>
        <p>
          Private mode sends that traffic through the <a href="https://nym.com" target="_blank" rel="noopener">Nym mixnet</a>:
          five hops through nodes that mix and delay packets from many users. The RPC and the relayer see a Nym exit
          address instead of yours.
        </p>

        <div class="sheet net-mode">
          <div>
            <div class="copy-label">Network route</div>
            <div class="net-state" id="net-state"></div>
          </div>
          <button class="btn ${priv ? "btn-ghost" : ""}" type="button" id="toggle">
            ${priv ? "Turn off private mode" : "Turn on private mode (Nym)"}
          </button>
        </div>

        <h2 class="rh">1. Every outbound flow</h2>
        <p>Each request the app makes, where it goes and which route it takes. Counts are for this visit.</p>
        <div class="table-scroll">
          <table class="ledger flows" style="min-width:720px">
            <thead>
              <tr><th>Flow</th><th>Goes to</th><th>Route now</th><th class="num">Requests</th><th class="num">Median</th></tr>
            </thead>
            <tbody id="flow-rows"></tbody>
          </table>
        </div>
        <h3 style="margin-top:26px">Left on the open internet, and why</h3>
        <ul class="plain">
          <li>
            <b>App files</b> (this page's HTML, scripts, config.json and the zk circuit) come from the host that served
            the page. They are the same bytes for everyone and carry nothing about you. The app is static, so you can
            also run it from your own copy.
          </li>
          ${EXCEPTIONS().map((e) => html`<li><b>${e.label}</b> (${e.to}): ${e.why}</li>`)}
        </ul>

        <h2 class="rh">2. What the servers see</h2>
        <p>
          The relayer and an independent echo service each report the address your request came from. Check in both
          modes to fill both columns.
        </p>
        <div class="btn-row"><button class="btn btn-small" type="button" id="echo">Check now</button></div>
        <div class="table-scroll">
          <table class="ledger" style="min-width:600px">
            <thead><tr><th>Who is asked</th><th>Without mixnet</th><th>With mixnet</th></tr></thead>
            <tbody id="echo-rows"></tbody>
          </table>
        </div>

        <h2 class="rh">3. Leak guard</h2>
        <p>
          In private mode the page cannot reach the open internet except for its own files and the way into the
          mixnet. A browser security policy blocks every other connection and remote image, and the page's network
          functions refuse anything that skips the mixnet. Nothing falls back to a direct connection: if the mixnet is
          down, requests fail.
        </p>
        <div class="btn-row">
          <button class="btn btn-small" type="button" id="leak" ${priv ? "" : "disabled"}>Try to leak on purpose</button>
          ${priv ? "" : html`<span class="hint" style="margin:0">Turn on private mode first.</span>`}
        </div>
        <ul class="checks" id="leak-out"></ul>
        <h3 style="margin-top:22px">Blocked this visit</h3>
        <ul class="checks" id="blocked"></ul>

        <h2 class="rh">4. Latency</h2>
        <p>
          The mixnet adds delay on purpose: mixing needs time. This runs ${ROUNDS} rounds of three real requests and
          keeps the result for each mode.
        </p>
        <div class="btn-row"><button class="btn btn-small" type="button" id="bench">Run the benchmark</button></div>
        <div class="table-scroll">
          <table class="ledger" style="min-width:640px">
            <thead><tr><th>Request</th><th class="num">Without mixnet</th><th class="num">With mixnet</th></tr></thead>
            <tbody id="bench-rows"></tbody>
          </table>
        </div>
        <p class="hint" id="tunnel-time"></p>

        <h2 class="rh">Routing report</h2>
        <p>Everything on this page as one Markdown file.</p>
        <div class="btn-row"><button class="btn btn-ghost" type="button" id="report">Download report</button></div>
      </section>
    `,
  );

  $("#toggle").addEventListener("click", () => setNetMode(isPrivate() ? "direct" : "nym"));

  $("#echo").addEventListener("click", async () => {
    const b = $("#echo");
    b.disabled = true;
    b.textContent = "Checking…";
    try {
      const [rel, ext] = await Promise.allSettled([relayerSees(), echoSees()]);
      saveMeasurement("echo", {
        relayer: rel.status === "fulfilled" ? rel.value : `error: ${errText(rel.reason)}`,
        external: ext.status === "fulfilled" ? ext.value : `error: ${errText(ext.reason)}`,
      });
    } finally {
      b.disabled = false;
      b.textContent = "Check now";
    }
  });

  $("#leak").addEventListener("click", async () => {
    lastLeak = await leakTest({
      rpc: cfg.rpcUrls[0],
      relayer: relayerUrl("/whoami"),
      echo: cfg.ipEcho ?? "https://api.ipify.org?format=json",
      ws: cfg.rpcUrls[0].replace(/^https/, "wss"),
      image: "https://ipfs.io/favicon.ico",
    });
    draw();
    status(lastLeak.every((x) => x.blocked) ? "All leak attempts were blocked" : "A request got out", { bad: !lastLeak.every((x) => x.blocked) });
  });

  $("#bench").addEventListener("click", async () => {
    const b = $("#bench");
    b.disabled = true;
    try {
      if (isPrivate()) {
        b.textContent = "Connecting to the mixnet…";
        await startTunnel();
      }
      const agentId = BigInt(cfg.featuredAgents?.[0] ?? 1);
      const tests = {
        "RPC: latest block": () => pub.request({ method: "eth_blockNumber" }),
        "RPC: read a score": () => pub.readContract({ ...R(), functionName: "scoreOf", args: [agentId] }),
        "Relayer: agent list": () => relayer("/agents"),
      };
      const out = {};
      for (let i = 0; i < ROUNDS; i++) {
        for (const [name, fn] of Object.entries(tests)) {
          b.textContent = `Round ${i + 1} of ${ROUNDS}…`;
          const t0 = performance.now();
          try {
            await fn();
            (out[name] ??= []).push(Math.round(performance.now() - t0));
          } catch {
            (out[name] ??= []).push(null);
          }
        }
      }
      saveMeasurement("latency", { results: out, tunnelMs: isPrivate() ? tunnel.startedMs : null });
    } catch (e) {
      status(errText(e), { bad: true });
    } finally {
      b.disabled = false;
      b.textContent = "Run the benchmark";
    }
  });

  $("#report").addEventListener("click", () => download(`receipt8004-routing-report-${new Date().toISOString().slice(0, 10)}.md`, report()));

  unsub = onNet(draw);
  window.addEventListener("hashchange", () => unsub?.(), { once: true });
  draw();
  if (priv) startTunnel().catch(() => {});
}

// ------------------------------------------------------------------ drawing

function routeOf(flowKey) {
  if (flowKey === "static") return "open internet (static files)";
  return isPrivate() ? "Nym mixnet" : "open internet";
}

function hostsFor(flowKey) {
  const hosts = new Set();
  for (const e of log.values()) if (e.flow === flowKey) e.hosts.forEach((h) => hosts.add(h));
  if (!hosts.size) {
    if (flowKey === "rpc") cfg.rpcUrls.forEach((u) => hosts.add(new URL(u).host));
    if (flowKey === "relayer") hosts.add(new URL(relayerUrl("/")).host);
    if (flowKey === "static") hosts.add(location.host);
  }
  return [...hosts];
}

function stats(flowKey) {
  if (flowKey === "static") {
    // Static files load through the browser, not netFetch; the browser's own timing list has them.
    const xs = performance
      .getEntriesByType("resource")
      .filter((e) => {
        const u = new URL(e.name, location.href);
        return u.origin === location.origin && !/\/api(\/|$)/.test(u.pathname);
      })
      .map((e) => Math.round(e.duration));
    return { count: xs.length + 1, failed: 0, med: median(xs) };
  }
  let count = 0;
  let failed = 0;
  const ms = [];
  for (const e of log.values())
    if (e.flow === flowKey) {
      count += e.count;
      failed += e.failed;
      ms.push(...e.ms);
    }
  return { count, failed, med: median(ms) };
}

const fmtMs = (v) => (v == null ? "–" : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${v} ms`);
const ago = (t) => (t ? new Date(t).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" }) : "");

function stateText() {
  if (!isPrivate()) return html`<b>Open internet.</b> Servers see your IP address. Private mode is off.`;
  if (tunnel.state === "ready") return html`<b>Nym mixnet, connected.</b> Joined in ${fmtMs(tunnel.startedMs)}. Requests usually take one to several seconds; a read that stalls is retried after 30 s.`;
  if (tunnel.state === "failed")
    return html`<b>Nym mixnet, not connected.</b> <span class="error">${tunnel.error}</span> Requests fail rather than leave the mixnet.`;
  return html`<b>Nym mixnet, connecting…</b> The first connection usually takes 10 to 60 seconds. Chain and relayer requests wait until it is ready.`;
}

function draw() {
  if (!$("#flow-rows")) return;
  $("#net-state").innerHTML = stateText().s;
  $("#flow-rows").innerHTML = Object.entries(FLOWS)
    .map(([k, f]) => {
      const s = stats(k);
      return html`<tr style="cursor:default">
        <td><b>${f.label}</b><div class="muted">${f.what}</div></td>
        <td class="mono" style="font-size:14px">${hostsFor(k).join(", ") || "–"}</td>
        <td><span class="route ${routeOf(k) === "Nym mixnet" ? "mix" : ""}">${routeOf(k)}</span></td>
        <td class="num">${s.count}${s.failed ? html` <span class="muted">(${s.failed} failed)</span>` : ""}</td>
        <td class="num">${fmtMs(s.med)}</td>
      </tr>`.s;
    })
    .join("");

  const m = measurements();
  const cell = (mode, key) => {
    const e = m[mode]?.echo;
    if (!e) return html`<span class="muted">not checked yet</span>`;
    return html`<span class="mono">${e[key] ?? "–"}</span><div class="muted">${ago(e.at)}</div>`;
  };
  $("#echo-rows").innerHTML = [
    ["The relayer (/api/whoami)", "relayer"],
    [`Echo service (${new URL(cfg.ipEcho ?? "https://api.ipify.org").host})`, "external"],
  ]
    .map(([label, key]) => html`<tr style="cursor:default"><td>${label}</td><td>${cell("direct", key)}</td><td>${cell("nym", key)}</td></tr>`.s)
    .join("");

  $("#leak-out").innerHTML = lastLeak
    ? lastLeak.map((x) => html`<li class="${x.blocked ? "ok" : "bad"}">${x.blocked ? "Blocked" : "Leaked"}: ${x.name}</li>`.s).join("")
    : "";
  $("#blocked").innerHTML = blocked.length
    ? blocked
        .slice(0, 12)
        .map((b) => html`<li class="ok"><span class="mono">${b.url}</span> <span class="muted">by ${b.via}</span></li>`.s)
        .join("")
    : `<li class="muted">${isPrivate() ? "Nothing has tried to leave the mixnet." : "The guard is only active in private mode."}</li>`;

  const lat = (mode) => m[mode]?.latency?.results ?? {};
  const names = [...new Set([...Object.keys(lat("direct")), ...Object.keys(lat("nym"))])];
  const cellLat = (mode, n) => {
    const xs = (lat(mode)[n] ?? []).filter((v) => v != null);
    if (!xs.length) return html`<span class="muted">not run</span>`;
    return html`${fmtMs(median(xs))} <span class="muted">median, p90 ${fmtMs(p90(xs))}</span>`;
  };
  $("#bench-rows").innerHTML = names.length
    ? names.map((n) => html`<tr style="cursor:default"><td>${n}</td><td class="num">${cellLat("direct", n)}</td><td class="num">${cellLat("nym", n)}</td></tr>`.s).join("")
    : `<tr style="cursor:default"><td colspan="3" class="muted">Not run yet.</td></tr>`;
  const tms = m.nym?.latency?.tunnelMs;
  $("#tunnel-time").textContent = tms ? `Joining the mixnet took ${fmtMs(tms)} before the first request.` : "";
}

// ------------------------------------------------------------------ report

function report() {
  const m = measurements();
  const lines = [];
  const now = new Date().toISOString();
  lines.push(`# Receipt8004 routing report`, ``, `Generated ${now} in the browser at ${location.origin}, mode: ${netMode() === "nym" ? "private (Nym mixnet)" : "open internet"}.`, ``);
  lines.push(`## 1. Outbound flows`, ``, `| Flow | Destination | Route in private mode | Requests this visit |`, `|---|---|---|---|`);
  for (const [k, f] of Object.entries(FLOWS)) {
    const s = stats(k);
    lines.push(`| ${f.label}: ${f.what} | ${hostsFor(k).join(", ")} | ${k === "static" ? "open internet (static files, see below)" : "Nym mixnet"} | ${s.count}${s.failed ? ` (${s.failed} failed)` : ""} |`);
  }
  lines.push(``, `Exceptions left on the open internet:`, ``);
  lines.push(`- App files: same bytes for everyone, from the host that served the page.`);
  for (const e of EXCEPTIONS()) lines.push(`- ${e.label} (${e.to}): ${e.why}`);
  lines.push(``, `## 2. Source address seen by echo services`, ``, `| Asked | Without mixnet | With mixnet |`, `|---|---|---|`);
  const ec = (mode, key) => (m[mode]?.echo ? `${m[mode].echo[key]} (${new Date(m[mode].echo.at).toISOString()})` : "not measured");
  lines.push(`| Relayer /whoami | ${ec("direct", "relayer")} | ${ec("nym", "relayer")} |`);
  lines.push(`| ${cfg.ipEcho ?? "https://api.ipify.org"} | ${ec("direct", "external")} | ${ec("nym", "external")} |`);
  lines.push(``, `## 3. Bypass prevention`, ``);
  lines.push(`- Browser Content-Security-Policy in private mode: connect-src 'self' blob: data: ${NYM_INFRA.join(" ")} wss:; img-src 'self' data: blob:.`);
  lines.push(`- Page wrappers on fetch, XMLHttpRequest, WebSocket, EventSource and sendBeacon refuse non-static requests.`);
  lines.push(`- No fallback: if the mixnet tunnel fails, requests fail.`);
  if (lastLeak) {
    lines.push(``, `Leak test run ${now}:`, ``);
    for (const x of lastLeak) lines.push(`- ${x.blocked ? "BLOCKED" : "LEAKED"}: ${x.name}${x.detail ? ` (${x.detail})` : ""}`);
  }
  if (blocked.length) {
    lines.push(``, `Blocked this visit:`, ``);
    for (const b of blocked) lines.push(`- ${new Date(b.at).toISOString()} ${b.via}: ${b.url}`);
  }
  lines.push(``, `## 4. Latency (${ROUNDS} rounds each)`, ``, `| Request | Without mixnet (median / p90) | With mixnet (median / p90) |`, `|---|---|---|`);
  const names = [...new Set([...Object.keys(m.direct?.latency?.results ?? {}), ...Object.keys(m.nym?.latency?.results ?? {})])];
  const lc = (mode, n) => {
    const xs = (m[mode]?.latency?.results?.[n] ?? []).filter((v) => v != null);
    return xs.length ? `${fmtMs(median(xs))} / ${fmtMs(p90(xs))}` : "not measured";
  };
  for (const n of names) lines.push(`| ${n} | ${lc("direct", n)} | ${lc("nym", n)} |`);
  if (m.nym?.latency?.tunnelMs) lines.push(``, `Joining the mixnet took ${fmtMs(m.nym.latency.tunnelMs)}.`);
  return lines.join("\n") + "\n";
}

