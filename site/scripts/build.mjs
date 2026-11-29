import { readFile, writeFile, mkdir, rm, cp, readdir } from "node:fs/promises";
import { marked } from "marked";
import { validateCatalog, sourceUrl } from "./catalog.mjs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "..");
const dist = path.join(root, "dist");
const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const origin = new URL(process.env.SITE_ORIGIN || "https://tader.github.io");
if (
  !["https:", "http:"].includes(origin.protocol) ||
  origin.pathname !== "/" ||
  origin.search ||
  origin.hash ||
  origin.username ||
  origin.password
)
  throw Error("SITE_ORIGIN must be an HTTP(S) origin");
const base = process.env.SITE_BASE_PATH || "/switchboard/";
if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base))
  throw Error("SITE_BASE_PATH needs leading and trailing slashes");
const url = (p) => base + p.replace(/^\//, "");
const catalog = JSON.parse(
  await readFile(path.join(root, "data/catalog.json")),
);
const plugins = validateCatalog(catalog).plugins.sort((a, b) =>
  a.name.localeCompare(b.name),
);
if (
  !/^[a-f0-9]{40}$/.test(catalog.revision) ||
  !Number.isFinite(Date.parse(catalog.checkedAt))
)
  throw Error("Registry provenance required");
const nav = [
  ["Getting started", "docs/getting-started/"],
  ["Plugins", "plugins/"],
  ["Docs", "docs/"],
];
const guideNav = [
  ["Overview", "docs/"],
  ["Choose an installation", "docs/getting-started/"],
  ["macOS app", "docs/install/macos/"],
  ["Windows app", "docs/install/windows/"],
  ["Docker Compose", "docs/install/docker-compose/"],
  ["Run from source", "docs/install/source/"],
  ["Connect GitHub", "docs/github/"],
  ["Connect MCP", "docs/mcp/"],
  ["Author a plugin", "docs/authoring/"],
];
const link = (label, p, current) =>
  `<a ${p === current ? 'aria-current="page"' : ""} href="${url(p)}">${label}</a>`;
const header = (current) =>
  `<a class="skip" href="#main">Skip to content</a><header class="header"><a class="brand" href="${url("")}"><span class="mark" aria-hidden="true">s·b</span>Switchboard</a><nav class="desktop-nav" aria-label="Main">${nav.map(([a, b]) => link(a, b, current)).join("")}<a href="https://github.com/tader/switchboard">Source code</a></nav><details class="mobile-nav"><summary>Menu</summary><nav aria-label="Mobile">${nav.map(([a, b]) => link(a, b, current)).join("")}<a href="https://github.com/tader/switchboard">Source code</a></nav></details></header>`;
const footer = `<footer><a class="brand" href="${url("")}">Switchboard</a><p>Self-hosted only. Run it on infrastructure you control.</p><a href="${url("license/")}">MIT license</a><a href="https://github.com/tader/switchboard">View the source</a><a href="https://github.com/tader/switchboard/issues">Report an issue</a></footer>`;
const shell = (title, description, route, body) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Switchboard</title><meta name="description" content="${esc(description)}"><meta property="og:title" content="${esc(title)} · Switchboard"><meta property="og:description" content="${esc(description)}"><meta property="og:type" content="website"><link rel="canonical" href="${origin.origin}${url(route)}"><link rel="icon" href="${url("assets/favicon.svg")}" type="image/svg+xml"><link rel="stylesheet" href="${url("assets/style.css")}"><script src="${url("assets/site.js")}" defer></script></head><body>${header(route)}${body}${footer}</body></html>`;
const figure = (name, alt, caption) =>
  `<figure><a href="${url(`assets/${name}.png`)}" aria-label="Open full-size screenshot: ${esc(alt)}"><picture>${name === "connections" ? `<source media="(max-width: 44rem)" srcset="${url("assets/connections-mobile.png")}" width="390" height="460">` : ""}<img src="${url(`assets/${name}.png`)}" width="${name === "connections" ? 1216 : 895}" height="${name === "connections" ? 400 : 600}" alt="${esc(alt)}" loading="lazy"></picture></a><figcaption>${caption} <a href="${url(`assets/${name}.png`)}">View full size</a></figcaption></figure>`;
const installs = () =>
  `<div class="installs">${[
    [
      "macos",
      "macOS app",
      "macOS 14+ · Apple Silicon & Intel",
      "A menu bar app that installs and manages your local server.",
    ],
    [
      "windows",
      "Windows app",
      "Windows 11 · x64 & ARM64",
      "A native tray app with prepared runtime downloads.",
    ],
    [
      "docker-compose",
      "Docker Compose",
      "Linux server or Docker Desktop",
      "A persistent server with a separately managed updater.",
    ],
    [
      "source",
      "Run from source",
      "Node.js 24 · npm start",
      "Build the web console and run the TypeScript server.",
    ],
  ]
    .map(
      ([id, title, meta, desc]) =>
        `<a href="${url(`docs/install/${id}/`)}"><h3>${title}</h3><p class="meta">${meta}</p><p>${desc}</p><span class="text-link">Installation guide</span></a>`,
    )
    .join("")}</div>`;
const rows = (items) =>
  items
    .map(
      (p) =>
        `<li class="plugin" data-search="${esc(`${p.id} ${p.name} ${p.description}`.toLowerCase())}"><div class="plugin-symbol" aria-hidden="true">${esc(p.name.slice(0, 1))}</div><div><h2>${esc(p.name)}</h2><p>${esc(p.description)}</p><small><code>${esc(p.id)}</code>${p.path ? ` · Folder: <code>${esc(p.path)}</code>` : ""}${p.ref ? ` · Ref: <code>${esc(p.ref)}</code>` : ""}</small></div><a href="${esc(sourceUrl(p))}">View ${esc(p.name)} source</a></li>`,
    )
    .join("");
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await cp(path.join(root, "public"), dist, { recursive: true });
const routes = [];
async function page(route, title, description, body) {
  const file =
    route === "404.html"
      ? path.join(dist, route)
      : path.join(dist, route, "index.html");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, shell(title, description, route, body));
  if (route !== "404.html") routes.push(route);
}
await page(
  "",
  "Connect your services to scripts and agents",
  "Switchboard handles sign-in and token refresh from your own self-hosted instance.",
  `<main id="main"><section class="hero wrap"><div class="hero-copy"><p class="eyebrow">YOUR SERVICES. YOUR INSTANCE.</p><h1>Connect your services to scripts and agents.</h1><p class="lead">Sign in once. Switchboard adds credentials and refreshes tokens, so your scripts and AI tools can get to work.</p><p class="scope">Open source. Self-hosted only.</p><div class="actions"><a class="button primary" href="${url("docs/getting-started/")}">Get started</a><a class="button" href="${url("plugins/")}">Browse plugins</a></div></div><div class="hero-image">${figure("connections", "Connections in a real Switchboard demo instance", "Your connections, ready for scripts and agents. Demo installation.")}</div></section><section class="flow-strip wrap" aria-label="How it works"><p><strong>Scripts & agents</strong><span>One Switchboard token</span></p><span aria-hidden="true">→</span><p><strong>Your Switchboard</strong><span>Sign-in, refresh and access</span></p><span aria-hidden="true">→</span><p><strong>Your services</strong><span>Credentials stay on your instance</span></p></section><section class="wrap console-section"><div><p class="eyebrow">SEE WHAT GETS CALLED</p><h2>Make a call.<br>Keep the context.</h2><p>Build a request in the console before using it in a script. Choose a connection, inspect the response, and find the call again in Activity.</p><a class="text-link" href="${url("docs/github/")}">Connect GitHub and verify a read</a></div>${figure("console", "Switchboard console returning a successful read from a public demo API", "A real console call with synthetic demo data. No private account is shown.")}</section><section class="wrap section"><div class="section-heading"><div><p class="eyebrow">EXTEND YOUR INSTANCE</p><h2>Start with the services you use.</h2></div><a class="text-link" href="${url("plugins/")}">Browse all ${plugins.length} plugins</a></div><p>Install from the official curated registry. Some services need provider configuration or a particular operating system.</p><ul class="plugin-preview">${rows(plugins.filter((p) => ["github", "gmail", "outlook-mail", "home-assistant"].includes(p.id)).slice(0, 4))}</ul></section><section class="wrap section"><p class="eyebrow">RUN IT YOUR WAY</p><h2>Choose where Switchboard lives.</h2><p>On your computer or your server. There is no hosted Switchboard service.</p>${installs()}</section><section class="wrap author-callout"><div><h2>Your API can be a plugin.</h2><p>Define a service, choose an authentication method, and let Switchboard handle the credentials.</p></div><a class="button" href="${url("docs/authoring/")}">Write your first plugin</a></section></main>`,
);
await page(
  "plugins/",
  "Curated plugins",
  "Explore the official Switchboard plugin registry.",
  `<main id="main" class="wrap section"><p class="eyebrow">THE OFFICIAL REGISTRY</p><h1>Connect more of your world.</h1><p class="lead">Services for your scripts and agents, installed on your instance.</p><p>Listings come from the <a href="https://github.com/tader/switchboard-plugins">official curated registry</a>. Review a plugin’s source and setup requirements before installing: plugins execute with the server’s permissions.</p><p><a href="${url("docs/github/")}">How to install a plugin</a> · <a href="${url("docs/authoring/#publish")}">Submit your own</a></p><div class="search-box"><label for="plugin-search">Search plugins</label><input id="plugin-search" type="search" placeholder="Name, service or description" aria-controls="plugin-list"><button id="clear-search" type="button" hidden>Clear search</button><p id="result-count" role="status">${plugins.length} plugins</p><p id="no-results" hidden>No matching plugins. Try another service or clear your search.</p></div><ul id="plugin-list">${rows(plugins)}</ul><p class="freshness">Last successful registry check: <time datetime="${esc(catalog.checkedAt)}">${esc(catalog.checkedAt.slice(0, 10))}</time>. <a href="https://github.com/tader/switchboard-plugins/blob/${catalog.revision}/plugins.json">Revision ${catalog.revision.slice(0, 7)}</a>. A failed refresh keeps the previous validated directory available.</p><p id="stale-catalog" hidden>Registry snapshot is more than two days old. Check the upstream registry for recent changes.</p></main>`,
);
const docsSidebar = (current) =>
  `<aside class="docs-sidebar"><details open><summary>Documentation</summary><nav aria-label="Documentation">${guideNav.map(([a, b]) => link(a, b, current)).join("")}</nav></details></aside>`;
