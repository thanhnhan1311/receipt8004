// The Node network layer (mcp/net.mjs) with a stand-in for the Nym tunnel: requests take the
// mixnet path, direct fetch() is refused, the socket audit catches a direct connection, and a
// tunnel that cannot connect fails closed. Real mixnet runs are in scripts/nym-report.mjs.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createNet, isNymInfra } from "../mcp/net.mjs";

let server, base;
const hits = [];

before(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ip: req.socket.remoteAddress, path: req.url }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

/** A stand-in tunnel: answers every request itself and records it, never opening a socket. */
function fakeMix({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    load: async () => ({
      setupMixTunnel: async () => {
        if (fail) throw new Error("gateway selection error");
      },
      mixFetch: async (url, init) => {
        calls.push({ url: String(url), method: init?.method ?? "GET" });
        return new Response(JSON.stringify({ ip: "185.0.0.1", via: "mixnet" }), { status: 200, headers: { "content-type": "application/json" } });
      },
    }),
  };
}

describe("node network layer", () => {
  it("knows the Nym API hosts", () => {
    assert.ok(isNymInfra("validator.nymtech.net"));
    assert.ok(isNymInfra("nym-frontdoor.vercel.app"));
    assert.ok(!isNymInfra("bsc-testnet-rpc.publicnode.com"));
    assert.ok(!isNymInfra("evilnymtech.net"));
  });

  it("direct mode uses the real network and learns the destinations' addresses", async () => {
    const net = createNet({ nym: false, destinations: [base] });
    const res = await net.fetch(`${base}/whoami`, {}, "echo");
    assert.equal((await res.json()).ip, "127.0.0.1");
    assert.deepEqual(net.destinationIps(), ["127.0.0.1"]);
    assert.equal(net.flows.get("echo").route, "direct");
    assert.equal(net.leaks.length, 0);
    net.close();
  });

  it("nym mode sends requests through the mixnet and refuses direct fetch()", async () => {
    const mix = fakeMix();
    const before = hits.length;
    const net = createNet({ nym: true, destinations: [base], loadMixFetch: mix.load });
    const res = await net.fetch(`${base}/whoami`, {}, "echo");
    assert.equal((await res.json()).via, "mixnet");
    assert.equal(mix.calls.length, 1);
    assert.equal(hits.length, before, "nothing reached the server directly");
    await assert.rejects(fetch(`${base}/agents`), /leak guard/);
    assert.equal(net.blocked.length, 1);
    assert.equal(hits.length, before);
    net.close();
    // close() gives the real fetch back
    const r = await fetch(`${base}/after`);
    assert.equal(r.status, 200);
  });

  it("the socket audit flags a direct connection to a destination while in nym mode", async () => {
    const net = createNet({ nym: false, destinations: [base], loadMixFetch: fakeMix({ fail: true }).load });
    await (await net.fetch(`${base}/learn`)).json();
    await net.goPrivate().catch(() => {}); // the tunnel fails here, which still arms the audit
    // A careless library that opens its own socket, below fetch():
    await new Promise((resolve, reject) => http.get(`${base}/sneaky`, (res) => (res.resume(), res.on("end", resolve))).on("error", reject));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(net.leaks.length, 1);
    assert.equal(net.leaks[0].ip, "127.0.0.1");
    net.close();
  });

  it("fails closed when the mixnet cannot be reached", async () => {
    const mix = fakeMix({ fail: true });
    const before = hits.length;
    const net = createNet({ nym: true, destinations: [base], loadMixFetch: mix.load });
    await assert.rejects(net.fetch(`${base}/review`, { method: "POST", body: "{}" }, "relayer"), /Could not connect to the Nym mixnet/);
    await assert.rejects(net.fetch(`${base}/agents`, {}, "relayer"), /Could not connect/);
    assert.equal(hits.length, before, "no request fell back to the open internet");
    assert.equal(net.flows.get("relayer").failed, 2);
    net.close();
  });
});
