import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { generateSecret, generateURI } from "otplib";
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { AccountError, randomId, reservedScopes, validOrg, validUsername } from "./accounts.mjs";
import { namespaceHasPackages, publishedPackages, removePackage } from "./publications.mjs";
import { packageMutation } from "./publish.mjs";

const ttl = 5 * 60 * 1000;
const require = createRequire(import.meta.url);
const bundle = join(dirname(require.resolve("@simplewebauthn/browser")), "../dist/bundle/index.umd.min.js");
// Resolve the shipped bundle relative to the installed package, without a third-party CDN.
const browserScript = () => readFile(bundle);
const html = () => readFile(new URL("./account.html", import.meta.url));
const appScript = () => readFile(new URL("./account-client.js", import.meta.url));
const appStyle = () => readFile(new URL("./account.css", import.meta.url));

const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function send(response, status, value, type = "application/json; charset=utf-8") {
  response.writeHead(status, { ...headers, "Content-Type": type });
  response.end(type.startsWith("application/json") ? JSON.stringify(value) : value);
}

function cookies(request) {
  return Object.fromEntries((request.headers.cookie ?? "").split(/; */).map(item => item.split("=")));
}

async function body(request) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new AccountError(415, "JSON expected");
  }
  let length = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 32_768) throw new AccountError(413, "Request too large");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new AccountError(400, "Invalid JSON");
  }
}

function label(value, max) {
  const clean = typeof value === "string" ? value.trim() : "";
  if (!clean || clean.length > max || /[\p{Cc}\p{Cf}]/u.test(clean)) {
    throw new AccountError(400, "Enter a name between 1 and " + max + " characters");
  }
  return clean;
}

function view(user) {
  return { username: user.username, name: user.name, totp: !!user.totp };
}

