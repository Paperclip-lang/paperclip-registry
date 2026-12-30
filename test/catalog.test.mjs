import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { publish } from "../src/publish.mjs";
import { catalogWeb } from "../src/web.mjs";

test("backfills and refreshes the SQLite catalog with package search and release details", async t => {
  const temp = await mkdtemp(join(tmpdir(), "paperclip-catalog-"));
  const root = join(temp, "data");
  const source = join(temp, "source");
  const web = catalogWeb(root);
  t.after(async () => {
    web.closeAllConnections();
    if (web.listening) await new Promise(resolve => web.close(resolve));
    await rm(temp, { recursive: true, force: true });
  });
  await mkdir(source);
  await writeFile(join(source, "index.paper"), "export function main(): void {}\n");
  await writeFile(join(source, "README.md"), "# Usage\n\n**Example** [Guide](guide.md)\n\n<script>bad()</script>\n");

  async function add(name, version, fields = {}) {
    await writeFile(join(source, "paperclip.json"), JSON.stringify({
      manifestVersion: 1, name, version, main: "./index.paper", files: ["index.paper", "README.md"], ...fields,
    }));
    return publish(source, root);
  }

  await add("helper", "1.0.0", { license: "Apache-2.0", dependencies: { child: "^2.0.0" } });
  await add("child", "2.0.0", { dependencies: { helper: "^1.0.0" } });
  const name = "@network/fetch";
  const meta = {
    description: "Fetch & stream", license: "MIT", keywords: ["HTTP", "streams"],
    repository: { url: "git+https://github.com/Paperclip-lang/network-fetch.git" },
    dependencies: { helper: "^1.0.0" }, optionalDependencies: { missing: "^1.0.0" },
  };
  await add(name, "1.0.0", meta);
  await add(name, "2.0.0-beta.1", { ...meta, license: "BSD-2-Clause" });
  await add("fetch-extra", "1.0.0", { license: "MIT" });
  web.listen(0, "127.0.0.1");
  await once(web, "listening");
  const base = "http://127.0.0.1:" + web.address().port;
  const get = async path => {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    return response.text();
  };

  const results = await get("/search?q=http+stream&license=MIT");
  assert.match(results, /1 package found/);
  assert.match(results, /@network\/fetch/);
  assert.match(results, /Fetch &amp; stream/);
  assert.doesNotMatch(results, /fetch-extra|2\.0\.0-beta\.1/);
  assert.match(await get("/search?q=%27%25_"), /0 packages found/);

  const uri = "/package/%40network%2Ffetch";
  const page = await get(uri);
  assert.match(page, /<h1 id="usage">Usage<\/h1>/);
  assert.match(page, /<strong>Example<\/strong>/);
  assert.match(page, /network-fetch\/blob\/HEAD\/guide.md/);
  assert.doesNotMatch(page, /<script>/);
  assert.match(page, /paperclip add @network\/fetch/);
  assert.match(page, /Collaborators/);
  assert.match(await get(uri + "?tab=dependencies"), /helper[\s\S]*child[\s\S]*Cycle[\s\S]*missing[\s\S]*No matching release/);
  assert.match(await get("/package/helper?tab=dependents"), /@network\/fetch/);
  assert.match(await get(uri + "?tab=versions"), /2\.0\.0-beta\.1/);
  assert.match(await get(uri + "?version=2.0.0-beta.1"), /paperclip add @network\/fetch@2\.0\.0-beta\.1/);
  assert.equal((await fetch(base + uri + "?version=4.0.0")).status, 404);
  assert.equal((await fetch(base + "/v1/packages")).status, 404);

  await assert.rejects(add(name, "1.1.0", meta), /must be greater than 2\.0\.0-beta\.1/);
  await add(name, "2.0.0", meta);
  await Promise.all([get(uri), get("/search")]);
  assert.match(await get(uri), /<code class="version">2\.0\.0<\/code>/);
  const db = new DatabaseSync(join(root, "catalog.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS total FROM releases").get().total, 6);
    assert.equal(db.prepare("SELECT version FROM releases WHERE name = ? AND latest = 1").get(name).version, "2.0.0");
  } finally {
    db.close();
  }
});
