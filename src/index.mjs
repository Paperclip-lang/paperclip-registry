import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import semver from "semver";
import { metadata, packageNames, releases, selectVersion } from "./catalog.mjs";
import { archiveReadme } from "./readme.mjs";

export const dependencyKinds = [
  ["dependencies", "Runtime"],
  ["optionalDependencies", "Optional"],
  ["peerDependencies", "Peer"],
  ["devDependencies", "Development"],
];

export function keywords(manifest) {
  return Array.isArray(manifest.keywords) ? manifest.keywords.filter(value => typeof value === "string") : [];
}

function text(value) {
  return typeof value === "string" ? value : "";
}

class PackageIndex {
  constructor(db) {
    this.db = db;
  }

  versions(name) {
    return this.db.prepare("SELECT version FROM releases WHERE name = ?").all(name)
      .map(row => row.version).sort(semver.rcompare);
  }

  release(name, version) {
    const row = version == null
      ? this.db.prepare("SELECT * FROM releases WHERE name = ? AND latest = 1").get(name)
      : this.db.prepare("SELECT * FROM releases WHERE name = ? AND version = ?").get(name, version);
    return row && { ...row, manifest: JSON.parse(row.manifest) };
  }

  list() {
    return this.db.prepare(
      "SELECT name, version, manifest -> 'description' AS description FROM releases WHERE latest = 1 ORDER BY name",
    ).all().map(row => ({
      name: row.name,
      version: row.version,
      description: JSON.parse(row.description) ?? "",
      versions: this.versions(row.name),
    }));
  }

  search({ query, license, sort, page, pageSize }) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const filters = ["latest = 1", ...terms.map(() => "instr(search_text, ?) > 0")];
    const args = [...terms];
    if (license) {
      filters.push("lower(license) = lower(?)");
      args.push(license);
    }
    const where = filters.join(" AND ");
    const { total } = this.db.prepare("SELECT count(*) AS total FROM releases WHERE " + where).get(...args);
    const order = sort === "recent" ? "published_at DESC, name"
      : sort === "name" ? "name"
      : "CASE WHEN name = ? THEN 0 WHEN instr(name, ?) = 1 THEN 1 ELSE 2 END, name";
    const rank = sort === "name" || sort === "recent" ? [] : [query.toLowerCase(), query.toLowerCase()];
    const rows = this.db.prepare(`
      SELECT name, version, manifest, license, published_at FROM releases
      WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?
    `).all(...args, ...rank, pageSize, (page - 1) * pageSize);
    return { total, rows: rows.map(row => ({ ...row, manifest: JSON.parse(row.manifest) })) };
  }

  licenses() {
    return this.db.prepare("SELECT DISTINCT license FROM releases WHERE latest = 1 AND license <> '' ORDER BY license COLLATE NOCASE").all()
      .map(row => row.license);
  }

  dependents(name) {
    const paths = dependencyKinds.map(([kind]) =>
      `EXISTS (SELECT 1 FROM json_each(manifest, '$.${kind}') WHERE key = ? AND type = 'text')`);
    return this.db.prepare(`
      SELECT name, version FROM releases WHERE latest = 1 AND name <> ?
      AND (${paths.join(" OR ")}) ORDER BY name
    `).all(name, ...paths.map(() => name));
  }
}

async function refresh(root, index) {
  const { db } = index;
  const indexed = new Map();
  for (const { name, version } of db.prepare("SELECT name, version FROM releases").all()) {
    if (!indexed.has(name)) indexed.set(name, new Set());
    indexed.get(name).add(version);
  }
  const additions = [];
  for (const name of await packageNames(root)) {
    for (const version of await releases(root, name)) {
      if (indexed.get(name)?.delete(version)) continue;
      try {
        const { manifest, file, size, publishedAt } = await metadata(root, name, version);
        const readme = await archiveReadme(file, size);
        const license = text(manifest.license).trim();
        const searchText = [name, text(manifest.description), license, ...keywords(manifest)].join(" ").toLowerCase();
        additions.push([name, version, JSON.stringify(manifest), publishedAt, license, searchText, readme]);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }

  const removals = [...indexed].filter(([, versions]) => versions.size);
  if (!additions.length && !removals.length) return;
  const insert = db.prepare(`
    INSERT OR IGNORE INTO releases (name, version, manifest, published_at, license, search_text, readme)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const remove = db.prepare("DELETE FROM releases WHERE name = ? AND version = ?");
  const clearLatest = db.prepare("UPDATE releases SET latest = 0 WHERE name = ? AND latest = 1");
  const markLatest = db.prepare("UPDATE releases SET latest = 1 WHERE name = ? AND version = ?");
  const changed = new Set(additions.map(([name]) => name));
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const release of additions) insert.run(...release);
    for (const [name, versions] of removals) {
      for (const version of versions) remove.run(name, version);
      changed.add(name);
    }
    for (const name of changed) {
      clearLatest.run(name);
      const latest = selectVersion(index.versions(name));
      if (latest) markLatest.run(name, latest);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export async function withIndex(root, read) {
  await mkdir(root, { recursive: true });
  const db = new DatabaseSync(join(root, "catalog.sqlite"));
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS releases (
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        manifest TEXT NOT NULL,
        published_at TEXT NOT NULL,
        license TEXT NOT NULL,
        search_text TEXT NOT NULL,
        readme TEXT,
        latest INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (name, version)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS latest_package ON releases (name) WHERE latest = 1;
    `);
    const index = new PackageIndex(db);
    await refresh(root, index);
    // Keep multi-query pages consistent if another server updates the shared index.
    db.exec("BEGIN");
    try {
      return read(index);
    } finally {
      db.exec("ROLLBACK");
    }
  } finally {
    db.close();
  }
}
