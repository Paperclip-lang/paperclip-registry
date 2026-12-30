import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { verifySync } from "otplib";

export class AccountError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const randomId = () => randomBytes(32).toString("base64url");
const digest = value => createHash("sha256").update(value).digest("hex");
export const validUsername = value => typeof value === "string" && /^[a-z0-9][a-z0-9-]{2,39}$/.test(value);
export const validOrg = value => typeof value === "string" && /^[a-z0-9][a-z0-9-]{4,62}$/.test(value);
export const reservedScopes = new Set(["paper", "tools", "utils", "network", "admin", "official", "io"]);
const sessionLifetime = 7 * 24 * 60 * 60;

export function accountSettings(env = process.env) {
  if (!env.PAPERCLIP_ACCOUNT_ORIGIN) return null;
  const url = new URL(env.PAPERCLIP_ACCOUNT_ORIGIN);
  const local = url.protocol === "http:" && url.hostname === "localhost";
  if (url.origin !== env.PAPERCLIP_ACCOUNT_ORIGIN || (!local && url.protocol !== "https:")) {
    throw new Error("PAPERCLIP_ACCOUNT_ORIGIN must be an HTTPS origin or http://localhost for development");
  }
  const secret = env.PAPERCLIP_TOTP_KEY_FILE
    ? readFileSync(env.PAPERCLIP_TOTP_KEY_FILE, "utf8").trim()
    : env.PAPERCLIP_TOTP_KEY ?? "";
  const key = Buffer.from(secret, "base64url");
  if (key.length !== 32) throw new Error("PAPERCLIP_TOTP_KEY must be a persistent 32-byte base64url key");
  return { origin: url.origin, rpID: url.hostname, secure: !local, key };
}