const docsBody = (route, html, toc = "") =>
  `<main id="main" class="wrap docs-layout">${docsSidebar(route)}<div class="doc-reader">${toc}<article><p class="breadcrumb"><a href="${url("docs/")}">Docs</a> / ${route.includes("install/") ? "Installation" : "Guide"}</p>${html}</article></div></main>`;
await page(
  "docs/",
  "Documentation",
  "Install Switchboard, connect services and build plugins.",
  docsBody(
    "docs/",
    `<h1>Build on your own connections.</h1><p class="lead">From your first local server to your first agent call.</p><div class="guide-index">${guideNav
      .slice(1)
      .map(([a, b]) => `<a href="${url(b)}">${a}</a>`)
      .join(
        "",
      )}</div><h2>Where it runs</h2><p>Switchboard is self-hosted only. You manage its instance, data, updates and backups. Credentials are stored encrypted on your instance. Scripts use a Switchboard token limited to the connections you choose.</p><p>For additional clients and advanced behavior, read the <a href="https://github.com/tader/switchboard/tree/main/docs/guides">maintained product guides</a>.</p>`,
  ),
);
await page(
  "docs/getting-started/",
  "Getting started",
  "Choose a self-hosted Switchboard installation.",
  docsBody(
    "docs/getting-started/",
    `<h1>A home for your connections.</h1><p class="lead">Choose an installation, create your administrator account, then connect your first service.</p><h2>Choose an installation</h2>${installs()}<h2 id="next">After installation</h2><ol><li><a href="${url("docs/github/")}">Install GitHub and check access and rate limits.</a></li><li><a href="${url("docs/mcp/")}">Connect an MCP client and verify a read.</a></li><li><a href="${url("docs/authoring/")}">Add your own service with a plugin.</a></li></ol><h2>Your instance URL</h2><p>Examples use <code>http://127.0.0.1:8770</code> for a local instance. For a server, substitute its reachable HTTPS address. This public website is documentation, not a Switchboard instance or an MCP endpoint.</p>`,
  ),
);
for (const filename of (await readdir(path.join(root, "content"))).filter((n) =>
  n.endsWith(".md"),
)) {
  const text = await readFile(path.join(root, "content", filename), "utf8");
  const [, meta, markdown] =
    text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) || [];
  if (!meta) throw Error(filename + " needs metadata");
  const fields = Object.fromEntries(
    meta
      .split("\n")
      .map((l) => [
        l.slice(0, l.indexOf(":")),
        l.slice(l.indexOf(":") + 1).trim(),
      ]),
  );
  const headings = [];
  const renderer = new marked.Renderer();
  renderer.heading = function ({ depth, tokens }) {
    const label = this.parser.parseInline(tokens);
    const id = label
      .replace(/<[^>]*>/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    if (depth === 2) headings.push([id, label]);
    return `<h${depth} id="${id}">${label}</h${depth}>`;
  };
  let html = marked.parse(markdown, { renderer });
  html = html
    .replaceAll('href="/', 'href="' + base)
    .replaceAll('src="/', 'src="' + base)
    .replaceAll('srcset="/', 'srcset="' + base);
  const toc = `<aside class="toc"><details><summary>On this page</summary><nav aria-label="On this page">${headings.map(([id, label]) => `<a href="#${id}">${label}</a>`).join("")}</nav></details></aside>`;
  await page(
    fields.route,
    fields.title,
    fields.description,
    docsBody(fields.route, html, toc),
  );
}
const licenseText = await readFile(path.join(root, "../LICENSE"), "utf8");
await writeFile(path.join(dist, "license.txt"), licenseText);
await page(
  "license/",
  "MIT License",
  "Switchboard is open source under the MIT License.",
  `<main id="main" class="wrap section"><article class="license-article"><h1>MIT License</h1><p>Switchboard is open source and self-hosted only. <a href="${url("license.txt")}">Download the license text</a>.</p>${licenseText
    .trim()
    .split(/\n\n/)
    .slice(1)
    .map((block) => `<p>${esc(block)}</p>`)
    .join(
      "",
    )}<p>Plugins are maintained separately; check each repository’s license and notices.</p></article></main>`,
);
await page(
  "404.html",
  "Page not found",
  "Find Switchboard documentation and plugins.",
  `<main id="main" class="wrap section"><p class="eyebrow">404</p><h1>That page isn’t here.</h1><p>Find an <a href="${url("docs/getting-started/")}">installation guide</a> or browse the <a href="${url("plugins/")}">plugin directory</a>.</p></main>`,
);
await writeFile(
  path.join(dist, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${routes.map((r) => `<url><loc>${esc(origin.origin + url(r))}</loc></url>`).join("")}</urlset>`,
);
await writeFile(
  path.join(dist, "robots.txt"),
  `User-agent: *\nAllow: /\nSitemap: ${origin.origin}${base}sitemap.xml\n`,
);
await writeFile(path.join(dist, ".nojekyll"), "");
await writeFile(
  path.join(dist, "build.json"),
  JSON.stringify(
    {
      origin: origin.origin,
      base,
      routes,
      registryRevision: catalog.revision,
      registryCheckedAt: catalog.checkedAt,
    },
    null,
    2,
  ),
);
console.log(`Built ${routes.length} pages at ${origin.origin}${base}`);
