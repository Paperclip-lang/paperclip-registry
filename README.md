# Paperclip registry

A Node.js 20+ registry for Paperclip packages. Package versions are immutable once published. Store the registry data directory on persistent storage when deploying.

```sh
npm ci
npm test
npm run seed:fetch
HOST=0.0.0.0 PORT=4873 PAPERCLIP_DATA_DIR=./data npm start
```

The seed command uses Git to publish `@network/fetch@0.2.0` from a pinned revision of the [network-fetch repository](https://github.com/Paperclip-lang/network-fetch). Set the same `PAPERCLIP_DATA_DIR` for the server and publisher. The defaults are `127.0.0.1:4873` and `./data`. Put the service behind an HTTPS reverse proxy for public deployment. Publishing runs on the server as an operator command. To add another package, run `npm run publish:local -- /path/to/checkout`.

## API

| Request | Response |
| --- | --- |
| `GET /v1/packages` | `{ "packages": [...] }` with the package names, descriptions and published versions |
| `GET /v1/packages?name=%40network%2Ffetch&version=0.2.0` | `name`, `version`, `manifest` and `archiveSize` (bytes). Omit `version` for the latest stable version or supply a URL-encoded SemVer range. A compatible published `preferred` version takes precedence for range requests. |
| `GET /v1/download?name=%40network%2Ffetch&version=0.2.0` | Streaming `application/x-tar` response for an exact version |

Errors return a JSON `error` field. Invalid queries return 400 and a missing package or version returns 404.

The publisher reads `paperclip.json` and its `files` allowlist, validates the public entry points and packs regular files as an uncompressed USTAR archive. Package paths use portable ASCII names. The manifest is always included.
