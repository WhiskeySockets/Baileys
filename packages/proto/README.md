# protococktail

The WhatsApp protobuf schema (`WAProto.proto`) and generated bindings with the API of [protobufjs](https://github.com/protobufjs/protobuf.js), as used by [Baileys](https://github.com/WhiskeySockets/Baileys). The schema is extracted from the WhatsApp Web client, and each release records which client revision it came from.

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
| `index.js`, `index.d.ts` | The `proto` namespace, `revision` and `waVersion` |
| `data/` | The data sets below, stored as JSON and exposed through typed Node.js modules |

The extracted `WAProto.proto` and `metadata.json` are in `packages/proto` at the matching `protococktail@<version>` Git tag. For runtime revision information, import `revision` and `waVersion` from `protococktail`.

## Other data from WhatsApp Web

Besides the schema, the package carries the other tables a WhatsApp Web client needs and that libraries otherwise copy by hand:

| Import | Exports | From (WA Web module) |
|---|---|---|
| `protococktail/binary` | `dictVersion`, `singleByteTokens`, `doubleByteTokens`: the WABinary token dictionaries | `WAWapDict` |
| `protococktail/abprops` | `props`: AB prop name to `{ code, type, default, internalDefault }` | `WAWebABPropsConfigs` |
| `protococktail/wam` | `events`, `globals`, `enums`: WAM (metrics) definitions with field ids and types | `WAWeb*WamEvent`, `WAWebWamGlobals`, `WAWebWamEnum*` |
| `protococktail/mex` | `operations`: GraphQL operation name to `{ id, kind, roots, variables }`, where `id` is the persisted query id a `w:mex` iq sends | `*.graphql` |
| `protococktail/media` | `hkdfInfo`: media type to the HKDF info string of its media keys | `WAMediaHkdfInfo` |

```js
import { operations } from 'protococktail/mex'
import { dictVersion } from 'protococktail/binary'

operations.WAWebMexCreateNewsletterJobMutation
// { id: '25149874324715067', kind: 'mutation', roots: ['xwa2_newsletter_create'] }
```

Each set is also available as JSON (`protococktail/data/<set>.json`) for other languages. In the source checkout, `data/sources.json` records, per set, the revision it was last updated from (`revision`), where from (`source`), and the last revision it was extracted from in full (`fullRevision`). The sets can be newer than the schema: the schema moves only through the release gate below, while a data set is refreshed whenever its modules are found.

The modules are parsed with acorn and their literals read from the syntax tree (`scripts/wa-web/static-eval.mjs`). Nothing downloaded is executed.

The types of these exports are the stable API. Their contents follow WhatsApp Web: entries appear, change and go away between revisions, and that alone is not a breaking change of this package.

Baileys re-exports `proto` from this package, both from its root and from `baileys/WAProto/index.js`.

## Generated code

`index.js` is `scripts/runtime.js` followed by a compact list of the fields of every message and enum. The runtime has one implementation of `encode`, `decode`, `fromObject`, `toObject` and `toJSON` for all messages, where protobufjs-cli would write a copy for every message. All classes and enums exist from the start, as ordinary properties. Only the tables a message needs for encoding, decoding and converting are built when it is first used.

- **Same behavior as protobufjs-cli's code.** `test/pbjs-parity.test.mjs` generates that code from the schema in the checkout and compares the two for every message: the kind and attributes of every property, classes and defaults, every field, random objects, values of the wrong type, and damaged or hostile bytes. It does the same for a made-up schema with every kind of field, also those WhatsApp does not use yet, so it needs no change for a new revision. `PARITY_SEED=<n> PARITY_ROUNDS=<n>` tries more inputs. `test/runtime.test.mjs` covers the runtime itself.
- **Do not edit `index.js`.** Change `scripts/runtime.js` or `scripts/codegen.mjs` and run `pnpm --filter protococktail generate`. A test fails when `index.js` is not what the generator writes.
- **`HOT_TYPES` in `scripts/codegen.mjs`** lists the messages that get encode, decode and conversion code of their own because nearly all traffic goes through them, or because apps often convert them. Adding or removing one changes speed and file size, never results. When a new schema no longer has a name in this list, the tests print a warning (GitHub shows it on the pull request) and pass: remove the name.
- **The generator stops at a kind of field it has no code for** and names the field: `required` fields, groups, explicit defaults and extensions. None of these can appear in the proto3 schema here. Should that change, add the kind to the runtime and to the made-up schema of the parity test.
- protobufjs is still a dependency: the runtime uses its `Reader`, `Writer` and utilities, and `index.d.ts` its types.
- **A `Reader` or `Writer` with methods of its own** (a subclass, or an instance with replaced methods) gets every field through those methods, as with protobufjs-cli's code. That path is slower. Anything else is read and written by the runtime directly.
- Nested messages are encoded and decoded inside the runtime. Replacing `encode` or `decode` on a class affects calls to that class only, not messages that contain it.

## Versioning

Versions are `<major>.<revision>.<patch>`:

- `<revision>` is the WhatsApp Web client revision the schema was extracted from (the third number of the WA Web version `2.3000.<revision>`).
- `<patch>` counts changes to protococktail itself on the same revision, such as a field number corrected by hand or a packaging change. A patch keeps the types and the fields it can read. It may correct how a field is written, so that WhatsApp accepts it: `3.1060740457.1` writes `ImageMessage.scanLengths` and seven other number lists unpacked, because WhatsApp Web drops a message where they are packed.
- `<major>` goes up only when WhatsApp removes, renames or rewrites something and Baileys no longer type-checks against the new schema. Additions never raise it: Baileys must not keep its own copy of a WhatsApp enum that has to list every value. A major release may drop types and change things drastically.

Within a major, nothing is dropped: a top-level message or enum that is missing from a new revision keeps its last known definition, marked `/// Not in WhatsApp Web since revision <n>.`. The live client leaves lazy-loaded modules out, and WhatsApp deletes types that published Baileys releases still decode, so dropping them would break existing users on a caret update. A major bump removes those kept types.

Baileys depends on `protococktail` with a caret range (`^<major>.<revision>.<patch>`), so Baileys users get newer revisions without a Baileys release. That is why every release goes through the gate below.

Publish only from `master`, after the update PR is merged. The version on npm has to be the version in `master`'s `packages/proto`, because that is what every Baileys PR builds and tests against. `2.1057788672.0` was published from the unmerged update PR. Group history merged into Baileys afterwards, tested against the older workspace copy, and failed against `2.1057788672.0` because WhatsApp had renamed `MessageHistoryMetadata.oldestMessageTimestamp` to `oldestMessageTimestampInWindow`. Under the rule above that revision is `3.1057788672.0`.

`2.1029496320.0` carries the same schema and data as `1.1029496320.1`. It went to a new major because it removed three subpath exports (`./WAProto.proto`, `./metadata.json`, `./data/sources.json`). Under the rule above that would have been a patch; the 2.x line stays, and Baileys from 7.1.1 on depends on `^2`. Get `WAProto.proto`, `metadata.json`, and `data/sources.json` from the release tag.

## Updating to a new revision

```bash
# from the repo root
pnpm --filter protococktail run update                           # live web.whatsapp.com
pnpm --filter protococktail run update -- --cellar 1057172481    # a stored cellar bundle (dir or revision)
```

`update` runs, in order:

1. `scripts/extract.mjs` reads the `internalSpec` definitions from the modules in `scripts/modules.json`. `scripts/extract-data.mjs` extracts the five data sets from the same revision and prints which sets changed. Fields WhatsApp marks required are written without a label (proto3 implicit presence), as in every earlier release.
2. Writes `metadata.json`, regenerates the bindings, and runs `buf breaking` against the previous `WAProto.proto`. A new revision gets `<major>.<revision>.0` and a same-revision schema or data change increments the patch. `buf breaking` findings are printed but do not change the major. The major goes up only when the Baileys type check in `scripts/gate.sh` fails, and then `scripts/bump-major.mjs` sets `<major + 1>.<revision>.0`. Baileys keeps depending on `^<major>` until a Baileys patch adapts to the change and moves to the new major; in the monorepo that adaptation goes in the same update PR, because Baileys builds against the workspace copy.
3. `scripts/generate.mjs`: writes `index.js` with `scripts/codegen.mjs` and `index.d.ts` with `pbjs`/`pbts` from protobufjs-cli, then appends `revision` and `waVersion` (see [Generated code](#generated-code)).

The data extractor also runs on its own with `pnpm --filter protococktail extract-data -- --cellar <rev> --only wam,mex`.

The live bootstrap script has only the modules WhatsApp Web needs at startup. It has the whole dictionary, AB prop table and WAM globals, but only some WAM events and enums and some GraphQL operations, and no media module. From the live client, WAM events and enums and MEX operations are therefore merged into the existing data (added and updated, never removed), and the media set is left as it is. A cellar bundle has every module and replaces all sets, which also drops entries WhatsApp removed.

Then check the result before opening a PR:

```bash
node scripts/breaking.mjs --against protococktail@latest   # needs the buf CLI
packages/proto/scripts/gate.sh                             # from the repo root
```

Modules in `modules.json` that the bundle does not have are skipped and listed (`missing=` in the output). The live client does not put every protobuf module in its bootstrap script, so a module can be missing only because it is lazy-loaded. Either way its top-level types are kept from the previous schema (`kept=` in the output) until the next major.

A field can use a type from a module that is not in `modules.json`, which happens when WhatsApp adds or splits a module. The extraction then fails and names the field and the module. Add the module to `modules.json` and run the update again. When two modules define the same message, list the newer one second: the later definition is used. `WAWebProtobufsCert.pb` follows `WACert.pb` for that reason.

## Automatic updates

`.github/workflows/update-proto.yml` runs every day, with no agent involved:

1. `pnpm --filter protococktail run update` against the live client. (`run` matters: without it pnpm runs its own dependency `update`.) If the schema and data come from two revisions during a rollout, it tries again.
2. `scripts/gate.sh` runs the protococktail tests, the Baileys type check, build and test suite against the new schema.
3. If the Baileys type check fails, `scripts/bump-major.mjs` moves to a new major. Otherwise the version stays on the current major, even when a test fails. The PR lists the failing steps, and Baileys has to be adapted in that PR.
4. Either way the workflow only opens the update PR, with `PERSONAL_TOKEN` so the full CI runs on it. Nothing is published from the PR branch.
5. Nothing merges on its own: anyone who can push to the update branch could slip a change into an automatically merged PR. A maintainer reviews the diff and merges it once CI passes (the usual required reviews apply). If CI fails, fix Baileys in the same PR first.
6. The merge changes `packages/proto/package.json` on `master`, and `.github/workflows/tag-proto.yml` tags `protococktail@<version>` on that commit, which publishes.

Run it by hand from the Actions tab with `dry-run` to see the result without a PR or a release.

## Release gate

Releases are published by `.github/workflows/proto-release.yml` when a `protococktail@<version>` tag is pushed on a commit that is on `master`. Any other tag fails. The publish job runs only after the gate job passes:

1. `scripts/check-version.mjs`: the package version, `metadata.json`, the `WAProto.proto` header and the generated `index.js` all name the same revision, the version has the form `<major>.<revision>.<patch>`, and a tag, if there is one, matches the version.
2. `scripts/breaking.mjs` runs `buf breaking` (PACKAGE rules) against the last published version and prints what it finds: removed messages, enums, fields and enum values, renumbered or retyped fields, renamed fields and changed oneofs. Both files are rewritten as proto2 first, because the extracted schema has enums that do not start at zero, which strict proto3 rejects. The findings are reported, not enforced.
3. `scripts/gate.sh`: this package's tests, the Baileys type check, build and full test suite, all using the new schema. This decides. The Baileys API gate is left out: Baileys re-exports `proto`, so every new revision changes that surface.

A version that is already on npm is skipped. Otherwise `npm publish` runs with provenance (`publishConfig.provenance`).

A Baileys release (`publish-release.yml`) refuses to publish unless the `protococktail` version in `packages/proto/package.json` is already on npm, and pins its dependency to `^<that version>`.

## License

MIT. Parts of the runtime follow protobuf.js, which is under the BSD 3-Clause license included at the top of `index.js` and `scripts/runtime.js` (and in `LICENSE-protobufjs`).
