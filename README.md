# Paperclip registry

A Node.js 22.13+ registry for Paperclip packages. Package versions are immutable once published. Store the registry data directory on persistent storage when deploying.

```sh
npm ci
npm test
npm run seed:fetch
HOST=0.0.0.0 PORT=4873 PAPERCLIP_DATA_DIR=./data npm start
```

The seed command uses Git to publish `@network/fetch@0.2.0` from a pinned revision of the [network-fetch repository](https://github.com/Paperclip-lang/network-fetch). Set the same `PAPERCLIP_DATA_DIR` for the server and publisher. The defaults are `127.0.0.1:4873` and `./data`. Put the service behind an HTTPS reverse proxy for public deployment. Publishing runs on the server as an operator command. To add another package, run `npm run publish:local -- /path/to/checkout`.

## Package catalog

The registry creates `catalog.sqlite` in `PAPERCLIP_DATA_DIR` and indexes existing releases at startup. Catalog requests discover new local publications automatically. The SQLite database is a rebuildable index. Keep the release directories, including their manifests and TAR files, backed up on persistent storage. The registry process needs write access to the data directory for SQLite.

The web catalog is off by default. Set `PAPERCLIP_WEB_PORT` to enable it on a separate port. It binds to `PAPERCLIP_WEB_HOST` when set and otherwise uses `HOST`. For example:

```sh
PAPERCLIP_WEB_PORT=4874 npm start
```

Open [the web catalog](http://127.0.0.1:4874). The registry API still defaults to port 4873. To expose the website publicly, point a separate HTTPS reverse proxy virtual host at the web listener.

Search matches package names, descriptions, keywords and licenses. Results show the latest stable release, falling back to prereleases for packages with no stable release. License filtering and name or publication date sorting are available. Package pages show version history, a dependency tree and packages that declare a dependency on the current package. The tree shows the best available version for each individual range and can differ from Paperclip's flat install resolution when ranges conflict.

Set `description`, `keywords`, `license`, `repository`, `homepage` and `bugs` in `paperclip.json` to populate package metadata. Use a license identifier such as `MIT` and a web URL or GitHub shorthand for the repository. Include a root `README.md` in the `files` allowlist to render it in the catalog. The catalog also recognizes `README.markdown`, `README` and `README.txt` (case-insensitive, up to 512 KiB). Publication dates come from the stored archive's modification time. The Collaborators section is reserved for future accounts.

## API

| Request | Response |
| --- | --- |
| `GET /v1/packages` | `{ "packages": [...] }` with the package names, descriptions and published versions |
| `GET /v1/packages?name=%40network%2Ffetch&version=0.2.0` | `name`, `version`, `manifest` and `archiveSize` (bytes). Omit `version` for the latest stable version or supply a URL-encoded SemVer range. A compatible published `preferred` version takes precedence for range requests. |
| `GET /v1/download?name=%40network%2Ffetch&version=0.2.0` | Streaming `application/x-tar` response for an exact version |

Errors return a JSON `error` field. Invalid queries return 400 and a missing package or version returns 404.

The publisher reads `paperclip.json` and its `files` allowlist, validates the public entry points and packs regular files as an uncompressed USTAR archive. Package paths use portable ASCII names. The manifest is always included.

## Accounts and publishing

Set `PAPERCLIP_ACCOUNT_ORIGIN=https://clip.paperlang.org` together with `PAPERCLIP_WEB_PORT` to enable accounts. Set `PAPERCLIP_TOTP_KEY` to a persistent 32-byte base64url secret generated once with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`. Keep it outside source control and back it up separately from `accounts.sqlite` and the package data. For local browser testing, an explicit origin such as `http://localhost:4874` is supported. Run a single registry process. Account ceremonies are short-lived and stored in memory. Keep the web account routes uncached.

To load the secret from a restricted file, set `PAPERCLIP_TOTP_KEY_FILE` to its absolute path. At `/account`, register with a username, display name and passkey. Registration does not collect email. Additional passkeys can be added from the account page. Optional TOTP requires an authenticator code after passkey sign-in. There is no email or TOTP recovery flow.

Publish a personal package as `package-name`. The first successful publication binds an available name to the account that published it. Only that account can update or delete it. Existing packages published by operators stay under operator control. A personal name stays claimed after package or account deletion. Account deletion leaves any active releases available to consumers.

Organization names use 5–63 lowercase ASCII letters, digits or hyphens and begin with a letter or digit. The owner can add and remove members by username or transfer ownership to a member. Owners and members can publish `@organization/package`. Owners can remove organization packages from the public registry. Removed versions cannot be republished. The server keeps their archives privately under `.removed` to prevent version reuse. Users must transfer or delete owned organizations before deleting their account.

The public registration form cannot assign `@paper`, `@tools`, `@utils`, `@network`, `@admin`, `@official` or `@io`, or claim scopes containing existing releases. A registry operator can assign a namespace to an existing account from the server with `npm run org:assign -- network username`. Run it with the same account settings and data directory as the registry.

Create a publishing token in the account page. A token is shown once, expires after 90 days and can be revoked independently. Supply it through the `PAPERCLIP_TOKEN` environment variable and run the publishing helper against a local package directory:

```sh
npm run publish:remote -- /path/to/checkout
```

Paperclip also supports `paperclip publish [directory]` with the same environment variables. Both clients default to `https://registry.paperlang.org`. They send the package to `POST /v1/publish` with `Authorization: Bearer <token>` and `Content-Type: application/x-tar`. Each update must have a SemVer precedence strictly higher than every previous version of that package, including prereleases and deleted releases. The API returns HTTP 409 for conflicting versions. The same rule applies to the trusted operator's `publish:local` command.

If nginx proxies the publishing endpoint, set `client_max_body_size 64m` on each proxy hop and keep package download caches disabled for deletable packages.

The optional `bin` field exposes global commands to Paperclip. A string names the command after the unscoped part of the package name. An object maps command names to a shared `./path` or to an object with `linux`, `win32` or `darwin` paths. Every declared target must be included in `files`. A package with `bin` can omit `main`. The archive marks command targets and executable source files as executable.

## License

The Paperclip registry is licensed under the [Apache License 2.0](LICENSE). Its dependencies retain their respective licenses.
