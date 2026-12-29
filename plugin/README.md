# opencode-session-share-plugin

TUI commands for sharing an OpenCode session as a web page or clean Markdown transcript through a self-hosted [OpenCode Session Share](https://github.com/Duo-Huang/opencode-session-share) service.

## Requirements

- **OpenCode v2 only.** This plugin uses the OpenCode v2 server, TUI, and RPC plugin APIs. Tested with OpenCode v2.6.4.
- **TUI only.** `/share` and `/unshare` (including `web`/`md` arguments) are not available in the Desktop/Web app composer yet.
- OpenCode runs plugins with Bun.
- A running OpenCode Session Share service.
- A `SHARE_KEYS` entry from that service.

The plugin does not ship a hosted service. You must self-host the service or use an instance you trust.

## Install with the CLI

```bash
opencode plugin add opencode-session-share-plugin
```

The CLI only installs the package and adds a string entry:

```jsonc
"plugins": ["opencode-session-share-plugin"]
```

This plugin requires options, so replace that string with:

```jsonc
{
  "package": "opencode-session-share-plugin",
  "options": {
    "endpoint": "https://share.example.com",
    "keyId": "my-mac",
    "key": "<secret from SHARE_KEYS>"
  }
}
```

Do not keep both the string and the object entry.

`endpoint` is required. Do not omit it; the plugin will fail with a clear error instead of guessing a server.

Optional `uploadBudget` (bytes, default `524288`) bounds the first `/share`
upload. The full snapshot is synced immediately afterwards. Raise it to
`1048576`–`2097152` on fast/LAN links if the first page should include more of
the session.

## Manual install

Add the object above directly to `~/.config/opencode/opencode.jsonc`.

## Upgrade

For an unpinned package entry:

```bash
opencode plugin check
opencode plugin update opencode-session-share-plugin
```

Then run `/reload`, or `opencode service restart` if the TUI did not pick it up.

`opencode plugin update` updates the installed npm package but does **not** modify `options` in `opencode.jsonc`. Your endpoint, keyId, and key stay as configured.

v0.3.11 adds `/share web`, `/share md`, and optional `web`/`md` arguments to `/unshare`. It is a full release: upgrade both the service image and the plugin to use Markdown shares. Web sharing remains compatible with service API version 3; `/share md` requires a service that advertises the `markdown` capability.

v0.3.9 sends `/share` and `/unshare` RPCs to the session's OpenCode location, so live events and catch-up stay attached to the right location even when the server default location differs.

If you pin an exact version:

```jsonc
"package": "opencode-session-share-plugin@0.3.11"
```

`opencode plugin update` skips it. Change the version manually to upgrade.

## Commands

```text
/share              # same as /share web
/share web
/share md
/unshare            # revoke all active links for this session
/unshare web
/unshare md
```

- `/share` (or `/share web`) creates or reuses a public web link, asks for consent once, and copies the URL.
- `/share md` creates or reuses a separate clean Markdown link (`.../s/<id>.md`). It does not create or refresh the web link, and vice versa.
- Markdown shares contain user/assistant visible text, attachment names, and notices; thinking, tool calls, shell messages, and tool/shell output are omitted by the service before storage. The header keeps aggregate source turns/messages/tools counts.
- `/unshare` revokes all active links for the session; `/unshare web` and `/unshare md` revoke only that kind. Expiry, cache purge, and cleanup use the same path for both.
- Links expire one day after creation; later messages do not extend them.
- Consent is global per OpenCode installation; later sessions do not prompt again. `/unshare` does not reset it. Upgrading from an older consent version prompts once again for the updated public-link warning.
- If clipboard access fails, the toast includes the URL.

These are TUI commands. The Desktop/Web app composer does not currently expose them.

## Self-hosting

See the [self-hosting guide](https://github.com/Duo-Huang/opencode-session-share/blob/main/docs/self-hosting.md) for service setup, environment variables, HTTPS, and optional Cloudflare caching.

The short version:

```bash
git clone https://github.com/Duo-Huang/opencode-session-share.git
cd opencode-session-share
cp .env.example .env
# edit SHARE_KEYS, SHARE_SESSION_SALT, SHARE_PUBLIC_BASE_URL
docker compose up -d --build
```

Then point `endpoint` at the same service URL.

## Privacy

Web shares contain the session's active context, including tool inputs/outputs and shell output. Markdown shares are compacted on the service before storage: only user/assistant visible text, attachment names, notices, and aggregate header counts remain; thinking, tool calls, tool input/output, and shell messages/output are removed. The normalizer replaces project and home paths and strips terminal control characters, but it is not a full secret scanner. Use a private service, HTTPS, per-device keys, and a short TTL.

`/unshare` revokes server-side shares but cannot delete copies already saved by recipients or caches.

## Contributing

Development setup, tests, and maintainer release steps are in
[CONTRIBUTING.md](https://github.com/Duo-Huang/opencode-session-share/blob/main/CONTRIBUTING.md).

## License

MIT
