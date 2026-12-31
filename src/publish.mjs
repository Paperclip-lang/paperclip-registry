import { mkdirSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import semver from "semver";
import { dataRoot, packageDir, validName, validVersion } from "./catalog.mjs";

const block = 512;
export const archiveLimit = 64 * 1024 * 1024;
const portableSegment = segment =>
  /^[a-zA-Z0-9_.-]+$/.test(segment) && !segment.endsWith(".") &&
  !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment);
export const safePath = path => path.length <= 100 && path.split("/").every(portableSegment);

function octal(header, offset, width, value) {
  const digits = value.toString(8).padStart(width - 1, "0");
  if (digits.length >= width) throw new Error("file exceeds TAR numeric field");
  header.write(digits, offset, width - 1, "ascii");
}

const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

function binTargets(bin, name) {
  const targets = new Set();
  if (bin === undefined) return targets;
  const commands = typeof bin === "string" ? { [name.split("/").at(-1)]: bin } : bin;
  if (!record(commands) || Object.keys(commands).length === 0) throw new Error("bin must be a path or a non-empty command map");
  function add(entry, platform) {
    if (typeof entry !== "string" || !entry.startsWith("./") ||
        !safePath(entry.slice(2)) || entry === "./paperclip.json") {
      throw new Error("invalid bin entry point: " + entry);
    }
    if (platform === "win32" && !/\.(?:exe|cmd|bat)$/.test(entry)) {
      throw new Error("Windows bin entry point must end in .exe, .cmd or .bat: " + entry);
    }
    targets.add(entry.slice(2));
  }
  for (const [command, entry] of Object.entries(commands)) {
    if (command.length > 120 || !/^[a-z0-9][a-z0-9_-]*$/.test(command) || !portableSegment(command)) {
      throw new Error("invalid bin command: " + command);
    }
    if (typeof entry === "string") add(entry);
    else {
      if (!record(entry) || Object.keys(entry).length === 0) throw new Error("invalid bin targets for " + command);
      for (const [platform, target] of Object.entries(entry)) {
        if (platform !== "linux" && platform !== "win32" && platform !== "darwin") {
          throw new Error("unsupported bin platform: " + platform);
        }
        add(target, platform);
      }
    }
  }
  return targets;
}

function header(name, size, executable) {
  const bytes = Buffer.alloc(block);
  bytes.write(name, 0, 100, "ascii");
  octal(bytes, 100, 8, executable ? 0o755 : 0o644);
  octal(bytes, 108, 8, 0);
  octal(bytes, 116, 8, 0);
  octal(bytes, 124, 12, size);
  octal(bytes, 136, 12, 0);
  bytes.fill(32, 148, 156);
  bytes[156] = 48;
  bytes.write("ustar\0", 257, 6, "ascii");
  bytes.write("00", 263, 2, "ascii");
  octal(bytes, 148, 7, bytes.reduce((sum, byte) => sum + byte, 0));
  return bytes;
}

async function makeArchive(source, entries, manifestData, targets) {
  const chunks = [];
  const paths = new Map();
  let length = 2 * block;
  function add(name, data, executable = false) {
    const folded = name.toLowerCase();
    if (paths.has(folded)) {
      if (paths.get(folded) !== name) throw new Error("case-insensitive path collision: " + name);
      return;
    }
    if (paths.size >= 4096) throw new Error("package contains more than 4096 files");
    const padding = (block - data.length % block) % block;
    length += block + data.length + padding;
    if (length > archiveLimit) throw new Error("package is larger than 64 MiB");
    paths.set(folded, name);
    chunks.push(header(name, data.length, executable), data, Buffer.alloc(padding));
  }
  async function visit(name) {
    if (!safePath(name)) throw new Error("invalid portable package path: " + name);
    // Inspect parents too, even when a manifest explicitly names a nested file.
    let current = source;
    const components = name.split("/");
    for (const [index, component] of components.entries()) {
      current = join(current, component);
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error("symbolic links are unsupported: " + name);
      if (index + 1 !== components.length && !info.isDirectory()) throw new Error("invalid parent: " + name);
      if (index + 1 !== components.length) continue;
      if (info.isDirectory()) {
        for (const child of (await readdir(current)).sort()) await visit(name + "/" + child);
      } else if (info.isFile() && info.size <= archiveLimit) {
        add(name, await readFile(current), targets.has(name) || (info.mode & 0o111) !== 0);
      }
      else throw new Error("unsupported package file: " + name);
    }
  }
  add("paperclip.json", manifestData);
  for (const entry of entries) await visit(entry);
  chunks.push(Buffer.alloc(2 * block));
  return { data: Buffer.concat(chunks, length), paths };
}

