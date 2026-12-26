# Klex marketing website

Static Vite marketing website. Run `pnpm --filter @klex/website dev` from the repository root.

The homepage at `/` loads `src/new/main.ts` from the root `index.html`. See [the page structure](src/new/README.md) for its sections.

## Textured mascot assets

Character looks are centralized in `src/new/bot-looks.ts`. Animated scenes and
static avatars share the same shapes, colors, and materials. The Vite plugin in
`static-mascot-plugin.ts` reads committed, hashed PNG stills and connector SVGs
from `public/mascot-static/` using `mascot-assets.json`. Normal development,
unit tests, and deployment builds do not launch or require Chromium. The plugin
rejects stale or corrupt assets instead of silently displaying old looks.

After changing character looks, shapes, connector artwork, or renderer dependencies:

1. Install the generation browser once with
   `pnpm --filter @klex/website exec playwright install chromium` (on Linux use
   `pnpm --filter @klex/website exec playwright install --with-deps chromium`).
2. Run `pnpm --filter @klex/website generate:mascots` on a machine with headless
   Chromium and WebGL2 support. The explicit generator uses an isolated Vite cache.
3. Commit `mascot-assets.json` and `public/mascot-static/` with the source change.

The generator uses the mascot package's WebGL2 renderer. Static avatars do not
create their own WebGL contexts. Browser integration tests still require Chromium.

## Versioned legal pages

`/legal` links to all policies. Default policy pages select and render the effective revision at build time, with no runtime policy fetches. Dated pages, source files and `/legal/policies.json` are also generated during the build. Add dated Markdown under `content/legal/<policy>/`; CI protects existing revisions using Git history. Future effective-date changes require a rebuild and deployment.

## Brand and press pages

`/brand` and `/press` are separate static HTML entry points, also available with trailing slashes. Both load `src/new/resources/main.ts`, reuse the live navigation and footer, and have route-specific page titles, descriptions, and canonical URLs. Both include a static `robots` meta tag with `noindex`; crawlers can still access the pages and follow their links. Vite emits `brand/index.html` and `press/index.html`; production hosting must support directory-index resolution for those routes.

The brand page follows naming → short description → SVG logo sets → color values. Fixed light and dark preview backgrounds remain visible in either site theme. The square SVGs in `public/brand/` are copies of the existing brand assets; the unframed SVG uses the full existing mascot silhouette with padding and transparent eyes. Logo + wordmark downloads use the existing public SVGs. Palette values come from `src/styles/palette.css` in the `@stagewise/ui` npm package; RGB and HEX are rounded sRGB conversions of the default OKLCH tokens.

