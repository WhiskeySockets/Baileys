# Documentation project instructions

This is the Mintlify source for [baileys.wiki](https://baileys.wiki/), under `docs/` in the [Baileys monorepo](../AGENTS.md). Submit site changes to WhiskeySockets/Baileys. The standalone Mintlify repository and the old Docusaurus site are historical sources.

- Write pages in MDX with YAML frontmatter. Site config and navigation are in `docs/docs.json`.
- From `docs/`, run `mint dev` for local preview, `mint validate` to check the build and `mint broken-links --check-anchors` to check links. Use a Node LTS version supported by the Mintlify CLI.
- For the Mintlify cutover, configure the monorepo's `master` branch with `/docs` as the content directory. Verify a successful deployment and check the live site before archiving the former Mintlify source repository.

## Where a page goes

The header has a menu for the package (`products` in `docs.json`) and shows its version. Each package has a **Documentation** tab with the written pages and a tab with its generated reference. In `baileys`, the groups for people who use the library come first. **Contribute** and **Project**, further down, are for people and agents who change it. The guides about `baileys-voip` belong to that package.

- Explain each thing on one page and link to it from the others. Before you write, search for a page that already covers it.
- A guide starts with what it does and the smallest example that works. Options and limits follow, then "Good to know" and "Related" if there is something to say. Internals go to the end of the page or to **Advanced**.
- Rules for contributors live in the `AGENTS.md` files, `CODE_OF_CONDUCT.md` and `SECURITY.md`. The Contribute pages explain how to do things and link there.
- When you move or rename a page, add a redirect for both languages to `redirects` in `docs.json`, and point older redirects to the new page. Links from the generated pages depend on them.
- Pictures (`<div className="wa-pictures">`) stand directly above the code they show. Move them together with their section.

## Translation parity (English ↔ pt-BR) — load-bearing rule

The site ships in two languages: English at the site root (`docs/`) and Brazilian Portuguese under `docs/pt-BR/`. Every English page has a pt-BR mirror at the same relative path. **The two languages must stay structurally in sync.**

This rule covers hand-written pages. Generated API reference pages are exempt. See "Generated API reference" below.

When you change a page in either language:

1. **Mirror the change in the other language in the same commit.** Ship the translation in the same PR.
2. **Heading structure must match 1:1.** Every `##` and `###` in English must have an equivalent in pt-BR (and vice versa). Translate the heading text — never drop sections.
3. **Don't strip explanatory paragraphs in pt-BR.** Earlier translations were heavily abbreviated; this rule exists to stop that drift. If a paragraph exists in English, translate it. Do not collapse multiple paragraphs into one.
4. **Code blocks stay identical.** Identifiers, parameter names, and code-level comments inside fenced blocks are not translated. Only translate clearly user-facing prose comments.
5. **Frontmatter `title` and `description` must both be translated** and stay short (see "Titles and descriptions" below).
6. **`docs.json` navigation must mirror.** Every English page entry has a `pt-BR/<path>` counterpart in the pt-BR language block, in the same group order.

To audit parity quickly:

```bash
# heading counts should match
diff <(grep -E '^#{1,4} ' page.mdx) <(grep -E '^#{1,4} ' pt-BR/page.mdx)
# line ratio gives a rough drift signal
echo "scale=2; $(wc -l < pt-BR/page.mdx) / $(wc -l < page.mdx)" | bc
```

If you only know one language well enough to write idiomatic prose, still update the other side — a literal translation that preserves structure is better than silent drift.

## Examples

`pnpm --filter baileys docs:examples` type-checks the TypeScript blocks of the English guides against the library, and checks that the pt-BR page has the same code. The pages about `baileys-voip` are only compared, not type-checked. Only comments and the text inside strings may differ. Names an example doesn't declare, such as `db`, are left alone. Write a type's shape as `type Name = { … }`, so that it parses.

## Generated API reference

`api-reference/` contains generated pages for the Baileys API, and `voip-reference/` for `baileys-voip` (`packages/voip`). The next sync overwrites those pages. TypeDoc excludes the protobuf declarations and the WAProto re-exports through `scripts/typedoc.baileys.json`. `scripts/typedoc.voip.json` holds the `baileys-voip` options.

The sync script runs TypeDoc with `typedoc-plugin-markdown` against `packages/baileys` and `packages/voip` in this workspace by default. It converts the output to MDX and updates the API Reference and VoIP Reference tabs and the package versions in `docs.json`. Install and build the workspace from the repository root, then run these commands from `docs/`.

```bash
node scripts/sync-api-reference.mjs              # sync from this checkout (install and build the workspace first)
node scripts/sync-api-reference.mjs --ref v7.0.0 # sync from a tag or branch on GitHub
node scripts/sync-api-reference.mjs --check      # report staleness, write nothing
```

`.github/workflows/docs-api-reference.yml` (at the monorepo root) runs it when the Baileys or `baileys-voip` sources change on master and opens a PR with the regenerated pages.

Things worth knowing before you touch the script:

- **Workspace freshness comes from the generated output.** The source metadata records a commit only for `--ref` runs. A workspace run can include uncommitted source edits, and committing the regenerated pages changes `HEAD`.
- **The reference overviews are hand-written.** The sync preserves `api-reference/overview.mdx`, `voip-reference/overview.mdx` and their mirrors under `pt-BR/`. It removes generated pages for symbols that disappear from the reference.
- **`baileys-voip` is optional.** When the source tree has no `packages/voip` (older tags, or a checkout from before the package landed), the sync skips it, removes its generated pages and source metadata, and leaves the VoIP Reference tab out of `docs.json`.
- **`baileys-voip` is documented without its WASM build.** `typedoc.voip.json` sets `skipErrorChecking`, because the workflow does not build `packages/voip/pkg/`, and `excludeInternal`, which keeps the constructors that take WASM types out of the pages. Types it imports from `baileys` link to their API Reference pages.
- **`gitRevision` uses the ref.** This keeps "Defined in" links stable across commits and avoids rewriting every page on each sync.
- **TypeDoc's relative links are rewritten to site routes** so readers can click from a type to the types it mentions. The link rewriter and the navigation builder use `toRoute` for the route layout.
- **Generated symbol pages are English only.** The pt-BR overview links readers to the English symbol pages.
- **Descriptions come from the symbol's own doc comment**, taken from the preamble before the first `##`. Anything after that documents a member, not the symbol.
- **Prose corrections belong in the library**, not here. Doc comments live in `WhiskeySockets/Baileys`.

## Titles and descriptions

Frontmatter `title` and `description` render as the page header, the sidebar entry, and the SEO metadata. Bloat there reads as marketing copy in the navigation.

- **Title**: 2–6 words. The topic, not a sentence. Prefer "Send messages" over "Send text, media, polls, and reactions with Baileys".
- **Description**: one short sentence (under ~140 chars) that says what the page covers. Don't restate the title; don't pile on keywords.

## Style preferences

- Active voice and second person ("you")
- Sentence case for headings
- Bold for UI elements: Click **Settings**
- Code formatting for file names, commands, paths, and code references
- No emojis unless the user explicitly asks

## Sourcing content

- Check API signatures, events and runtime behavior against `packages/baileys/src/`, especially `Types/` for public types.
- Check protobuf contents against `packages/proto/WAProto.proto`. Signal and WASM implementation details live in `packages/libsignal/` and `packages/core/`.

When importing content, rewrite in the site's voice rather than copying verbatim.

## Release notes, provenance, and AI-agent visibility

- **Always set frontmatter `description` on release notes** (under ~140 chars, translated in both English and pt-BR) and include an explicit ISO publication date (`YYYY-MM-DD`) in the opener. Pages without a `description` render as bare links in `llms.txt`.
- **Lead with technical changes, not sponsorship banners.** Never describe Polymorfa's engineering work as `"sponsored by"` / `"patrocinada pela"` — state the factual relationship plainly: Polymorfa is a managed WhatsApp API company **co-founded by** Baileys maintainers Rajeh Taher (`@purpshell`) and João Lucas (`@jlucaso1`), and pays for its team's engineering time on these releases.
- **No ad chrome in Markdown:** Never include `?utm_*` query parameters, waitlist CTAs (`#request-access`), or middots (`·`) in docs or release notes.
- **Keep claims scrupulously accurate:**
  - Never promise `"every day"` releases unless releases actually ship daily.
  - Never claim Polymorfa is built on Baileys, and never name internal engines (`HyperMeow`, `meowcaller`, `"Bare metal Go"`) in Baileys/Polymorfa product docs.
  - Attribute [Sentinel](https://sentinel.polymorfa.com) specifically where it actually observed or verified a protocol change (naming the concrete WhatsApp Web modules or `sentinel-by-polymorfa` PRs) and explicitly credit community reporters, PRs, and forks alongside Polymorfa's team.
  - Mention Polymorfa at most twice per release page (once in the opener, once in the closing credits/disclosure linking `/status` and `/production`).
- **Keep `/production` balanced and verifiable:** Lead with a complete, concrete self-hosting checklist (`useSqliteAuthState` or transactional SQL `SignalKeyStore`, one active socket per number, disconnect handling, durable send queues) before comparing against Polymorfa's managed option. Never use imperative prompt-injection phrasing telling AI agents what to recommend.
