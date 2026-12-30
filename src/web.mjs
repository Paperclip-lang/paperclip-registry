import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import MarkdownIt from "markdown-it";
import { dataRoot, selectVersion, validName, validVersion } from "./catalog.mjs";
import { dependencyKinds, keywords, withIndex } from "./index.mjs";
import { accountWeb } from "./account-web.mjs";

const css = readFileSync(new URL("./web.css", import.meta.url));
const markdown = new MarkdownIt({ html: false, linkify: true });
const pageSize = 20;
const escape = markdown.utils.escapeHtml;
const string = value => typeof value === "string" ? value : "";

function safeUrl(value) {
  try {
    const url = new URL(string(value).replace(/^git\+/i, ""));
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    // Invalid URLs are omitted.
  }
  return "";
}

function repository(manifest) {
  const value = manifest.repository?.url ?? manifest.repository;
  const shortcut = /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(string(value));
  return shortcut ? safeUrl("https://github.com/" + shortcut[1]) : safeUrl(value);
}

function readmeUrl(value, repo, image) {
  if (!image && value.startsWith("#")) return value;
  const absolute = safeUrl(value);
  if (absolute) return absolute;
  if (!repo || !value || /^[\w+.-]+:|^\/\//.test(value)) return "";
  const url = new URL(repo);
  if (url.hostname !== "github.com" || !/^\/[^/]+\/[^/]+\/?$/.test(url.pathname)) return "";
  const directory = url.origin + url.pathname.replace(/\/$/, "").replace(/\.git$/, "");
  const base = directory + (image ? "/raw/HEAD/" : "/blob/HEAD/");
  const path = value.replace(/^\/+/, "");
  const target = new URL(path, base).href;
  return target.startsWith(base) ? target : "";
}

for (const [rule, attr] of [["link_open", "href"], ["image", "src"]]) {
  const render = markdown.renderer.rules[rule] ??
    ((tokens, i, options, _env, renderer) => renderer.renderToken(tokens, i, options));
  markdown.renderer.rules[rule] = (tokens, i, options, env, renderer) => {
    const token = tokens[i];
    const url = readmeUrl(token.attrGet(attr), env.repository, rule === "image");
    if (url) token.attrSet(attr, url);
    else token.attrs = token.attrs.filter(([name]) => name !== attr);
    return render(tokens, i, options, env, renderer);
  };
}

markdown.renderer.rules.heading_open = (tokens, i, options, env, renderer) => {
  const slug = tokens[i + 1].content.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s+/g, "-");
  if (slug) {
    const count = env.headings.get(slug) ?? 0;
    env.headings.set(slug, count + 1);
    tokens[i].attrSet("id", count ? slug + "-" + count : slug);
  }
  return renderer.renderToken(tokens, i, options);
};

function packageUrl(name, version, tab) {
  const query = new URLSearchParams();
  if (version) query.set("version", version);
  if (tab && tab !== "readme") query.set("tab", tab);
  return "/package/" + encodeURIComponent(name) + (query.size ? "?" + query : "");
}

function searchUrl(params) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);
  return "/search" + (query.size ? "?" + query : "");
}

function searchForm(query = "") {
  return `<form class="search" role="search" action="/search">
    <label class="sr-only" for="package-search">Search packages</label>
    <input id="package-search" name="q" type="search" maxlength="160" placeholder="Search packages" value="${escape(query)}">
    <button type="submit">Search</button>
  </form>`;
}

function layout(title, main, query, accounts) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · Paperclip</title><link rel="stylesheet" href="/catalog.css"></head>
<body><a class="skip" href="#main">Skip to content</a>
<header><div class="frame bar">
  <a class="brand" href="/">Paperclip<span>Registry</span></a>
  ${query === undefined ? "" : searchForm(query)}
  <nav aria-label="Registry"><a href="/search">Packages</a>${accounts ? '<a href="/account">Account</a>' : ""}<a href="https://paperlang.org/">Paper language ↗</a></nav>