export async function pack(source) {
  const data = await readFile(join(source, "paperclip.json"));
  const manifest = JSON.parse(data);
  const { name, version, files, main, exports: exported = {}, bin } = manifest;
  if (manifest.manifestVersion !== 1 || !validName(name) || !validVersion(version)) throw new Error("invalid package identity");
  if (!Array.isArray(files) || files.some(entry => typeof entry !== "string")) {
    throw new Error("paperclip.json must contain a files allowlist");
  }
  if (!record(exported)) throw new Error("exports must be an object");
  const targets = binTargets(bin, name);
  const normalized = Buffer.from(JSON.stringify(manifest));
  const archive = await makeArchive(source, files, normalized, targets);
  const modules = main === undefined && targets.size > 0 ? Object.values(exported) : [main, ...Object.values(exported)];
  for (const entry of modules) {
    if (typeof entry !== "string" || !entry.startsWith("./") ||
        archive.paths.get(entry.slice(2).toLowerCase()) !== entry.slice(2) || !entry.endsWith(".paper")) {
      throw new Error("entry point absent from package: " + entry);
    }
  }
  for (const entry of targets) {
    if (archive.paths.get(entry.toLowerCase()) !== entry) throw new Error("bin entry point absent from package: " + entry);
  }

  return { name, version, manifest: normalized, archive: archive.data };
}

export const removedDir = (root, name) => join(root, ".removed", encodeURIComponent(name));

export class VersionConflict extends Error {}
export class OwnershipConflict extends Error {}

export function packageMutation(root, action) {
  const filename = join(root, ".package-writes.sqlite");
  // Serialize the version check and rename across HTTP requests and operator processes.
  const db = new DatabaseSync(filename);
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    try {
      return action();
    } finally {
      db.exec("ROLLBACK");
    }
  } finally {
    db.close();
  }
}

function subdirectories(path) {
  try {
    return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function publicationHistory(root, name) {
  const live = packageDir(root, name, "");
  const removed = removedDir(root, name);
  return {
    live,
    current: subdirectories(live).filter(validVersion).map(version => ({ version, directory: join(live, version) })),
    archived: subdirectories(removed).flatMap(entry => {
      const directory = join(removed, entry);
      return subdirectories(directory).filter(validVersion).map(version => ({ version, directory: join(directory, version) }));
    }),
  };
}

function firstOwner({ current, archived }) {
  // The first release records its publisher in the same atomic rename as its archive.
  // A legacy operator release has no publisher marker.
  const history = [...current, ...archived];
  if (!history.length) return undefined;
  const first = history.reduce((earliest, entry) =>
    semver.lt(entry.version, earliest.version) ? entry : earliest);
  try {
    const publisher = readFileSync(join(first.directory, ".publisher"), "utf8");
    // Account IDs are random and never reused, including when a username is registered again.
    return /^[A-Za-z0-9_-]{43}$/.test(publisher) ? publisher : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function personalPackageOwner(root, name) {
  return firstOwner(publicationHistory(root, name));
}

function requireVersionIncrease(history, name, version) {
  const current = history.current.map(entry => entry.version);
  if (current.includes(version)) throw new VersionConflict(name + "@" + version + " already exists");
  const archived = history.archived.map(entry => entry.version);
  if (archived.includes(version)) throw new VersionConflict(name + "@" + version + " was previously published");
  const highest = [...current, ...archived].sort(semver.rcompare)[0];
  if (highest && !semver.gt(version, highest)) {
    throw new VersionConflict(name + "@" + version + " must be greater than " + highest);
  }
}

export async function storePackage({ name, version, manifest, archive }, root, authorize, publisher) {
  const staging = await mkdtemp(join(root, ".publish-"));
  try {
    await writeFile(join(staging, "paperclip.json"), manifest);
    await writeFile(join(staging, "package.tar"), archive);
    if (publisher) await writeFile(join(staging, ".publisher"), publisher);
    const destination = packageDir(root, name, version);
    try {
      packageMutation(root, () => {
        authorize?.();
        const history = publicationHistory(root, name);
        if (!name.startsWith("@")) {
          const owner = firstOwner(history);
          if (owner === null && publisher) throw new OwnershipConflict("This package is managed by the registry operator");
          if (owner && owner !== publisher) throw new OwnershipConflict("Only the package owner can publish updates");
        }
        requireVersionIncrease(history, name, version);
        mkdirSync(history.live, { recursive: true });
        renameSync(staging, destination);
      });
    } catch (error) {
      if (["EEXIST", "ENOTEMPTY"].includes(error.code) ||
          (error.code === "EPERM" && await lstat(destination).then(info => info.isDirectory(), () => false))) {
        throw new VersionConflict(name + "@" + version + " already exists");
      }
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { name, version, size: archive.length };
}

export async function publish(source, root = dataRoot) {
  const packageData = await pack(source);
  await mkdir(root, { recursive: true });
  return storePackage(packageData, root);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error("usage: node src/publish.mjs <package-directory>");
    console.log(JSON.stringify(await publish(resolve(process.argv[2]))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
