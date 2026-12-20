// Fonts are bundled with the app, so visitors' browsers never call a font CDN.
import "@fontsource/big-shoulders-display/latin-800";
import "@fontsource/big-shoulders-display/vietnamese-800";
import "@fontsource/atkinson-hyperlegible-next/latin-400";
import "@fontsource/atkinson-hyperlegible-next/latin-ext-400";
import "@fontsource/atkinson-hyperlegible-next/latin-600";
import "@fontsource/atkinson-hyperlegible-next/latin-700";
import "@fontsource/dotgothic16/latin-400";
import "./style.css";
import { installGuard, isPrivate, startTunnel, onNet, tunnel } from "./net.js";
import { init, cfg, connect, onAccount, hasWallet, explorerAddr } from "./chain.js";
import { $, $$, short, status, errText, html, mount } from "./ui.js";
import { home } from "./views/home.js";
import { agent } from "./views/agent.js";
import { pay } from "./views/pay.js";
import { review } from "./views/review.js";
import { receipts } from "./views/receipts.js";
import { developers } from "./views/developers.js";
import { privacy } from "./views/privacy.js";
import { TEAM, teamLinks } from "./team.js";

// The leak guard goes up before anything touches the network. Setting receipt8004.net.csp to "off"
// in localStorage drops the browser policy layer (the page wrappers stay) if a Nym change ever
// needs a host the policy does not list yet.
installGuard({ csp: localStorage.getItem("receipt8004.net.csp") !== "off" });

const main = $("#main");

let visit = 0;

async function route() {
  const h = location.hash || "#/";
  if (!h.startsWith("#/")) {
    // in-page anchor such as #agents
    document.getElementById(h.slice(1))?.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  const [path, query = ""] = h.slice(1).split("?");
  const params = new URLSearchParams(query);
  const parts = path.split("/").filter(Boolean);
  $$(".topnav a").forEach((a) => a.removeAttribute("aria-current"));
  const nav = (href) => $(`.topnav a[href="${href}"]`)?.setAttribute("aria-current", "page");
  window.scrollTo(0, 0);
  // Each visit draws into its own element. A page left while it is still loading keeps writing to
  // its detached element, so it cannot overwrite the page now on screen.
  const id = ++visit;
  const view = document.createElement("div");
  main.replaceChildren(view);
  try {
    if (parts[0] === "agent" && /^[0-9]+$/.test(parts[1] ?? "")) await agent(view, parts[1]);
    else if (parts[0] === "pay" && /^[0-9]+$/.test(parts[1] ?? "")) await pay(view, parts[1]);
    else if (parts[0] === "review") await review(view, params);
    else if (parts[0] === "receipts") (nav("#/receipts"), await receipts(view));
    else if (parts[0] === "developers") (nav("#/developers"), developers(view));
    else if (parts[0] === "privacy") (nav("#/privacy"), await privacy(view));
    else (nav("#/"), await home(view));
  } catch (e) {
    if (id !== visit) return;
    mount(view, html`<section style="padding-top:48px"><h1>Something went wrong</h1><p class="error">${errText(e)}</p></section>`);
  }
  if (id === visit) main.focus({ preventScroll: true });
}

function drawNet() {
  const el = $("#netpill");
  const priv = isPrivate();
  const state = !priv ? "off" : tunnel.state === "ready" ? "on" : tunnel.state === "failed" ? "down" : "connecting";
  el.dataset.state = state;
  el.textContent = { off: "Nym off", on: "Nym on", down: "Nym down", connecting: "Nym…" }[state];
  el.title = {
    off: "Private network is off: servers see your IP address. Click to change.",
    on: "Requests travel through the Nym mixnet.",
    down: "Could not reach the Nym mixnet. Nothing is sent outside it.",
    connecting: "Connecting to the Nym mixnet…",
  }[state];
}

function drawWallet(account) {
  const btn = $("#connect");
  btn.textContent = account ? short(account, 4) : hasWallet() ? "Connect wallet" : "No wallet found";
  btn.disabled = !hasWallet();
}

async function start() {
  try {
    await init();
  } catch (e) {
    mount(main, html`<section style="padding-top:48px"><h1>Configuration missing</h1><p class="error">config.json could not be loaded.</p></section>`);
    return;
  }
  $("#net").textContent = cfg.network;
  $("#foot").innerHTML = html`
    <span>Receipt8004 on ${cfg.network}: <a href="${explorerAddr(cfg.contract)}" target="_blank" rel="noopener">${short(cfg.contract)}</a></span>
    <span>Reviews land in the <a href="${explorerAddr(cfg.reputationRegistry)}" target="_blank" rel="noopener">ERC-8004 Reputation Registry</a></span>
    ${cfg.repo ? html`<span><a href="${cfg.repo}" target="_blank" rel="noopener">Source code</a></span>` : ""}
    <span>Built for the BNB Chain Privacy Hackathon${TEAM.name ? html` by <strong>${TEAM.name}</strong>` : ""}</span>
    <span class="social">${teamLinks().map(([label, url, text]) =>
      url
        ? html`<a href="${url}" target="_blank" rel="noopener me" title="${label} ${text}">${label}</a>`
        : html`<span title="${label} username">${label}: <strong>${text}</strong></span>`,
    )}</span>
  `.s;
  drawWallet(null);
  drawNet();
  onNet(drawNet);
  // Warm up the mixnet early, so it is ready by the time the first read needs it.
  if (isPrivate()) startTunnel().catch(() => {});
  onAccount(drawWallet);
  $("#connect").addEventListener("click", async () => {
    try {
      await connect();
    } catch (e) {
      status(errText(e), { bad: true });
    }
  });
  window.addEventListener("hashchange", route);
  route();
}

start();
