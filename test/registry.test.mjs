import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { publish } from "../src/publish.mjs";
import { registry } from "../src/server.mjs";

test("publishes immutable scoped packages, resolves ranges, and streams USTAR", async t => {
  const temp = await mkdtemp(join(tmpdir(), "paperclip-registry-"));
  const source = join(temp, "source");
  const data = join(temp, "data");
  const server = registry(data);
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(temp, { recursive: true, force: true });
  });
  await mkdir(join(source, "src"), { recursive: true });
  await writeFile(join(source, "src", "fetch.paper"), "export function fetch(): i32 { return 7; }\n");
  const manifest = {
    manifestVersion: 1, name: "@network/fetch", description: "Fetch API",
    main: "./src/fetch.paper", exports: { ".": "./src/fetch.paper" }, files: ["src"],
    dependencies: { helper: "^1.0.0" },
  };
  for (const version of ["0.2.0", "0.2.5", "1.0.0"]) {
    await writeFile(join(source, "paperclip.json"), JSON.stringify({ ...manifest, version }));
    await publish(source, data);
  }
  await assert.rejects(publish(source, data), /already exists/);
  const link = join(source, "src", "link");
  if (process.platform === "win32") await symlink(source, link, "junction");
  else await symlink(join(source, "paperclip.json"), link);
  await writeFile(join(source, "paperclip.json"), JSON.stringify({ ...manifest, version: "2.0.0" }));
  await assert.rejects(publish(source, data), /symbolic links/);

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const get = (endpoint, query = {}) => fetch(base + endpoint + "?" + new URLSearchParams(query));
  const catalog = await (await get("/v1/packages")).json();
  assert.deepEqual(catalog.packages[0].versions, ["1.0.0", "0.2.5", "0.2.0"]);
  const selected = await (await get("/v1/packages", { name: manifest.name, version: "^0.2.0" })).json();
  assert.equal(selected.version, "0.2.5");
  assert.deepEqual(selected.manifest.dependencies, manifest.dependencies);
  const preferred = await (await get("/v1/packages", {
    name: manifest.name, version: "^0.2.0", preferred: "0.2.0",
  })).json();
  assert.equal(preferred.version, "0.2.0");
  assert.equal((await get("/v1/packages", { name: "../secret" })).status, 400);
  assert.equal((await get("/v1/packages", { name: manifest.name, version: "2.0.0" })).status, 404);
  assert.equal((await get("/v1/download", { name: manifest.name, version: "latest" })).status, 400);
  const response = await get("/v1/download", { name: manifest.name, version: selected.version });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/x-tar");
  const archive = Buffer.from(await response.arrayBuffer());
  assert.equal(archive.length, selected.archiveSize);
  assert.equal(archive.subarray(0, 14).toString(), "paperclip.json");
  assert.equal(archive.subarray(257, 262).toString(), "ustar");
  assert.ok(archive.includes(Buffer.from("src/fetch.paper")));
});
