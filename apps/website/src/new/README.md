# Homepage structure

The website's root `index.html` serves this page at `/`. `page-markup.ts` sets the section order: hero, use cases, why bots, the untapped-potential statement, then FAQ. The features and security chapter, the call to action, and the guides are hidden for now; set `showDeferredSections` in `deferred-sections.ts` to `true` to render them again between the statement and the FAQ. `main.ts` mounts the interactive sections. Page-wide styles, theme handling, and navigation stay in this directory.

Each directory under `sections/` owns its section markup, behavior, and CSS:

- `hero/`: bot introduction and interactive team
- `workflow/`: a viewport-height story with a step list on the left and vertically moving illustrations on the right. Next advances after the current scene finishes; the headings are a progress display. Replay instantly restores actors to their entry positions and starts the current scene again. Start over below the list resets all scenes and actors. Page scrolling stays free and does not skip unfinished scenes. `actors.tsx` keeps one persistent Klex per character on the moving screen stack. Scene markers in `stage.tsx` send them between screens using the Klex movement rig; Monica returns to her original Slack marker after briefing Kristine. `mountStory`/`usePlay` keep completed scenes mounted until an explicit reset.
- `slack/`: conversation, typing sequence, and composer
- `linear/`: issue dialog used by the build story and hero; `preview.tsx` serves the development-only `/new/linear-issue/` preview
- `build/`: code animation, careers preview, and opening the pull request on GitHub
- `pull-request/`: Jeff tests the preview, reports a bug on the pull request, and Jonathan fixes it
- `report/`: Monica reports back in Slack
- `coworkers/`: why autonomous bots rather than chat AI, as one compact comparison of ChatGPT, Claude, and Claude Code with Klex Bots. `memory-graph.tsx` draws an illustrative net of remembered facts behind it: an SVG that drifts and pulses only while visible and stays still under reduced motion. The table is an opaque surface so the net never crosses its text.
- `potential/`: the one-line statement "Your organization has untapped automation potential." under the comparison
- `features/`: animated feature bento of what makes Klex unique, with a shared Klex Bot rig for its illustrations
- `guides-faq/`: grouped links to use cases, guides, and docs, then a responsive FAQ accordion that always closes the page
- `trust/`: the ownership, isolation, and update guarantees and the Cloud compliance status, with a Trust Center link. It follows the feature bento as one security and features chapter.
- `cta/`: the closing call to action from `footer/markup.ts` ("Make room for a new AI teammate."), placed between the security chapter and the guides
- `footer/`: links, plus a closing call to action on the press and brand pages (the homepage uses `cta/` instead)

Changes to an existing section should stay in its directory. `page-markup.ts` and `main.ts` only need an edit when the page gains, removes, or reorders a section. The earlier `/old/` homepage has been removed. `src/mascot/` renders static avatars for Slack messages and cards; it and the shapes in `src/shared/` also serve the development demos.

The feature bento at `/#features` places the feature cards around Klex Bots in the center and collapses to a single column on mobile. Each feature has an illustration, a title, and a description. Animations pause offscreen, in background tabs, and when reduced motion is enabled.

Each bento card owns its component, copy, animation, and CSS under `features/cards/<name>/`. See [the bento structure](./sections/features/README.md) for file ownership and parallel editing.
