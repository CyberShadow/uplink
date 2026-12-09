# Agent instructions

## Changelog

Add one `changelog.d/YYYYMMDD-HHMM-<slug>.<category>.md` fragment in UTC
for each user-visible change. Keep only valid fragments in `changelog.d/`.
Skip internal-only changes.

- `breaking` for changes that require users to adapt.
- `highlight` for the handful of major features in a release.
- `new` for minor features.
- `improved` for changes to existing behavior, including non-breaking removals.
- `fixed` for bug fixes, including security fixes.

Write a one-line headline about what users notice. Use only single-backtick
code spans as markup. Outside code spans, avoid backticks, asterisks,
underscores, square brackets, backslashes, tildes, at signs, autolinks, raw HTML,
character references, and leading Markdown block markers. Follow the headline
with a blank line and a required Markdown body explaining what changed and
how to use it. Write each paragraph on one line.
Keep the body self-contained: close every code fence, HTML block, and comment,
and use inline links because reference definitions apply to the whole document.
Use an optional final `Commits:` line with full commit hashes or ranges to
override the automatic link to the commit that added the fragment.
Preview the release notes with
`GITHUB_SERVER_URL=https://github.com GITHUB_REPOSITORY=CyberShadow/uplink node nix/release/notes.mjs . v0.0.99999`
(fragments are read from `HEAD`).

When changing something with an unreleased fragment, edit that fragment.
Omit entries for bugs introduced and fixed before release. Every push to
`master` on GitHub publishes a release, so a fragment is released once it
reaches `master`. Fragments on `next` are still unreleased and may be edited.

For `breaking` changes, explain what users must do. Breaking changes include
renamed, removed or newly required `uplink.yaml` keys, changed CLI commands or
flags, a database that older builds cannot open, a changed provider setup
(an OAuth scope, a redirect URI, a permission or an API to enable), and a
newly required runtime tool.

## Branches

- Work lands on `next`. The integrator may rewrite `next` to fix a landed
  commit that has not reached `master` yet, instead of stacking a fix on top.
- `master` is the release branch. It is only fast-forwarded to `next` when a
  release is made, and every push to `master` on GitHub publishes a release.
- The tips of both branches must pass `nix flake check`.
- CI builds the release archive on pushes to both branches, through a shared
  Cachix cache, so the `master` push reuses what was built for `next`. Both
  branches must keep CI green.
