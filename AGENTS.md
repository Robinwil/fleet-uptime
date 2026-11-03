# fleet-uptime

**Public repo.** Never commit a hostname, the ntfy topic or anything naming a client. Logs are public too, so keep check.ts printing counts and ids only. Names go only in the page, which goes to a private topic.

- Targets: gitignored `targets.json` here (0600), then `bun run targets` to set the `TARGETS` secret. It's the only readable copy. Format: `Target` in `check.ts`.
- Add a site when it goes live, remove it when it's stopped on purpose, or it pages. Toppalt has its own watcher (`watch.yml` in its repo), so it stays out.
- Test without paging: run the `uptime` workflow by hand, `dry_run` is on by default. The ids it prints come from `idOf` in `check.ts`.
- A dead Coolify app redirects to r01.no, so never count 3xx as up unless the target expects it. Pick a real page or health path, not one that redirects.
- `bun run verify`, then push. Nothing deploys from here. Never `--no-verify`.
- Optional secrets `CI_WATCH_REPO` and `CI_WATCH_TOKEN` (fine-grained, read Contents and Actions on that repo) page if a repo's CI stops running.
