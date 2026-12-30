import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataRoot, packageDir, validName, validVersion } from "./catalog.mjs";

const block = 512;
const limit = 64 * 1024 * 1024;
const safePath = path => path.length <= 100 && path.split("/").every(segment =>
  /^[a-zA-Z0-9_.-]+$/.test(segment) && !segment.endsWith(".") &&
  !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment));

function octal(header, offset, width, value) {
  const digits = value.toString(8).padStart(width - 1, "0");
  if (digits.length >= width) throw new Error("file exceeds TAR numeric field");
  header.write(digits, offset, width - 1, "ascii");
}

function header(name, size) {
  const bytes = Buffer.alloc(block);
  bytes.write(name, 0, 100, "ascii");
  octal(bytes, 100, 8, 0o644);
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

async function makeArchive(source, entries, manifestData) {
  const chunks = [];
  const paths = new Map();
  let length = 2 * block;
  function add(name, data) {
    const folded = name.toLowerCase();
    if (paths.has(folded)) {
      if (paths.get(folded) !== name) throw new Error("case-insensitive path collision: " + name);
      return;
    }
    if (paths.size >= 4096) throw new Error("package contains more than 4096 files");
    const padding = (block - data.length % block) % block;
    length += block + data.length + padding;
    if (length > limit) throw new Error("package is larger than 64 MiB");
    paths.set(folded, name);
    chunks.push(header(name, data.length), data, Buffer.alloc(padding));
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
      } else if (info.isFile() && info.size <= limit) add(name, await readFile(current));
      else throw new Error("unsupported package file: " + name);
    }
  }
  add("paperclip.json", manifestData);
  for (const entry of entries) await visit(entry);
  chunks.push(Buffer.alloc(2 * block));
  return { data: Buffer.concat(chunks, length), paths };
}

export async function publish(source, root = dataRoot) {
  const data = await readFile(join(source, "paperclip.json"));
  const manifest = JSON.parse(data);
  const { name, version, files, main, exports: exported = {} } = manifest;
  if (manifest.manifestVersion !== 1 || !validName(name) || !validVersion(version)) throw new Error("invalid package identity");
  if (!Array.isArray(files) || files.some(entry => typeof entry !== "string")) {
    throw new Error("paperclip.json must contain a files allowlist");
  }
  const normalized = Buffer.from(JSON.stringify(manifest));
  const archive = await makeArchive(source, files, normalized);
  for (const entry of [main, ...Object.values(exported)]) {
    if (typeof entry !== "string" || !entry.startsWith("./") ||
        archive.paths.get(entry.slice(2).toLowerCase()) !== entry.slice(2) || !entry.endsWith(".paper")) {
      throw new Error("entry point absent from package: " + entry);
    }
  }

  await mkdir(packageDir(root, name, ""), { recursive: true });
  const staging = await mkdtemp(join(root, ".publish-"));
  try {
    await writeFile(join(staging, "paperclip.json"), normalized);
    await writeFile(join(staging, "package.tar"), archive.data);
    const destination = packageDir(root, name, version);
    try {
      await rename(staging, destination);
    } catch (error) {
      if (["EEXIST", "ENOTEMPTY"].includes(error.code) ||
          (error.code === "EPERM" && await lstat(destination).then(info => info.isDirectory(), () => false))) {
        throw new Error(name + "@" + version + " already exists");
      }
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { name, version, size: archive.data.length };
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
