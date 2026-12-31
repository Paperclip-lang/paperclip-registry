import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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

test("publishes bin-only packages and gives declared commands executable TAR modes", async t => {
  const temp = await mkdtemp(join(tmpdir(), "paperclip-bin-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const source = join(temp, "package");
  const data = join(temp, "data");
  await mkdir(join(source, "bin"), { recursive: true });
  await writeFile(join(source, "bin", "tool"), "abc");
  await writeFile(join(source, "bin", "tool.exe"), "def");
  const manifest = { manifestVersion: 1, name: "@example/tool", version: "1.0.0", files: ["bin"] };
  const publishBin = async bin => {
    await writeFile(join(source, "paperclip.json"), JSON.stringify({ ...manifest, bin }));
    return publish(source, data);
  };
  await assert.rejects(publishBin({ "../tool": "./bin/tool" }), /invalid bin command/);
  await assert.rejects(publishBin({ tool: { freebsd: "./bin/tool" } }), /unsupported bin platform/);
  await assert.rejects(publishBin({ tool: { win32: "./bin/tool" } }), /Windows bin entry point/);
  await assert.rejects(publishBin({ tool: "./bin/../tool" }), /invalid bin entry point/);
  await assert.rejects(publishBin("./bin/missing"), /bin entry point absent/);
  await publishBin({ tool: { linux: "./bin/tool", win32: "./bin/tool.exe", darwin: "./bin/tool" } });
  const archive = await readFile(join(data, encodeURIComponent(manifest.name), manifest.version, "package.tar"));
  for (const [offset, name] of [[1024, "bin/tool"], [2048, "bin/tool.exe"]]) {
    assert.equal(archive.toString("ascii", offset, offset + name.length + 1), name + "\0");
    assert.equal(parseInt(archive.toString("ascii", offset + 100, offset + 107), 8), 0o755);
  }
  manifest.version = "1.0.1";
  await publishBin("./bin/tool");
});
