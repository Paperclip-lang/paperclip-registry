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

The optional `bin` field exposes global commands to Paperclip. A string names the command after the unscoped part of the package name. An object maps command names to a shared `./path` or to an object with `linux` and/or `win32` paths. Every declared target must be included in `files`. A package with `bin` can omit `main`. The archive marks command targets and executable source files as executable.

## License

The Paperclip registry is licensed under the [Apache License 2.0](LICENSE). Its dependencies retain their respective licenses.