export function accountWeb(root, accounts) {
  const { origin, rpID, secure } = accounts.settings;
  const flows = new Map();
  const codeAttempts = new Map();
  const sessionCookie = secure ? "__Host-paperclip-session" : "paperclip-session";
  const flowCookie = secure ? "__Host-paperclip-flow" : "paperclip-flow";
  const cookie = (key, value, age) => key + "=" + value + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + age +
    (secure ? "; Secure" : "");

  function setCookie(response, key, value, age) {
    response.appendHeader("Set-Cookie", cookie(key, value, age));
  }

  function begin(response, binding, flow) {
    const now = Date.now();
    for (const [id, value] of flows) if (value.expires <= now) flows.delete(id);
    if (flows.size >= 4096) throw new AccountError(429, "Too many pending requests");
    if (!/^[A-Za-z0-9_-]{43}$/.test(binding ?? "")) binding = randomId();
    setCookie(response, flowCookie, binding, 2 * ttl / 1000);
    const id = randomId();
    flows.set(id, { ...flow, binding, expires: now + ttl, remaining: 5 });
    return id;
  }

  function challenge(id, binding, kind, consume = true) {
    const flow = flows.get(id);
    if (!flow || flow.expires <= Date.now() || flow.binding !== binding || flow.kind !== kind) {
      throw new AccountError(400, "Request expired. Please start again");
    }
    if (consume) flows.delete(id);
    return flow;
  }

  function signIn(response, oldSession, user) {
    accounts.logout(oldSession);
    setCookie(response, sessionCookie, accounts.newSession(user.id), 7 * 86400);
    return { user: view(user) };
  }

  function recent(user) {
    if (Date.now() / 1000 - user.authenticated > 15 * 60) {
      throw new AccountError(403, "Sign out and sign in again before changing your security settings");
    }
  }

  async function handle(request, response, path) {
    const sessionToken = cookies(request)[sessionCookie];
    const binding = cookies(request)[flowCookie];
    if (request.method === "GET") {
      if (path === "/account") return send(response, 200, await html(), "text/html; charset=utf-8");
      if (path === "/account.css") return send(response, 200, await appStyle(), "text/css; charset=utf-8");
      if (path === "/account.js") return send(response, 200, await appScript(), "application/javascript; charset=utf-8");
      if (path === "/passkeys.js") return send(response, 200, await browserScript(), "application/javascript; charset=utf-8");
      if (path !== "/account/state") throw new AccountError(404, "Account page not found");
      const user = accounts.session(sessionToken);
      if (!user) return send(response, 200, { user: null });
      const packages = await publishedPackages(root, accounts, user.id);
      const tokens = accounts.all("SELECT id, label, expires FROM tokens WHERE user_id = ? AND expires > ? ORDER BY expires DESC",
        user.id, Math.floor(Date.now() / 1000));
      return send(response, 200, { user: view(user), packages, tokens, organizations: accounts.orgsFor(user.id) });
    }

    if (request.method !== "POST") throw new AccountError(405, "Method not allowed");
    if (request.headers.origin !== origin) throw new AccountError(403, "Invalid request origin");
    const input = await body(request);
    const result = await action(response, binding, sessionToken, path, input);
    return send(response, 200, result ?? {});
  }

  async function action(response, binding, sessionToken, path, input) {
    if (path === "/account/logout") {
      accounts.logout(sessionToken);
      setCookie(response, sessionCookie, "", 0);
      return;
    }
    if (path === "/account/register/start") {
      if (!validUsername(input.username)) throw new AccountError(400, "Use 3–40 lowercase letters, digits or hyphens");
      const name = label(input.name, 80);
      if (accounts.byUsername(input.username)) throw new AccountError(409, "Username is already taken");
      return registration(response, binding, { id: randomId(), username: input.username, name }, "register");
    }
    if (path === "/account/register/finish") {
      const flow = challenge(input.id, binding, "register");
      const credential = await verifyRegistration(flow, input.credential);
      accounts.register(flow.user, credential);
      return signIn(response, sessionToken, flow.user);
    }
    if (path === "/account/login/start") {
      const options = await generateAuthenticationOptions({ rpID, userVerification: "required" });
      return { options, id: begin(response, binding, { kind: "login", expected: options.challenge }) };
    }
    if (path === "/account/login/finish") {
      const flow = challenge(input.id, binding, "login");
      const user = await authenticate(flow, input.credential);
      if (user.totp) return { totp: begin(response, binding, { kind: "totp-login", userID: user.id }) };
      return signIn(response, sessionToken, user);
    }
    if (path === "/account/login/totp") {
      const flow = challenge(input.id, binding, "totp-login", false);
      const user = accounts.user(flow.userID);
      if (--flow.remaining === 0) flows.delete(input.id);
      if (!user?.totp || !accounts.consumeCode(user, input.code)) throw new AccountError(401, "Invalid or reused code");
      flows.delete(input.id);
      return signIn(response, sessionToken, user);
    }
    const user = accounts.session(sessionToken);
    if (!user) throw new AccountError(401, "Sign in first");
    return changeAccount(response, binding, user, path, input);
  }

  async function registration(response, binding, user, kind) {
    const excludeCredentials = accounts.all("SELECT id FROM passkeys WHERE user_id = ?", user.id);
    const options = await generateRegistrationOptions({
      rpName: "Paperclip", rpID, userName: user.username, userDisplayName: user.name,
      userID: Buffer.from(user.id, "base64url"), attestationType: "none", excludeCredentials,
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    return { options, id: begin(response, binding, { kind, user, expected: options.challenge }) };
  }

  async function verifyRegistration(flow, credentials) {
    try {
      const { verified, registrationInfo } = await verifyRegistrationResponse({
        response: credentials, expectedChallenge: flow.expected, expectedOrigin: origin,
        expectedRPID: rpID, requireUserVerification: true,
      });
      if (verified) return registrationInfo.credential;
    } catch { /* Treat malformed credentials like failed verification. */ }
    throw new AccountError(401, "Passkey verification failed");
  }

  async function authenticate(flow, credential) {
    const id = credential?.id;
    const saved = typeof id === "string" && accounts.credential(id);
    if (!saved) throw new AccountError(401, "Passkey verification failed");
    if (credential.response?.userHandle && credential.response.userHandle !== saved.user_id) {
      throw new AccountError(401, "Passkey verification failed");
    }
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response: credential, expectedChallenge: flow.expected, expectedOrigin: origin, expectedRPID: rpID,
        requireUserVerification: true,
        credential: { id: saved.id, publicKey: saved.public_key, counter: saved.counter, transports: JSON.parse(saved.transports) },
      });
    } catch {
      throw new AccountError(401, "Passkey verification failed");
    }
    if (!result.verified || accounts.run("UPDATE passkeys SET counter = ? WHERE id = ? AND counter = ?",
      result.authenticationInfo.newCounter, saved.id, saved.counter).changes !== 1) {
      throw new AccountError(401, "Passkey verification failed");
    }
    const user = accounts.user(saved.user_id);
    if (!user) throw new AccountError(401, "Passkey verification failed");
    return user;
  }

  async function changeAccount(response, binding, user, path, input) {
    switch (path) {
      case "/account/profile":
        accounts.run("UPDATE users SET name = ? WHERE id = ?", label(input.name, 80), user.id);
        return;
      case "/account/tokens":
        recent(user);
        return accounts.issueToken(user.id, label(input.label, 80));
      case "/account/tokens/revoke":
        accounts.run("DELETE FROM tokens WHERE id = ? AND user_id = ?", String(input.id), user.id);
        return;
      case "/account/passkey/start":
        recent(user);
        if (accounts.all("SELECT id FROM passkeys WHERE user_id = ?", user.id).length >= 10) {
          throw new AccountError(409, "This account already has ten passkeys");
        }
        return registration(response, binding, user, "add-passkey");
      case "/account/passkey/finish": {
        recent(user);
        const flow = challenge(input.id, binding, "add-passkey");
        if (flow.user.id !== user.id) throw new AccountError(403, "Invalid passkey request");
        const credential = await verifyRegistration(flow, input.credential);
        if (accounts.credential(credential.id)) throw new AccountError(409, "Passkey is already registered");
        if (accounts.all("SELECT id FROM passkeys WHERE user_id = ?", user.id).length >= 10) {
          throw new AccountError(409, "This account already has ten passkeys");
        }
        accounts.addPasskey(user.id, credential);
        return;
      }
      case "/account/totp/start": {
        recent(user);
        if (user.totp) throw new AccountError(409, "TOTP is already enabled");
        const secret = generateSecret();
        return { secret, uri: generateURI({ issuer: "Paperclip", label: user.username, secret }),
          id: begin(response, binding, { kind: "totp-enable", userID: user.id, secret }) };
      }
      case "/account/totp/finish": {
        recent(user);
        const flow = challenge(input.id, binding, "totp-enable", false);
        if (flow.userID !== user.id) throw new AccountError(403, "Invalid TOTP request");
        if (--flow.remaining === 0) flows.delete(input.id);
        const step = accounts.verifyCode(flow.secret, input.code);
        if (step === null) throw new AccountError(400, "Invalid TOTP code");
        if (accounts.run("UPDATE users SET totp = ?, last_step = ? WHERE id = ? AND totp IS NULL",
          accounts.seal(flow.secret), step, user.id).changes !== 1) throw new AccountError(409, "TOTP is already enabled");
        flows.delete(input.id);
        accounts.run("DELETE FROM sessions WHERE user_id = ? AND token <> ?", user.id, user.session);
        return;
      }
      case "/account/totp/disable":
        recent(user);
        for (const [id, attempt] of codeAttempts) if (attempt.expires <= Date.now()) codeAttempts.delete(id);
        {
          const attempt = codeAttempts.get(user.id) ?? { count: 0, expires: Date.now() + ttl };
          if (attempt.count >= 5) throw new AccountError(429, "Too many invalid codes. Try again in five minutes");
          attempt.count++;
          codeAttempts.set(user.id, attempt);
        }
        if (!user.totp || !accounts.consumeCode(user, input.code)) throw new AccountError(401, "Invalid or reused code");
        codeAttempts.delete(user.id);
        accounts.run("UPDATE users SET totp = NULL, last_step = -1 WHERE id = ?", user.id);
        accounts.run("DELETE FROM sessions WHERE user_id = ? AND token <> ?", user.id, user.session);
        return;
      case "/account/organizations": {
        if (reservedScopes.has(input.name)) throw new AccountError(403, "This organization name is reserved");
        if (!validOrg(input.name)) throw new AccountError(400, "Use 5–63 lowercase letters, digits or hyphens, beginning with a letter or digit");
        packageMutation(root, () => accounts.createOrg(input.name, user.id, () => {
          if (namespaceHasPackages(root, input.name, true)) throw new AccountError(409, "This namespace already contains published package names");
        }));
        return;
      }
      case "/account/organizations/members": {
        if (input.action === "transfer") recent(user);
        if (typeof input.org !== "string" || !["add", "remove", "transfer"].includes(input.action) || !validUsername(input.username)) {
          throw new AccountError(400, "Enter a username and select an action");
        }
        accounts.changeMember(input.org, user.id, input.username, input.action);
        return;
      }
      case "/account/organizations/delete":
        recent(user);
        if (typeof input.name !== "string") throw new AccountError(400, "Organization name is required");
        packageMutation(root, () => accounts.deleteOrg(input.name, user.id, () => {
          if (namespaceHasPackages(root, input.name)) {
            throw new AccountError(409, "Delete the organization's packages or transfer organization ownership first");
          }
        }));
        return;
      case "/account/packages/delete":
        recent(user);
        removePackage(root, accounts, user.id, input.name);
        return;
      case "/account/delete":
        recent(user);
        if (input.confirm !== user.username) throw new AccountError(400, "Enter your username to confirm deletion");
        accounts.deleteUser(user.id);
        setCookie(response, sessionCookie, "", 0);
        return;
      default:
        throw new AccountError(404, "Account action not found");
    }
  }

  return async (request, response, path) => {
    try {
      await handle(request, response, path);
    } catch (error) {
      if (error instanceof AccountError) return send(response, error.status, { error: error.message });
      console.error(error);
      send(response, 500, { error: "Account service unavailable" });
    }
  };
}
