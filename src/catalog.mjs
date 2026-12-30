import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import semver from "semver";

export const dataRoot = resolve(process.env.PAPERCLIP_DATA_DIR ?? "data");
export const validName = name => typeof name === "string" && name.length <= 120 &&
  /^(?:@[a-z0-9][a-z0-9_-]*\/)?[a-z0-9][a-z0-9_-]*$/.test(name);
export const validVersion = version => typeof version === "string" && version.length <= 80 && semver.valid(version) === version;
const key = name => encodeURIComponent(name);
export const packageDir = (root, name, version) => join(root, key(name), version);

async function directories(path) {
  try {
    return (await readdir(path, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export async function releases(root, name) {
  return (await directories(join(root, key(name)))).filter(validVersion).sort(semver.rcompare);
}

export function selectVersion(versions, range, preferred) {
  if (range == null || range === "latest") return versions.find(version => !semver.prerelease(version)) ?? versions[0] ?? null;
  if (range.length > 200 || semver.validRange(range) === null) return undefined;
  if (preferred && versions.includes(preferred) && semver.satisfies(preferred, range)) return preferred;
  return semver.maxSatisfying(versions, range);
}

export async function metadata(root, name, version) {
  const directory = packageDir(root, name, version);
  const manifest = JSON.parse(await readFile(join(directory, "paperclip.json"), "utf8"));
  const file = join(directory, "package.tar");
  const { size } = await stat(file);
  return { manifest, file, size };
}

export async function catalog(root) {
  await mkdir(root, { recursive: true });
  const result = [];
  for (const directory of (await directories(root)).sort()) {
    // Publisher uses a canonical URI component for each package directory.
    let name;
    try { name = decodeURIComponent(directory); } catch { continue; }
    if (!validName(name) || key(name) !== directory) continue;
    const versions = await releases(root, name);
    if (!versions.length) continue;
    const version = selectVersion(versions, "latest");
    const { manifest } = await metadata(root, name, version);
    result.push({ name, version, description: manifest.description ?? "", versions });
  }
  return result;
}
