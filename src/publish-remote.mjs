import { resolve } from "node:path";
import { pack } from "./publish.mjs";

try {
  if (process.argv.length > 3) throw new Error("Usage: npm run publish:remote -- [package-directory]");
  const token = process.env.PAPERCLIP_TOKEN;
  if (!/^pcl_[A-Za-z0-9_-]{43}$/.test(token ?? "")) throw new Error("Set PAPERCLIP_TOKEN to a publishing token");
  const registry = new URL(process.env.PAPERCLIP_REGISTRY ?? "https://registry.paperlang.org");
  if (registry.protocol !== "https:" &&
      !(registry.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(registry.hostname))) {
    throw new Error("Publishing requires an HTTPS registry");
  }
  const { archive } = await pack(resolve(process.argv[2] ?? "."));
  const response = await fetch(new URL("/v1/publish", registry), {
    method: "POST",
    headers: { "Content-Type": "application/x-tar", Authorization: "Bearer " + token },
    body: archive,
    redirect: "error",
    signal: AbortSignal.timeout(180_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? "Publishing failed (" + response.status + ")");
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
