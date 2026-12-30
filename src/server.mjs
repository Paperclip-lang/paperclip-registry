import { createReadStream, existsSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { dataRoot, metadata, packageDir, releases, selectVersion, validName, validVersion } from "./catalog.mjs";
import { withIndex } from "./index.mjs";
import { catalogWeb } from "./web.mjs";
import { AccountError, Accounts, accountSettings } from "./accounts.mjs";
import { uploadPackage } from "./publications.mjs";

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  response.end(body);
}

export function registry(root = dataRoot, accounts = null) {
  let uploads = 0;
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (accounts && request.method === "POST" && url.pathname === "/v1/publish") {
        response.setHeader("Cache-Control", "no-store");
        if (uploads >= 2) throw new AccountError(429, "Too many uploads in progress");
        uploads++;
        try {
          return json(response, 201, await uploadPackage(request, root, accounts));
        } finally {
          uploads--;
        }
      }
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        return json(response, 405, { error: "method not allowed" });
      }
      const name = url.searchParams.get("name");
      if (url.pathname === "/v1/packages" && name === null) {
        return json(response, 200, { packages: await withIndex(root, index => index.list()) });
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
      const deletable = accounts && (name.startsWith("@") || existsSync(join(packageDir(root, name, version), ".publisher")));
      response.writeHead(200, {
        "Content-Type": "application/x-tar",
        "Content-Length": size,
        "Cache-Control": deletable ? "no-store" : "public, max-age=31536000, immutable",
      });
      await pipeline(createReadStream(file), response);
    } catch (error) {
      if (response.headersSent || response.destroyed) response.destroy();
      else if (error instanceof AccountError) json(response, error.status, { error: error.message });
      else if (error.code === "ENOENT") json(response, 404, { error: "package or version not found" });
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
  const webHost = process.env.PAPERCLIP_WEB_HOST ?? host;
  const webPort = process.env.PAPERCLIP_WEB_PORT;
  if (webPort !== undefined && (!/^\d+$/.test(webPort) || Number(webPort) < 1 || Number(webPort) > 65535)) {
    throw new Error("PAPERCLIP_WEB_PORT must be an integer from 1 to 65535");
  }
  await withIndex(dataRoot, () => undefined);
  const settings = accountSettings();
  if (settings && webPort === undefined) throw new Error("Accounts require PAPERCLIP_WEB_PORT");
  const accounts = settings ? new Accounts(dataRoot, settings) : null;
  const api = registry(dataRoot, accounts);
  if (webPort !== undefined) {
    const web = catalogWeb(dataRoot, accounts);
    web.listen(Number(webPort), webHost, () => console.log("Paperclip catalog listening at " + webHost + ":" + webPort));
  }
  api.listen(port, host, () => console.log("Paperclip registry listening at " + host + ":" + port));
}
