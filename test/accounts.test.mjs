import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateSecret, generateSync } from "otplib";
import { Accounts, accountSettings, randomId, reservedScopes } from "../src/accounts.mjs";
import { pack, publish } from "../src/publish.mjs";
import { registry } from "../src/server.mjs";
import { catalogWeb } from "../src/web.mjs";

const origin = "http://localhost:3000";

test("account settings require a trusted origin and persistent encryption key", () => {
  assert.equal(accountSettings({}), null);
  const env = { PAPERCLIP_ACCOUNT_ORIGIN: "https://clip.example.org", PAPERCLIP_TOTP_KEY: randomId() };
  assert.equal(accountSettings(env).secure, true);
  assert.throws(() => accountSettings({ ...env, PAPERCLIP_ACCOUNT_ORIGIN: "http://clip.example.org" }), /HTTPS/);
  assert.throws(() => accountSettings({ ...env, PAPERCLIP_TOTP_KEY: "short" }), /32-byte/);
});

test("website account permissions, token publication and immutable deletion", async t => {
  const temp = await mkdtemp(join(tmpdir(), "paperclip-accounts-"));
  const root = join(temp, "data");
  const source = join(temp, "source");
  const accounts = new Accounts(root, { origin, rpID: "localhost", key: Buffer.alloc(32, 1), secure: false });
  const api = registry(root, accounts);
  const web = catalogWeb(root, accounts);
  t.after(async () => {
    for (const server of [api, web]) {
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
    accounts.db.close();
    await rm(temp, { recursive: true, force: true });
  });
  const listen = async server => {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return "http://127.0.0.1:" + server.address().port;
  };
  const ui = await listen(web);
  const endpoint = await listen(api);
  function member(username) {
    const id = randomId();
    accounts.register({ id, username, name: username }, { id: randomId(), publicKey: Buffer.of(1), counter: 0 });
    return { id, cookie: "paperclip-session=" + accounts.newSession(id) };
  }
  const owner = member("owner");
  const developer = member("developer");
  const stranger = member("stranger");
  const post = (who, action, data, from = origin) => fetch(ui + "/account/" + action, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: from, Cookie: who.cookie },
    body: JSON.stringify(data),
  });
  const state = who => fetch(ui + "/account/state", { headers: { Cookie: who.cookie } }).then(response => response.json());
  function upload(token, bytes, streamed = false) {
    const body = streamed ? new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }) : bytes;
    return fetch(endpoint + "/v1/publish", {
      method: "POST", headers: { "Content-Type": "application/x-tar", Authorization: "Bearer " + token }, body,
      ...(streamed ? { duplex: "half" } : {}),
    });
  }
  const tokenFor = async (who, label) => {
    const response = await post(who, "tokens", { label });
    assert.equal(response.status, 200);
    return response.json();
  };
  await mkdir(source);
  await writeFile(join(source, "main.paper"), "function main(): void {}\n");
  const writeManifest = (name, version = "1.0.0") => writeFile(join(source, "paperclip.json"), JSON.stringify({
    manifestVersion: 1, name, version, files: ["main.paper"], main: "./main.paper",
  }));

  const home = await fetch(ui + "/");
  assert.match(await home.text(), /href="\/account"/);
  assert.equal((await fetch(ui + "/account")).status, 200);
  assert.equal((await fetch(ui + "/passkeys.js")).status, 200);
  assert.equal((await post(owner, "profile", { name: "New name" }, "https://unrelated.example")).status, 403);
  assert.equal((await post(owner, "profile", { name: "Owner Name" })).status, 200);
  assert.equal((await state(owner)).user.name, "Owner Name");
  assert.equal((await post(owner, "organizations", { name: "abcd" })).status, 400);
  for (const name of reservedScopes) assert.equal((await post(owner, "organizations", { name })).status, 403);
  await writeManifest("@legacy/base");
  await publish(source, root);
  assert.equal((await post(owner, "organizations", { name: "legacy" })).status, 409);

  const org = "team-29";
  assert.equal((await post(owner, "organizations", { name: org })).status, 200);
  assert.equal((await post(stranger, "organizations", { name: org })).status, 409);
  assert.equal((await post(stranger, "organizations/members", { org, username: "developer", action: "add" })).status, 403);
  assert.equal((await post(owner, "organizations/members", { org, username: "developer", action: "add" })).status, 200);

  const first = await tokenFor(developer, "laptop");
  const second = await tokenFor(developer, "CI");
  const outsiderToken = await tokenFor(stranger, "outside");
  const tokens = (await state(developer)).tokens;
  assert.equal(tokens.length, 2);
  assert.notEqual(first.token, second.token);
  assert.ok(tokens.every(token => token.token === undefined && token.hash === undefined));
  assert.equal((await post(owner, "tokens/revoke", { id: first.id })).status, 200);

  const name = "@" + org + "/demo";
  await writeManifest(name);
  const archive = (await pack(source)).archive;
  assert.equal((await upload(first.token, Buffer.alloc(1536, 65))).status, 400);
  assert.equal((await upload(outsiderToken.token, archive)).status, 403);
  const uploaded = await upload(first.token, archive, true);
  assert.equal(uploaded.status, 201, await uploaded.text());
  assert.equal((await upload(first.token, archive)).status, 409);
  await writeManifest(name, "0.9.9");
  const older = (await pack(source)).archive;
  const downgrade = await upload(first.token, older);
  assert.equal(downgrade.status, 409);
  assert.match((await downgrade.json()).error, /must be greater than 1\.0\.0/);
  assert.deepEqual((await state(developer)).packages, [{ name, versions: ["1.0.0"], canDelete: false }]);
  assert.deepEqual((await state(owner)).packages, [{ name, versions: ["1.0.0"], canDelete: true }]);
  assert.equal((await post(developer, "packages/delete", { name })).status, 403);
  const query = "?name=" + encodeURIComponent(name) + "&version=1.0.0";
  const download = await fetch(endpoint + "/v1/download" + query);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), archive);
  assert.equal((await post(owner, "packages/delete", { name })).status, 200);
  assert.equal((await fetch(endpoint + "/v1/download" + query)).status, 404);
  assert.equal((await fetch(ui + "/package/" + encodeURIComponent(name))).status, 404);
  assert.equal((await upload(first.token, archive)).status, 409);
  assert.equal((await upload(first.token, older)).status, 409);
  await writeManifest(name);
  await assert.rejects(publish(source, root), /previously published/);
  await writeManifest(name, "1.0.1");
  assert.equal((await upload(second.token, (await pack(source)).archive)).status, 201);
  assert.equal((await post(owner, "packages/delete", { name })).status, 200);
  assert.equal((await post(developer, "tokens/revoke", { id: first.id })).status, 200);
  assert.equal((await upload(first.token, archive)).status, 401);

  const setup = await (await post(developer, "totp/start", {})).json();
  const setupResponse = await post(developer, "totp/start", {});
  const flow = setupResponse.headers.getSetCookie()[0].split(";")[0];
  const pending = await setupResponse.json();
  assert.match(setup.uri, /^otpauth:/);
  const code = generateSync({ secret: pending.secret });
  const finish = await post({ cookie: developer.cookie + "; " + flow }, "totp/finish", { id: pending.id, code });
  assert.equal(finish.status, 200);
  const user = accounts.user(developer.id);
  assert.notEqual(user.totp, pending.secret);
  assert.equal(accounts.consumeCode(user, code), false);
  const different = generateSecret();
  assert.equal(accounts.open(accounts.seal(different)), different);

  assert.equal((await post(owner, "delete", { confirm: "owner" })).status, 409);
  assert.equal((await post(owner, "organizations/members", { org, username: "developer", action: "transfer" })).status, 200);
  assert.equal((await post(owner, "delete", { confirm: "owner" })).status, 200);
  assert.equal((await state(owner)).user, null);
  assert.equal((await post(developer, "organizations/delete", { name: org })).status, 200);
  assert.equal((await post(developer, "delete", { confirm: "developer" })).status, 200);
  assert.equal((await upload(second.token, archive)).status, 401);
  assert.equal((await post(stranger, "organizations", { name: org })).status, 409);

  await writeManifest("paperclip");
  await publish(source, root);
  await writeManifest("paperclip", "1.0.1");
  const legacy = (await pack(source)).archive;
  assert.equal((await upload(outsiderToken.token, legacy)).status, 403);
  assert.equal((await post(stranger, "packages/delete", { name: "paperclip" })).status, 403);
  await publish(source, root);

  const contenders = [member("first-owner"), member("second-owner")];
  const publishingTokens = await Promise.all(contenders.map(async actor => (await tokenFor(actor, "local")).token));
  const personal = "personal-example";
  await writeManifest(personal);
  const initial = (await pack(source)).archive;
  const claimed = await Promise.all(publishingTokens.map(token => upload(token, initial)));
  assert.deepEqual(claimed.map(response => response.status).sort(), [201, 403]);
  const winner = claimed.findIndex(response => response.status === 201);
  const other = 1 - winner;
  const ownerName = ["first-owner", "second-owner"][winner];
  assert.deepEqual((await state(contenders[winner])).packages,
    [{ name: personal, versions: ["1.0.0"], canDelete: true }]);
  assert.deepEqual((await state(contenders[other])).packages, []);
  const personalDownload = await fetch(endpoint + "/v1/download?name=" + personal + "&version=1.0.0");
  assert.equal(personalDownload.headers.get("cache-control"), "no-store");
  await personalDownload.arrayBuffer();
  await writeManifest(personal, "1.0.1");
  const update = (await pack(source)).archive;
  assert.equal((await upload(publishingTokens[other], update)).status, 403);
  await assert.rejects(publish(source, root), /Only the package owner/);
  assert.equal((await upload(publishingTokens[winner], update)).status, 201);
  assert.equal((await post(contenders[other], "packages/delete", { name: personal })).status, 403);
  assert.equal((await post(contenders[winner], "packages/delete", { name: personal })).status, 200);
  assert.equal((await fetch(endpoint + "/v1/download?name=" + personal + "&version=1.0.1")).status, 404);
  await writeManifest(personal, "1.0.2");
  const replacement = (await pack(source)).archive;
  assert.equal((await upload(publishingTokens[other], replacement)).status, 403);
  assert.equal((await upload(publishingTokens[winner], replacement)).status, 201);
  assert.equal((await post(contenders[winner], "delete", { confirm: ownerName })).status, 200);
  const replacementAccount = member(ownerName);
  const replacementToken = (await tokenFor(replacementAccount, "replacement")).token;
  await writeManifest(personal, "1.0.3");
  assert.equal((await upload(replacementToken, (await pack(source)).archive)).status, 403);
  assert.equal((await post(replacementAccount, "packages/delete", { name: personal })).status, 403);
});
