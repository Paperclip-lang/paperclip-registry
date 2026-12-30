import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "./publish.mjs";

const source = await mkdtemp(join(tmpdir(), "paperclip-seed-"));
const revision = "2ca2c1c4afc846b8e7bba88f128eacf1d9d05d54";
try {
  const git = (...args) => execFileSync("git", args, { cwd: source, stdio: "inherit" });
  git("init", "--quiet");
  git("fetch", "--quiet", "--depth=1", "https://github.com/Paperclip-lang/network-fetch.git", revision);
  git("checkout", "--quiet", "--detach", "FETCH_HEAD");
  console.log(JSON.stringify(await publish(source)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await rm(source, { recursive: true, force: true });
}
