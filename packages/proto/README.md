# protococktail

The WhatsApp protobuf schema (`WAProto.proto`) and its generated [protobufjs](https://github.com/protobufjs/protobuf.js) bindings, as used by [Baileys](https://github.com/WhiskeySockets/Baileys). The schema is extracted from the WhatsApp Web client, and each release records which client revision it came from.

```js
import { proto, revision, waVersion } from 'protococktail'

const bytes = proto.Message.encode({ conversation: 'hello' }).finish()
const message = proto.Message.decode(bytes)

revision  // 1029496320, the WA Web client revision the schema was extracted from
waVersion // [2, 3000, 1029496320]
```

The package is ESM only and ships its own types. It contains:

| File | Contents |
|---|---|
| `index.js`, `index.d.ts` | The `proto` namespace (static protobufjs code), `revision` and `waVersion` |
| `WAProto.proto` | The extracted schema (`import.meta.resolve('protococktail/WAProto.proto')`) |
| `metadata.json` | `{ "revision": <n>, "waVersion": [2, 3000, <n>] }` |
| `data/` | The other data sets below, as JSON and as modules |

## Other data from WhatsApp Web

Besides the schema, the package carries the other tables a WhatsApp Web client needs and that libraries otherwise copy by hand:

| Import | Exports | From (WA Web module) |
|---|---|---|
| `protococktail/binary` | `dictVersion`, `singleByteTokens`, `doubleByteTokens`: the WABinary token dictionaries | `WAWapDict` |
| `protococktail/abprops` | `props`: AB prop name to `{ code, type, default, internalDefault }` | `WAWebABPropsConfigs` |
| `protococktail/wam` | `events`, `globals`, `enums`: WAM (metrics) definitions with field ids and types | `WAWeb*WamEvent`, `WAWebWamGlobals`, `WAWebWamEnum*` |
| `protococktail/mex` | `operations`: GraphQL operation name to `{ id, kind, roots }`, where `id` is the persisted query id a `w:mex` iq sends | `*.graphql` |
| `protococktail/media` | `hkdfInfo`: media type to the HKDF info string of its media keys | `WAMediaHkdfInfo` |

```js
import { operations } from 'protococktail/mex'
import { dictVersion } from 'protococktail/binary'

operations.WAWebMexCreateNewsletterJobMutation
// { id: '25149874324715067', kind: 'mutation', roots: ['xwa2_newsletter_create'] }
```

Each set is also available as JSON (`protococktail/data/<set>.json`) for other languages. `data/sources.json` records, per set, the revision it was last updated from (`revision`), where from (`source`), and the last revision it was extracted from in full (`fullRevision`). The sets can be newer than the schema: the schema moves only through the release gate below, while a data set is refreshed whenever its modules are found.

The modules are parsed with acorn and their literals read from the syntax tree (`scripts/wa-web/static-eval.mjs`). Nothing downloaded is executed.

The types of these exports are the stable API. Their contents follow WhatsApp Web: entries appear, change and go away between revisions, and that alone is not a breaking change of this package.

Baileys re-exports `proto` from this package, both from its root and from `baileys/WAProto/index.js`.

## Versioning

Versions are `<major>.<revision>.<patch>`:

- `<revision>` is the WhatsApp Web client revision the schema was extracted from (the third number of the WA Web version `2.3000.<revision>`).
- `<patch>` counts our own fixes on the same revision, for example a field number corrected by hand.
- `<major>` starts at 1 and goes up only when a new schema removes, renumbers or retypes something that an earlier release had.

Baileys depends on `protococktail` with a caret range (`^1.<revision>.<patch>`), so Baileys users get newer revisions without a Baileys release. That is why every release goes through the gate below.

`1.1029496320.1` is the schema Baileys 7.0.2 shipped (extracted at revision 1029496320) plus one fix: `Message.pollResultSnapshotMessageV3` is field 115, as in WA Web, not 114. `1.1029496320.2` has the same schema and adds the data sets, taken from revision 1057172481.

## Updating to a new revision

```bash
# from the repo root
pnpm --filter protococktail update                           # live web.whatsapp.com
pnpm --filter protococktail update -- --cellar 1057172481    # a stored cellar bundle (dir or revision)
```

`update` runs, in order:

1. `scripts/extract.mjs`: reads every `internalSpec` in the modules listed in `scripts/modules.json` and writes `WAProto.proto` with the revision in its header. Fields WhatsApp marks required are written without a label (proto3 implicit presence), as in every earlier release.
2. Writes `metadata.json`, regenerates the bindings, and runs `buf breaking` against the previous `WAProto.proto`. Breaking changes set the version to `<major + 1>.<revision>.0`; a compatible new revision gets `<major>.<revision>.0`; an unchanged revision keeps its version (bump the patch by hand). Baileys keeps depending on `^<major>` until a Baileys patch adapts to the removed or renamed types and moves to the new major; in the monorepo that adaptation goes in the same update PR, because Baileys builds against the workspace copy.
3. `scripts/generate.mjs`: runs `pbjs`/`pbts` from protobufjs-cli, then `scripts/fix-imports.mjs` (ESM imports, `long` wiring, faster Long conversions), then appends `revision` and `waVersion`.
4. Copies `WAProto.proto` to `packages/baileys/WAProto/WAProto.proto`.
5. `scripts/extract-data.mjs` (with the same source): refreshes the data sets in `data/` and prints `changed=` with the sets that changed. It also runs on its own: `pnpm --filter protococktail extract-data [-- --cellar <rev>] [--only wam,mex]`.

The live bootstrap script has only the modules WhatsApp Web needs at startup. It has the whole dictionary, AB prop table and WAM globals, but only some WAM events and enums and some GraphQL operations, and no media module. From the live client, WAM events and enums and MEX operations are therefore merged into the existing data (added and updated, never removed), and the media set is left as it is. A cellar bundle has every module and replaces all sets, which also drops entries WhatsApp removed.

Then check the result before opening a PR:

```bash
node scripts/breaking.mjs --against protococktail@latest   # needs the buf CLI
pnpm --filter protococktail test
pnpm --filter baileys test && pnpm api-gate
```

Modules in `modules.json` that the bundle does not have are skipped and listed (`missing=` in the output), and their types drop out of the schema, which `buf breaking` reports. The live client does not put every protobuf module in its bootstrap script, so a module can be missing only because it is lazy-loaded: check it in a cellar bundle before accepting the new major.

Known for the next update: from revision 1044822804 on, WA Web no longer has `LIDMigrationMapping` or `LIDMigrationMappingSyncPayload` (Baileys decodes the latter), and newer revisions rename or remove several other fields. Extracting 1057172481 gives 27 `buf breaking` findings against `1.1029496320.1`. `modules.json` lists `WAWebProtobufsAICommonDeprecated.pb` and `WAWebProtobufsAea.pb`, which newer revisions need; older revisions skip them.

`scripts/generate.mjs` replaces `packages/baileys/WAProto/GenerateStatics.sh`, and `scripts/fix-imports.mjs` replaces `WAProto/fix-imports.js`. Both old files remain as deprecated stubs.

## Release gate

Releases are published by `.github/workflows/proto-release.yml` when a `protococktail@<version>` tag is pushed. The publish job runs only after the gate job passes:

1. `scripts/check-version.mjs --tag <tag>`: the tag, the package version, `metadata.json`, the `WAProto.proto` header and the generated `index.js` all name the same revision, the version has the form `<major>.<revision>.<patch>`, and the Baileys copy of `WAProto.proto` is identical.
2. `scripts/breaking.mjs` runs `buf breaking` (PACKAGE rules) against the last published version. It fails on removed messages, enums, fields and enum values, renumbered or retyped fields, renamed fields and changed oneofs. Both files are rewritten as proto2 first, because the extracted schema has enums that do not start at zero, which strict proto3 rejects. When the major version goes up, findings are printed but do not fail the job.
3. This package's tests, the Baileys type check, build and full test suite, and the Baileys API gate (against the pinned baseline and against `baileys@latest`), all using the new schema.

`npm publish` then runs with provenance (`publishConfig.provenance`).

A Baileys release (`publish-release.yml`) refuses to publish unless the `protococktail` version in `packages/proto/package.json` is already on npm, and pins its dependency to `^<that version>`.

## License

MIT