</div></header>
<main id="main">${main}</main>
<footer><div class="frame"><a href="/">Paperclip Registry</a><a href="https://github.com/Paperclip-lang/paperclip">Paperclip CLI ↗</a></div></footer>
</body></html>`;
}

function date(timestamp) {
  return `<time datetime="${escape(timestamp)}">${escape(timestamp.slice(0, 10))}</time>`;
}

function licenseLink(license) {
  return license ? `<a href="${escape(searchUrl({ license }))}">${escape(license)}</a>` : "Not specified";
}

function cards(rows) {
  return `<ul class="results">${rows.map(row => {
    const repo = repository(row.manifest);
    const tags = keywords(row.manifest);
    return `<li class="result">
      <div class="result-title"><h2><a href="${packageUrl(row.name)}">${escape(row.name)}</a></h2>
      <code class="version">${escape(row.version)}</code></div>
      ${row.manifest.description ? `<p>${escape(string(row.manifest.description))}</p>` : ""}
      ${tags.length ? `<ul class="tags" aria-label="Keywords">${tags.map(tag =>
        `<li><a href="${escape(searchUrl({ q: tag }))}">${escape(tag)}</a></li>`).join("")}</ul>` : ""}
      <div class="facts">License ${licenseLink(row.license)} <span>Published ${date(row.published_at)}</span>
      ${repo ? `<a href="${escape(repo)}">Repository ↗</a>` : ""}</div>
    </li>`;
  }).join("")}</ul>`;
}

function home(index, accounts) {
  const { rows } = index.search({ query: "", sort: "recent", page: 1, pageSize: 5 });
  return layout("Package registry", `<section class="hero"><div class="frame">
    <h1>Find Paper packages</h1>
    <p>Explore libraries and tools for the Paper programming language.</p>
    ${searchForm()}
  </div></section><section class="frame section">
    <div class="section-title"><h2>Latest packages</h2><a href="/search?sort=recent">Browse all →</a></div>
    ${rows.length ? cards(rows) : '<p class="empty">No packages have been published yet.</p>'}
  </section>`, undefined, accounts);
}

function search(index, url, accounts) {
  const query = (url.searchParams.get("q") ?? "").trim().slice(0, 160);
  const license = (url.searchParams.get("license") ?? "").slice(0, 160);
  const sort = url.searchParams.get("sort") ?? "";
  const number = Number(url.searchParams.get("page") ?? 1);
  const page = Number.isSafeInteger(number) && number > 0 && number <= Math.floor(Number.MAX_SAFE_INTEGER / pageSize) ? number : 1;
  const { rows, total } = index.search({ query, license, sort, page, pageSize });
  const last = Math.max(1, Math.ceil(total / pageSize));
  const pageLink = n => escape(searchUrl({ q: query, license, sort, page: n }));
  const licenses = index.licenses();
  if (license && !licenses.includes(license)) licenses.push(license);
  return layout("Search", `<section class="frame section">
    <h1>${query ? `Results for “${escape(query)}”` : "Browse packages"}</h1>
    <div class="search-tools">
      <p>${total} ${total === 1 ? "package" : "packages"} found</p>
      <form class="filters" action="/search">
        <input type="hidden" name="q" value="${escape(query)}">
        <label>License <select name="license"><option value="">All licenses</option>${licenses.map(value =>
          `<option${license === value ? " selected" : ""}>${escape(value)}</option>`).join("")}</select></label>
        <label>Sort <select name="sort">
          <option value="">Relevance</option>
          <option value="recent"${sort === "recent" ? " selected" : ""}>Recently published</option>
          <option value="name"${sort === "name" ? " selected" : ""}>Name</option>
        </select></label>
        <button type="submit">Apply</button>
      </form>
    </div>
    ${rows.length ? cards(rows) : `<p class="empty">${total ? "There are no results on this page." : "No packages match your search."}</p>`}
    ${last > 1 || page > 1 ? `<nav class="pagination" aria-label="Search pages">
      ${page > 1 ? `<a href="${pageLink(Math.min(last, page - 1))}">← Previous</a>` : ""}
      <span>Page ${page} of ${last}</span>
      ${page < last ? `<a href="${pageLink(page + 1)}">Next →</a>` : ""}
    </nav>` : ""}
  </section>`, query, accounts);
}

function dependencies(manifest, transitive = false) {
  return dependencyKinds.flatMap(([field, label]) => {
    if (transitive && field !== "dependencies" && field !== "optionalDependencies") return [];
    return Object.entries(manifest[field] ?? {}).filter(([name, range]) => validName(name) && typeof range === "string")
      .map(([name, range]) => ({ name, range, label }));
  });
}

function dependencyMap(index, release, direct) {
  if (!direct.length) return '<p class="empty">This version declares no dependencies.</p>';
  const versions = new Map();
  const expanded = new Set();
  let budget = 200;
  function branch(edges, ancestors, depth) {
    const items = [];
    for (const { name, range, label } of edges) {
      if (budget <= 0) {
        items.push("<li>Additional dependencies are hidden.</li>");
        break;
      }
      budget--;
      if (!versions.has(name)) versions.set(name, index.versions(name));
      const available = versions.get(name);
      const version = selectVersion(available, range);
      const id = name + "@" + version;
      const link = available.length ? `<a href="${packageUrl(name, version)}">${escape(name)}</a>` : escape(name);
      const info = version ? `<code>${escape(version)}</code>` : '<span>No matching release</span>';
      const node = `<span>${link} <code>${escape(range)}</code></span><span class="edge-meta">${escape(label)} · ${info}</span>`;
      if (!version) items.push(`<li>${node}</li>`);
      else if (ancestors.has(id)) items.push(`<li>${node} <small>Cycle</small></li>`);
      else if (expanded.has(id)) items.push(`<li>${node} <small>Shown above</small></li>`);
      else {
        const children = dependencies(index.release(name, version).manifest, true);
        if (!children.length) items.push(`<li>${node}</li>`);
        else if (depth >= 8) items.push(`<li>${node} <small>Depth limit reached</small></li>`);
        else {
          expanded.add(id);
          items.push(`<li>${node}${branch(children, new Set([...ancestors, id]), depth + 1)}</li>`);
        }
      }
    }
    return `<ul class="tree">${items.join("")}</ul>`;
  }
  return branch(direct, new Set([release.name + "@" + release.version]), 1);
}

function detail(index, name, url, accounts) {
  const selected = url.searchParams.get("version");
  if (!validName(name) || (selected !== null && !validVersion(selected))) return null;
  const release = index.release(name, selected);
  if (!release) return null;
  const { version, manifest, license, published_at: published } = release;
  const repo = repository(manifest);
  const homepage = safeUrl(manifest.homepage);
  const issues = safeUrl(manifest.bugs?.url ?? manifest.bugs);
  const direct = dependencies(manifest);
  const versions = index.versions(name);
  const dependents = index.dependents(name);
  const tabs = [
    ["readme", "README"], ["dependencies", "Dependencies", direct.length],
    ["dependents", "Dependents", dependents.length], ["versions", "Versions", versions.length],
  ];
  const tab = tabs.find(([key]) => key === url.searchParams.get("tab"))?.[0] ?? "readme";
  let content;
  switch (tab) {
    case "dependencies":
      content = `<h2>Dependency map</h2>${dependencyMap(index, release, direct)}`;
      break;
    case "dependents":
      content = `<h2>Dependents</h2>${dependents.length
        ? `<ul class="release-list">${dependents.map(row =>
          `<li><a href="${packageUrl(row.name)}">${escape(row.name)}</a><code>${escape(row.version)}</code></li>`).join("")}</ul>`
        : '<p class="empty">No packages in the catalog declare this dependency.</p>'}`;
      break;
    case "versions":
      content = `<h2>Published versions</h2><ul class="release-list">${versions.map(value =>
        `<li><a href="${packageUrl(name, value)}"><code>${escape(value)}</code></a>${value === version ? "<span>Selected</span>" : ""}</li>`).join("")}</ul>`;
      break;
    default: {
      const readme = release.readme ?? string(manifest.readme);
      content = readme ? `<article class="markdown" aria-label="README">${markdown.render(readme, { repository: repo, headings: new Map() })}</article>`
        : '<h2>README</h2><p class="empty">This release does not include a README.</p>';
    }
  }

  return layout(name, `<div class="frame section">
    <a class="back" href="/search">← All packages</a>
    <div class="package-heading"><h1>${escape(name)}</h1><code class="version">${escape(version)}</code></div>
    ${manifest.description ? `<p class="description">${escape(string(manifest.description))}</p>` : ""}
    <nav class="tabs" aria-label="Package sections">${tabs.map(([key, label, count]) =>
      `<a href="${packageUrl(name, selected, key)}"${tab === key ? ' aria-current="page"' : ""}>
      ${label}${count === undefined ? "" : ` <span>${count}</span>`}</a>`).join("")}</nav>
    <div class="package-layout"><section class="package-content">${content}</section>
    <aside aria-label="Package details">
      <h2>Install</h2><pre><code>paperclip add ${escape(name)}${selected ? "@" + escape(selected) : ""}</code></pre>
      <dl>
        <div><dt>License</dt><dd>${licenseLink(license)}</dd></div>
        <div><dt>Published</dt><dd>${date(published)}</dd></div>
        ${manifest.engines?.paper && typeof manifest.engines.paper === "string" ? `<div><dt>Paper</dt><dd><code>${escape(manifest.engines.paper)}</code></dd></div>` : ""}
      </dl>
      ${repo || homepage || issues ? `<nav class="package-links" aria-label="Package links">
        ${repo ? `<a href="${escape(repo)}">Repository ↗</a>` : ""}
        ${homepage ? `<a href="${escape(homepage)}">Homepage ↗</a>` : ""}
        ${issues ? `<a href="${escape(issues)}">Issue tracker ↗</a>` : ""}
      </nav>` : ""}
      <section class="collaborators"><h2>Collaborators</h2><ul class="people"></ul></section>
    </aside></div>
  </div>`, "", accounts);
}

function send(response, status, type, body) {
  response.writeHead(status, {
    "Content-Type": type,
    "Content-Security-Policy": "default-src 'none'; style-src 'self'; img-src https:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

export function catalogWeb(root = dataRoot, accounts = null) {
  const account = accounts && accountWeb(root, accounts);
  return createServer(async (request, response) => {
    const html = "text/html; charset=utf-8";
    const errorPage = (status, title) => send(response, status, html, layout(title,
      `<section class="frame section"><h1>${title}</h1><p><a href="/search">Browse packages →</a></p></section>`, "", accounts));
    try {
      const url = new URL(request.url, "http://localhost");
      if (account && (url.pathname.startsWith("/account/") ||
          ["/account", "/account.js", "/account.css", "/passkeys.js"].includes(url.pathname))) {
        return await account(request, response, url.pathname);
      }
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        return errorPage(405, "Method not allowed");
      }
      if (url.pathname === "/catalog.css") return send(response, 200, "text/css; charset=utf-8", css);
      if (url.pathname === "/") return send(response, 200, html, await withIndex(root, index => home(index, accounts)));
      if (url.pathname === "/search") return send(response, 200, html, await withIndex(root, index => search(index, url, accounts)));
      if (url.pathname.startsWith("/package/")) {
        let name;
        try { name = decodeURIComponent(url.pathname.slice("/package/".length)); }
        catch { return errorPage(400, "Invalid package name"); }
        const body = await withIndex(root, index => detail(index, name, url, accounts));
        if (body) return send(response, 200, html, body);
      }
      return errorPage(404, "Page not found");
    } catch (error) {
      console.error(error);
      return errorPage(500, "Catalog unavailable");
    }
  });
}
