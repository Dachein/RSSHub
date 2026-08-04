# Frontier RSSHub deployment

This fork is the source of truth for the RSSHub service used by Frontier. The
service is independent from `Dachein/Frontier-Backend`; Backend only consumes
its public endpoint.

## Production identity

- GitHub repository: `Dachein/RSSHub`
- Cloudflare Worker: `rsshub-worker`
- Public endpoint: `https://rsshub.okfrontier.com`
- Observed production Git hash on 2026-08-04: `ed6b1924c994258bf9cf8ae976cac0f9602a1987`

The currently available local Wrangler account does not list
`rsshub-worker`. Resolve and explicitly verify the owning Cloudflare account
before any future deployment. A source merge does not authorize deployment.

## Build and validation

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm run worker-build
corepack pnpm exec wrangler deploy --dry-run --config wrangler.toml
```

Only run an actual `wrangler deploy` after naming the exact Cloudflare account,
Worker, domain, production baseline, and post-deployment checks, and after
receiving explicit deployment approval.

## Runtime bindings

The non-secret Worker bindings are versioned in `wrangler.toml`:

- custom domain `rsshub.okfrontier.com`
- `CACHE` KV namespace
- `BROWSER` browser-rendering binding
- static assets from `lib/assets`

Runtime credentials remain Cloudflare secrets and must never be committed.
Known secret names include `TWITTER_AUTH_TOKEN`, `ACCESS_KEY`, and optionally
`GITHUB_ACCESS_TOKEN`. This repository intentionally contains no local secret
files copied from the former Backend wrapper.
