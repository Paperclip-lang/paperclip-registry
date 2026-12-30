import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { catalog, dataRoot, metadata, releases, selectVersion, validName, validVersion } from "./catalog.mjs";

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  response.end(body);
}

export function registry(root = dataRoot) {
  return createServer(async (request, response) => {
    try {
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        return json(response, 405, { error: "method not allowed" });
      }
      const url = new URL(request.url, "http://localhost");
      const name = url.searchParams.get("name");
      if (url.pathname === "/v1/packages" && name === null) {
        return json(response, 200, { packages: await catalog(root) });
      }
      if (!["/v1/packages", "/v1/download"].includes(url.pathname)) {
        return json(response, 404, { error: "unknown endpoint" });
      }
      if (!validName(name)) return json(response, 400, { error: "invalid package name" });
      const range = url.searchParams.get("version");
      const preferred = url.searchParams.get("preferred");
      if (preferred !== null && !validVersion(preferred)) return json(response, 400, { error: "invalid preferred version" });
      const versions = await releases(root, name);
      const version = url.pathname === "/v1/download"
        ? (validVersion(range) ? (versions.includes(range) ? range : null) : undefined)
        : selectVersion(versions, range, preferred);
      if (version === undefined) return json(response, 400, { error: "invalid version" });
      if (version === null) return json(response, 404, { error: "package or version not found" });
      const { manifest, file, size } = await metadata(root, name, version);
      if (url.pathname === "/v1/packages") {
        return json(response, 200, { name, version, manifest, archiveSize: size });
      }
      response.writeHead(200, {
        "Content-Type": "application/x-tar",
        "Content-Length": size,
        "Cache-Control": "public, max-age=31536000, immutable",
      });
      await pipeline(createReadStream(file), response);
    } catch (error) {
      if (response.headersSent || response.destroyed) response.destroy();
      else {
        console.error(error);
        json(response, 500, { error: "registry error" });
      }
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST ?? "127.0.0.1";
  const port = Number(process.env.PORT ?? 4873);
  registry().listen(port, host, () => console.log("Paperclip registry listening at " + host + ":" + port));
}