export class Accounts {
  constructor(root, settings) {
    this.settings = settings;
    mkdirSync(root, { recursive: true });
    const path = join(root, "accounts.sqlite");
    closeSync(openSync(path, "a", 0o600));
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        totp TEXT, last_step INTEGER NOT NULL DEFAULT -1
      ) STRICT;
      CREATE TABLE IF NOT EXISTS passkeys (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created INTEGER NOT NULL, expires INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);
      CREATE TABLE IF NOT EXISTS tokens (
        id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL, expires INTEGER NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS organizations (
        name TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS members (
        org TEXT NOT NULL REFERENCES organizations(name) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (org, user_id)
      ) STRICT;
    `);
  }

  get(sql, ...params) { return this.db.prepare(sql).get(...params); }
  all(sql, ...params) { return this.db.prepare(sql).all(...params); }
  run(sql, ...params) { return this.db.prepare(sql).run(...params); }

  transaction(action) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  user(id) { return this.get("SELECT * FROM users WHERE id = ?", id); }
  byUsername(username) { return this.get("SELECT * FROM users WHERE username = ?", username); }
  credential(id) { return this.get("SELECT * FROM passkeys WHERE id = ?", id); }

  register({ id, username, name }, credential) {
    this.transaction(() => {
      if (this.byUsername(username) || this.credential(credential.id)) {
        throw new AccountError(409, "Username or passkey is already registered");
      }
      this.run("INSERT INTO users (id, username, name) VALUES (?, ?, ?)", id, username, name);
      this.addPasskey(id, credential);
    });
  }

  addPasskey(id, credential) {
    this.run("INSERT INTO passkeys VALUES (?, ?, ?, ?, ?)", credential.id, id,
      credential.publicKey, credential.counter, JSON.stringify(credential.transports ?? []));
  }

  newSession(id) {
    const token = randomId();
    const now = Math.floor(Date.now() / 1000);
    this.run("DELETE FROM sessions WHERE expires <= ?", now);
    this.run("INSERT INTO sessions VALUES (?, ?, ?, ?)", digest(token), id, now, now + sessionLifetime);
    return token;
  }

  session(token) {
    if (!token) return null;
    return this.get(`SELECT users.*, sessions.created AS authenticated, sessions.token AS session
      FROM sessions JOIN users ON users.id = user_id WHERE token = ? AND expires > ?`,
    digest(token), Math.floor(Date.now() / 1000));
  }

  logout(token) { if (token) this.run("DELETE FROM sessions WHERE token = ?", digest(token)); }

  issueToken(id, label) {
    const token = "pcl_" + randomId();
    const tokenID = randomId();
    const expires = Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60;
    this.run("DELETE FROM tokens WHERE user_id = ? AND expires <= ?", id, Math.floor(Date.now() / 1000));
    if (this.get("SELECT count(*) AS count FROM tokens WHERE user_id = ?", id).count >= 25) {
      throw new AccountError(409, "Revoke a token before creating another");
    }
    this.run("INSERT INTO tokens VALUES (?, ?, ?, ?, ?)", tokenID, digest(token), label, expires, id);
    return { token, id: tokenID, expires };
  }

  tokenUser(token) {
    if (!/^pcl_[A-Za-z0-9_-]{43}$/.test(token ?? "")) return null;
    return this.get("SELECT user_id FROM tokens WHERE hash = ? AND expires > ?",
      digest(token), Math.floor(Date.now() / 1000))?.user_id;
  }

  organization(name) { return this.get("SELECT * FROM organizations WHERE name = ?", name); }

  createOrg(name, owner, validate) {
    this.transaction(() => {
      if (this.organization(name)) throw new AccountError(409, "Organization name is already assigned");
      validate?.();
      this.run("INSERT INTO organizations VALUES (?, ?)", name, owner);
    });
  }

  deleteOrg(name, owner, validate) {
    this.transaction(() => {
      if (this.organization(name)?.owner !== owner || reservedScopes.has(name)) {
        throw new AccountError(403, "This organization cannot be deleted here");
      }
      validate();
      this.run("DELETE FROM organizations WHERE name = ?", name);
    });
  }

  member(name, user) {
    return !!this.get("SELECT 1 FROM members WHERE org = ? AND user_id = ?", name, user);
  }

  canPublish(name, user) {
    const org = this.organization(name);
    return !!org && (org.owner === user || this.member(name, user));
  }

  orgsFor(user) {
    return this.all(`SELECT name, owner FROM organizations
      WHERE owner = ? OR name IN (SELECT org FROM members WHERE user_id = ?) ORDER BY name`, user, user)
      .map(org => ({
        name: org.name,
        owner: org.owner === user,
        canDelete: org.owner === user && !reservedScopes.has(org.name),
        members: org.owner === user ? this.all(`SELECT username FROM members JOIN users
          ON users.id = user_id WHERE org = ? ORDER BY username`, org.name).map(row => row.username) : [],
      }));
  }

  changeMember(name, actor, username, action) {
    this.transaction(() => {
      if (this.organization(name)?.owner !== actor) throw new AccountError(403, "Organization owner required");
      const target = this.byUsername(username);
      if (!target || target.id === actor) throw new AccountError(400, "Choose another registered user");
      if (action === "add") {
        this.run("INSERT OR IGNORE INTO members VALUES (?, ?)", name, target.id);
      } else if (action === "remove") {
        this.run("DELETE FROM members WHERE org = ? AND user_id = ?", name, target.id);
      } else {
        if (!this.member(name, target.id)) throw new AccountError(400, "Add this user as a member first");
        this.run("DELETE FROM members WHERE org = ? AND user_id = ?", name, target.id);
        this.run("INSERT INTO members VALUES (?, ?)", name, actor);
        this.run("UPDATE organizations SET owner = ? WHERE name = ?", target.id, name);
      }
    });
  }

  deleteUser(id) {
    this.transaction(() => {
      if (this.get("SELECT 1 FROM organizations WHERE owner = ?", id)) {
        throw new AccountError(409, "Transfer ownership of your organizations before deleting your account");
      }
      this.run("DELETE FROM users WHERE id = ?", id);
    });
  }

  seal(secret) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.settings.key, nonce);
    const value = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), value]).toString("base64url");
  }

  open(value) {
    const bytes = Buffer.from(value, "base64url");
    const cipher = createDecipheriv("aes-256-gcm", this.settings.key, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
  }

  verifyCode(secret, token, lastStep = -1) {
    if (typeof token !== "string" || !/^\d{6}$/.test(token)) return null;
    const result = verifySync({ secret, token, epochTolerance: 30 });
    return result.valid && result.timeStep > lastStep ? result.timeStep : null;
  }

  consumeCode(user, code) {
    const step = this.verifyCode(this.open(user.totp), code, user.last_step);
    return step !== null && this.run("UPDATE users SET last_step = ? WHERE id = ? AND totp = ? AND last_step < ?",
      step, user.id, user.totp, step).changes === 1;
  }
}