The press page links to the brand kit and explains the product and stagewise team. Company background, founder names and roles, locations, and backing were sourced from [the stagewise company site](https://company.stagewise.io/company) and [its homepage](https://company.stagewise.io). No press contact or coverage has been invented.

Validate the resource markup with `pnpm exec vitest run apps/website/src/new/resources/resources.test.ts` and the website build. Both resource pages initialize the same analytics module as the homepage.

## Meetup signup page

`/meetup` is a noindex, mobile-first page with a single email field, linked from event QR codes. It is excluded from the sitemap, agent indexes and Markdown mirrors in `discovery.config.json`. The form posts to `POST /api/meetup-signup`, handled by `scripts/agent-site/meetup-signup.mjs` inside the packaged site function.

The handler looks up an Attio Person by email and creates one only if none exists, so existing contacts keep their other email addresses. When `ATTIO_MEETUP_LIST` is set, it also adds the person to that Attio list, which records the meetup as the source. Configure these server-side Vercel environment variables (not `VITE_` variables):

- `ATTIO_MEETUP_API_TOKEN`: Attio workspace API token with `record_permission:read-write`, `object_configuration:read`, `list_entry:read-write` and `list_configuration:read`. Without it, the endpoint returns 503 unless `MEETUP_SIGNUP_DRY_RUN=true`.
- `ATTIO_MEETUP_LIST`: optional list slug or ID whose parent object is People.
- `MEETUP_SIGNUP_DRY_RUN=true`: accepts valid submissions without calling Attio. Use it for local previews and tests only.

Run `MEETUP_SIGNUP_DRY_RUN=true pnpm --filter @klex/website preview` after a build to try the form locally. Validate the handler with `pnpm exec vitest run scripts/agent-site/meetup-signup.test.mjs`.

## Support page

`/support` names `support@klex.bot` and links the docs, Cloud status and legal pages. App Store Connect uses it as the Klex Bots iOS app's support URL, so keep the route and the address stable.

## Logo context menu

The header and footer Klex logos on `/`, `/brand`, and `/press` open the shared UI context menu on right-click or long press. It offers the square logo SVG, logo + wordmark SVG, and a link to `/brand`. Downloads match the site theme when the menu opens. Normal clicks still navigate home. The menu uses the shared accessible context-menu component and cleans up its React roots on hot reload.

## Optional website analytics

The homepage uses the same PostHog configuration as the previous website:
`VITE_POSTHOG_KEY` (the public `phc_` project token) and `VITE_POSTHOG_HOST`
(`https://eu.i.posthog.com`, optionally with a trailing slash). Keep the existing
production build variables to continue sending to the same project. Vite embeds
these public values at build time; rebuild after changing them. Never use a
personal API key or secret in a `VITE_` variable. For local testing, copy
`.env.example` to `.env.local` and supply the public project token. Missing or
invalid configuration disables capture.

When configured, the homepage, brand page, and press page lazy-load the pinned
PostHog browser SDK. Standard pageviews (including History API navigation),
page-leave events, and autocapture are enabled. There is no custom `before_send`
sanitizer or event/property allowlist: full URLs (including query strings and
fragments), actual host and pathname, referrers, campaign parameters, browser/device
metadata, session IDs, and normal element data remain available to PostHog.
The SDK's built-in sensitive-field exclusions and bot filtering still apply.

PostHog manages visitor identity using its standard localStorage and cookie
persistence, so visitors and sessions can be recognized across page loads.
There is no per-document ID override. Person profiles use `identified_only`;
this website does not call `identify` or attach Cloud account identity.
Session replay remains explicitly disabled. Other analytics features use SDK and
project defaults instead of being globally blocked by this module.

Do Not Track (`1` or `yes`) and Global Privacy Control prevent SDK initialization.
SDK failures do not block the website. Generated legal pages and development demos
do not load this entry point. Blockers, privacy signals, and network failures
still make counts incomplete.

Persistent analytics storage and expanded collection require an accurate public
disclosure and review of applicable device-access/consent requirements before
production rollout. This module does not provide consent UI. The existing privacy
policy describes the previous memory-only implementation; update it through the
versioned legal publishing process before enabling this configuration.

Verify with `pnpm exec vitest run apps/website/src/new/telemetry`, the website
build/typecheck, and the repository formatter. Tests use a synthetic project token
and a mocked SDK, not live credentials. After deployment, verify `$pageview` and
`$autocapture` in PostHog's live events view, inspect the actual event properties,
and confirm that no recordings appear.

## Voice previews

Cloud's voice picker plays static samples from
`https://www.klex.bot/voice-previews/<locale>/<model>/<voice>.mp3`. Every voice
says the same line per locale. `public/voice-previews/manifest.json` lists each
sample with its size, duration and SHA-256. Bots do not generate previews.

`scripts/voice-previews/voices.json` defines the locales and their lines, the
models and the voice set per model. Cloud keeps its own copy of the voice sets
and labels, so change both together. Each model has its own samples: one model's
recordings never stand in for another's, including gpt-live-1 and gpt-live-1.1.

To add or regenerate samples, edit `voices.json` and run, from the repository
root:

```sh
OPENAI_API_KEY=… GEMINI_API_KEY=… node apps/website/scripts/voice-previews/generate.mjs \
  [--locale en] [--model gpt-live-1.1] [--voice marin] [--force]
```

The script needs Node 22 or later and ffmpeg/ffprobe. It keeps existing samples
unless `--force` is passed, and regenerates every sample of a locale whose line
changed. Each recording is trimmed, loudness-normalized and encoded as mono
48 kbps MP3. An OpenAI transcription must match the line, otherwise the sample is
retried. Gemini Live Duplex 1 takes no text turns, so for the Live Interactions
models the script speaks the locale's `prompt` with Gemini TTS and asks the model
to answer it with the line. Missing samples are listed at the end and the exit code is 1. Listen to
new samples before committing them. Samples keep their URLs and are cached for a
day, so a regenerated sample can take up to a day to reach every listener.

`src/voice-previews/manifest.test.ts` checks that every configured sample exists
and matches the manifest.

## Development demos

`bot-card-demo.html` still uses the prototype card, roster, mascot, and shared styles. Those modules remain separate from the homepage. The previous `/old/` homepage and its exclusive source files have been removed.

## Asset attribution

Asset sources are listed in `public/attributions.html`. Full license texts and copyright notices are collected in `public/third-party-notices.txt`; Vite copies both files into the website build. Font and icon licenses remain alongside their source files.

Validate with `pnpm --filter @klex/website build`, `pnpm --filter @klex/website typecheck`, `pnpm exec vitest run apps/website`, `pnpm format`, and `pnpm format:check`.
