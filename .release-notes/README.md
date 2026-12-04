# Klex release notes

Stable changelog entries are generated from conventional commits scoped to
`klex` (Klex) or `desktop` (Klex Desktop). To add operator-facing context that
commit subjects do not capture, create `.release-notes/klex.md` before
dispatching **Prepare Klex Release**, or `.release-notes/klex-desktop.md`
before dispatching **Prepare Klex Desktop Release**.

Its Markdown is inserted immediately below the new version heading, before the
generated commit groups. The generated release PR deletes the file, so the
text applies to one stable release only. Do not put secrets, temporary CI data,
or nightly notes here.
