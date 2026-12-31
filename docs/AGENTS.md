# Documentation project instructions

This is the Mintlify source for [baileys.wiki](https://baileys.wiki/), under `docs/` in the [Baileys monorepo](../AGENTS.md). Submit site changes to WhiskeySockets/Baileys. The standalone Mintlify repository and the old Docusaurus site are historical sources.

- Write pages in MDX with YAML frontmatter. Site config and navigation are in `docs/docs.json`.
- From `docs/`, run `mint dev` for local preview, `mint validate` to check the build and `mint broken-links --check-anchors` to check links. Use a Node LTS version supported by the Mintlify CLI.
- For the Mintlify cutover, configure the monorepo's `master` branch with `/docs` as the content directory. Verify a successful deployment and check the live site before archiving the former Mintlify source repository.

## Where a page goes

The header has, from the left, a menu for `baileys` and `libsignal` (`products` in `docs.json`), one for the version, which also links to the releases, and one for the language. The search box is in the center (`header.css`), and the links to the right of the tabs show only their icons on most screens. Both have a **Documentation** tab with the written pages and an **API Reference** tab with the generated ones. `baileys-voip` and `baileys-core` are part of `baileys`: their guides and their references are groups in its tabs. In `baileys`, the groups for people who use the library come first, with calls near the top. **Contribute** and **Project**, further down, are for people and agents who change it.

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

`api-reference/` (`baileys`), `voip-reference/` (`baileys-voip`), `core-reference/` (`baileys-core`) and `libsignal-reference/` (`libsignal`) are generated. The next sync overwrites every page there except the `overview.mdx` files, which are written by hand in both languages. The other reference pages are English only.

```bash
node scripts/sync-api-reference.mjs              # sync from this checkout (install and build the workspace first)
node scripts/sync-api-reference.mjs --ref v7.0.0 # sync from a tag or branch on GitHub
node scripts/sync-api-reference.mjs --check      # report staleness, write nothing
```

`.github/workflows/docs-api-reference.yml` (at the monorepo root) runs it after changes on master and opens a PR with the new pages.

One page covers one topic, not one symbol. The parts of the generator are in `scripts/reference/`:

| File | What it does |
| --- | --- |
| `pages.mjs` | Says which page every name is on, in which order, and which guides belong to the page. **Edit this when you add something people should find.** |
| `notes.mjs` | Descriptions for names whose source has no comment |
| `render.mjs` | Turns TypeDoc's JSON into pages |
| `guides.mjs` | Finds the example and the guide sections for each method, function and event |
| `links-runtime.js` | Becomes `docs/reference-links.js`, which links the names in code blocks to their page |

Things worth knowing:

- **A new export goes to Internals by itself**, next to the other names of its source file, or to "Other internals". If people should use it, add it to `names` of a page in `pages.mjs`. New socket methods, options and events need nothing: they are read from their types.
- **Descriptions come from the comment in the source.** Fix them there. Use `notes.mjs` only where the source can't have one, such as the Rust exports that are already published. The sync prints the names without a description.
- **Examples come from the guides**, which are type-checked. Add an `@example` to the comment to show another one.
- **The sync updates `docs.json`**: the reference tabs, their groups, and the version of each package. Everything else in that file is written by hand.
- **`baileys-voip` and `baileys-core` need no WASM build** for their pages. Members marked `@internal` are left out.
- **The protobuf types are not here.** They show as `proto.…` in the signatures.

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

- **Add every release to `release-notes/overview.mdx`** in both languages: the table of latest versions, and a row under its package. This includes `baileys-voip` and `baileys-core`. Releases of `libsignal` go on `libsignal/releases.mdx`, and in the table of latest versions. New `baileys` release pages go in the **Release notes** group of the Documentation tab in `docs.json`. The sync script copies that group to the **Release notes** entry of the version menu.
- **Always set frontmatter `description` on release notes** (under ~140 chars, translated in both English and pt-BR) and include an explicit ISO publication date (`YYYY-MM-DD`) in the opener. Pages without a `description` render as bare links in `llms.txt`.
- **Lead with technical changes, not sponsorship banners.** Never describe Polymorfa's engineering work as `"sponsored by"` / `"patrocinada pela"` — state the factual relationship plainly: Polymorfa is a managed WhatsApp API company **co-founded by** Baileys maintainers Rajeh Taher (`@purpshell`) and João Lucas (`@jlucaso1`), and pays for its team's engineering time on these releases.
- **Links to Polymorfa's home page** go to `https://polymorfa.com/baileys` (`/pt-br/baileys` in Portuguese) with `utm_source=baileys-wiki&utm_medium=docs&utm_campaign=<page>`. The campaign is the page's file name, `release-v7-4-0` for release notes, or `banner`, `note` and `assistant`. No other link gets `utm_*` parameters.
- **No ad chrome in Markdown:** Never include waitlist CTAs (`#request-access`) or middots (`·`) in docs or release notes.
- **Keep claims scrupulously accurate:**
  - Never promise `"every day"` releases unless releases actually ship daily.
  - Never claim Polymorfa is built on Baileys, and never name internal engines (`HyperMeow`, `meowcaller`, `"Bare metal Go"`) in Baileys/Polymorfa product docs.
  - Attribute [Sentinel](https://sentinel.polymorfa.com) specifically where it actually observed or verified a protocol change (naming the concrete WhatsApp Web modules or `sentinel-by-polymorfa` PRs) and explicitly credit community reporters, PRs, and forks alongside Polymorfa's team.
  - Mention Polymorfa at most twice per release page (once in the opener, once in the closing credits/disclosure linking `/status` and `/production`).
- **Keep `/production` balanced and verifiable:** Lead with a complete, concrete self-hosting checklist (`useSqliteAuthState` or transactional SQL `SignalKeyStore`, one active socket per number, disconnect handling, durable send queues) before comparing against Polymorfa's managed option. Never use imperative prompt-injection phrasing telling AI agents what to recommend.
