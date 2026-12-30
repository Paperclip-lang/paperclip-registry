import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { extract } from "tar-stream";
import { AccountError, randomId } from "./accounts.mjs";
import { packageDir, packageNames, releases, validName } from "./catalog.mjs";
import {
  OwnershipConflict, VersionConflict, archiveLimit, pack, packageMutation,
  personalPackageOwner, removedDir, safePath, storePackage,
} from "./publish.mjs";

export const scopeOf = name => validName(name) && name.startsWith("@") ? name.slice(1, name.indexOf("/")) : null;

export function namespaceHasPackages(root, scope, includeRemoved = false) {
  const prefix = encodeURIComponent("@" + scope + "/");
  const contains = path => existsSync(path) && readdirSync(path, { withFileTypes: true })
    .some(entry => entry.isDirectory() && entry.name.startsWith(prefix));
  return contains(root) || (includeRemoved && contains(join(root, ".removed")));
}

export async function uploadPackage(request, root, accounts) {
  const match = /^Bearer (pcl_[A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "");
  const actor = match && accounts.tokenUser(match[1]);
  if (!actor) throw new AccountError(401, "A valid publishing token is required");
  if (request.headers["content-type"] !== "application/x-tar" || request.headers["content-encoding"]) {
    throw new AccountError(415, "Send an uncompressed TAR archive");
  }
  if (request.headers["content-length"] !== undefined) {
    const length = Number(request.headers["content-length"]);
    if (!Number.isInteger(length) || length < 1024) throw new AccountError(400, "Invalid archive length");
    if (length > archiveLimit) throw new AccountError(413, "Package exceeds 64 MiB");
  } else if (request.headers["transfer-encoding"]?.toLowerCase() !== "chunked") {
    throw new AccountError(411, "Content-Length or chunked transfer encoding is required");
  }

  const stage = await mkdtemp(join(root, ".upload-"));
  try {
    let packaged;
    try {
      await unpack(request, stage);
      packaged = await pack(stage);
    } catch (error) {
      if (error instanceof AccountError) throw error;
      throw new AccountError(400, "Invalid package archive or manifest");
    }
    const scope = scopeOf(packaged.name);
    function authorize() {
      if (accounts.tokenUser(match[1]) !== actor) throw new AccountError(401, "Publishing token was revoked");
      if (scope && !accounts.canPublish(scope, actor)) {
        throw new AccountError(403, "Publish to an organization that you own or belong to");
      }
    }
    authorize();
    return await storePackage(packaged, root, authorize, actor);
  } catch (error) {
    if (error instanceof OwnershipConflict) throw new AccountError(403, error.message);
    if (error instanceof VersionConflict) throw new AccountError(409, error.message);
    throw error;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function unpack(request, stage) {
  const parser = extract();
  const names = new Set();
  parser.on("entry", (header, stream, next) => {
    (async () => {
      const folded = header.name.toLowerCase();
      if (header.type !== "file" || !safePath(header.name) || names.has(folded) || names.size >= 4096) {
        throw new AccountError(400, "Archive must contain unique portable regular files");
      }
      names.add(folded);
      const parts = header.name.split("/");
      await mkdir(join(stage, ...parts.slice(0, -1)), { recursive: true });
      const mode = (header.mode & 0o111) ? 0o755 : 0o644;
      await pipeline(stream, createWriteStream(join(stage, ...parts), { flags: "wx", mode }));
    })().then(() => next(), next);
  });

  // Give the parser its own stream so rejecting a malformed upload does not destroy the HTTP socket.
  const source = Readable.from((async function* () {
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > archiveLimit) throw new AccountError(413, "Package exceeds 64 MiB");
      yield chunk;
    }
  })());
  await pipeline(source, parser);
}

export async function publishedPackages(root, accounts, user) {
  const list = [];
  for (const name of await packageNames(root)) {
    const scope = scopeOf(name);
    const owner = scope ? accounts.organization(scope)?.owner === user : personalPackageOwner(root, name) === user;
    if (!scope && !owner) continue;
    const versions = [];
    for (const version of await releases(root, name)) {
      if (owner || await readFile(join(packageDir(root, name, version), ".publisher"), "utf8")
        .then(value => value === user, error => { if (error.code === "ENOENT") return false; throw error; })) {
        versions.push(version);
      }
    }
    if (versions.length) list.push({ name, versions, canDelete: owner });
  }
  return list;
}

export function removePackage(root, accounts, user, name) {
  return packageMutation(root, () => {
    if (!validName(name)) throw new AccountError(400, "Invalid package name");
    const scope = scopeOf(name);
    const owner = scope ? accounts.organization(scope)?.owner : personalPackageOwner(root, name);
    if (owner !== user) {
      throw new AccountError(403, scope ? "Only the organization owner can delete the package" : "Only the package owner can delete the package");
    }
    const source = packageDir(root, name, "");
    if (!existsSync(source)) throw new AccountError(404, "Package not found");
    const directory = removedDir(root, name);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    renameSync(source, join(directory, randomId()));
  });
}
