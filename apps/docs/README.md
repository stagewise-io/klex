# Klex Docs

The documentation site uses Blume 1.6.6. Run these commands from the repository root:

```sh
pnpm --filter docs run dev
pnpm --filter docs run doctor
pnpm --filter docs run build
```

## English content structure

English content lives in two folders that mirror the docs tabs:

- `docs/guides/index.mdx`: the introduction and docs entry page.
- `docs/guides/getting-started/`
- `docs/guides/working-with-bots/`
- `docs/guides/growing-with-bots/`
- `docs/guides/building-your-team/`
- `docs/guides/inspiration/`
- `docs/guides/understanding-klex/`: reference material, including tools,
  security, privacy, hosting, and administration.
- `docs/technical/`: Technical Deep-Dive content.

Edit the MDX files directly. Sidebar order is configured in `blume.config.ts`,
not inferred from filenames. Published English URLs from the previous structure
redirect to their new locations. The previous `/guides` team overview now lives
at `/guides/building-your-team/when-to-add-another-bot`; `/guides` is the introduction.

Locale folders retain their existing structure until translations are migrated.
Do not move them as part of an English-only edit.

## Optional PostHog analytics

Copy `apps/docs/.env.example` to `apps/docs/.env` for local configuration, or set
`POSTHOG_KEY` and `POSTHOG_HOST` in the docs build environment. Use the PostHog
project key and its ingestion host URL, not a personal API key. The example
contains no credentials.

`blume.config.ts` reads `process.env.POSTHOG_KEY` and
`process.env.POSTHOG_HOST`, trims whitespace, and enables Blume 1.6.6's
`analytics.posthog: { key, host }` only when both values are nonblank. If either
value is missing, empty, or whitespace-only, the analytics configuration is
omitted.

These values are consumed at build time and included in the public client output;
rebuild the docs after changing them. Keep local `.env` files untracked. This
configuration applies only to the docs site.
