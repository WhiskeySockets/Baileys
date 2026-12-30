# Public API gate

`check.mjs` fails when the package about to be published takes away anything that a
baseline release gave consumers. The default baseline is the published `baileys@7.3.0`,
set in `config.json`.

The gate checks the **tarball** (what `pnpm pack` produces, which is what users install), not
the source tree. Additions are always allowed. Removals and narrowing are not.

```bash
# from packages/baileys (or: pnpm --filter baileys api-gate)
node scripts/api-gate/check.mjs                    # clean build + pack, then check
node scripts/api-gate/check.mjs --candidate x.tgz  # check an existing tarball
node scripts/api-gate/check.mjs --baseline baileys@latest
node scripts/api-gate/self-test.mjs                # seeds known breaks, asserts the gate sees them
```

Exit code: `0` pass, `1` at least one `breaking` finding, `2` the gate itself failed.
`--json report.json` writes everything. On GitHub Actions a summary is appended to
`$GITHUB_STEP_SUMMARY`.

Requirements: Node 20+, `npm` and `tar` on `PATH`, network access to the npm registry (to
fetch the baseline and to install both tarballs' dependencies), and the workspace's
`typescript` devDependency. Nothing else is installed into the repo. The scratch directory
defaults to `packages/baileys/node_modules/.cache/api-gate`. Use `--work-dir` to move it.

## How it works

1. **Baseline.** `npm pack <baseline>` (cached), then `npm install --ignore-scripts` into a
   private project dir. The installed copy is renamed to `baileys-api-gate-baseline` in its
   `package.json`, because TypeScript merges two packages with the same `name@version` (a
   develop build usually still has the version of the last release), which would make the type
   check compare the baseline with itself.
2. **Candidate.** `lib/` is deleted, then `pnpm pack` runs, which builds through `prepack`. A
   stale `lib/` would hide deleted modules. The tarball is installed the same way as the
   baseline. Both installs also get the workspace's `@types/node` and `@types/ws` versions.
   The candidate's `workspace:` dependencies (`protococktail`, `libsignal`,
   `baileys-core`) are packed from the workspace, and the baseline is installed
   with the same tarballs. Both sides depend on them with caret ranges, so a consumer of either
   release gets the same versions, and holding them equal keeps a newer `protococktail` on npm
   (published from the nightly update PR before it is merged) from showing up as a Baileys break.
   When the baseline's range does not accept the workspace version (a new major), npm installs
   the version the baseline asks for under it, and the differences are reported.
3. **Checks** (below), then `config.json` → `accepted` is applied, then the report is printed.

## What each check covers

| check          | how                                                                                                                                                                                                                                         | catches                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tarball`      | `tar -tzf` on both tarballs                                                                                                                                                                                                                 | any file path in the baseline tarball missing from the new one (`lib/**`, `WAProto/**`, maps, `engine-requirements.js`, ...)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `package-json` | the manifests inside the tarballs                                                                                                                                                                                                           | changed `main` / `types` / `typings` / `type` / `module` / `browser` / `bin`; an `exports` map being added or changed; `engines` narrowed (`>=X` ranges are compared numerically, anything else must be byte-identical); new required peer dependencies, or a peer that stopped being optional. Warnings: changed peer ranges, new or changed `preinstall` / `install` / `postinstall` / `prepare`, changed `engine-requirements.js`                                                                                                                                                                                                                                                                                                                                                     |
| `runtime`      | every `lib/**/*.js` and `WAProto/index.js` the baseline shipped, plus `import 'baileys'` itself, imported in **its own fresh Node process** (so ESM cycle/TDZ behaviour matches a consumer who deep-imports that file first), on both sides | a module that is missing or throws on import; every export name and its kind (`function` / `class` / `object` / `array` / primitive), walked recursively through plain objects, arrays (first 64 items), function/class statics and prototype members. Primitive leaves are compared **by value**, so enum members (`DisconnectReason.loggedOut = 401`, reverse mappings too), `proto.*` enum values, `Browsers.*`, `DEFAULT_CONNECTION_CONFIG.*`, `WA_DEFAULT_EPHEMERAL` and so on must not change or disappear. `proto` message classes are walked too, so a protobuf message, nested type, static (`encode`, `decode`, ...) or prototype field default that goes missing is reported. Removing a class member that the baseline `.d.ts` marked `private`/`protected` is a **warning** |
| `socket`       | `makeWASocket()` with fresh `initAuthCreds()`, an in-memory key store and a silent logger, pointed at a TCP listener on `127.0.0.1` that never answers the WebSocket upgrade (no network)                                                   | every member name of the returned socket, plus the members of `sock.ev` and `sock.ws`, with their `typeof`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `types`        | see below                                                                                                                                                                                                                                   | see below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

### The type check

`types.mjs` uses the TypeScript compiler API.

1. It enumerates every export of every baseline `.d.ts` module (100 modules, about 17.8k
   symbols including the whole `proto` namespace), recursing into namespaces.
2. It writes `consumer.mts` into the work dir. The file imports every module twice: from the
   baseline as `baileys-old/...`, and from the candidate as `baileys/...`, using the same
   deep-import specifier a user writes, resolved with `moduleResolution: nodenext`. Every
   following line states one thing that must still hold.
3. It type-checks that file once (about 5 s) and maps each diagnostic back to its line, which
   is its check.

The checks are:

- **Existence.** Every exported value is still a value (`typeof N.x`). Every exported type,
  interface, class or enum is still a type, and it still accepts the baseline's number of type
  arguments. This covers every module, not only the root, because users deep-import.
- **Removed members.** `Exclude<keyof Old, keyof New>` is evaluated for every object-like
  exported type (interfaces, object aliases, class instances, all `proto.I*` interfaces and
  `proto.*` classes) and every object-like exported value (static members, constant objects).
  It is also evaluated for the members of every enum.
- **Exported values and functions.** `typeof New.x` must be assignable to `typeof Old.x`. Under
  `strictFunctionTypes` this fails when a parameter is narrowed (the new function no longer
  accepts what the old one did), when a new required parameter is added, or when the return
  type changes incompatibly. For example, `getNextPreKeysNode` returning `{ allocUpdate,
commitUpdate }` instead of `{ update }` fails here. This applies to `makeWASocket` and every
  `make*Socket` too, so it covers `UserFacingSocketConfig` and the returned socket.
- **Inputs and outputs** (`config.json`). For **input** types (`UserFacingSocketConfig`,
  `SocketConfig`, `AuthenticationState`, `SignalKeyStore`, `AnyMessageContent`, ...),
  `Old → New` assignability must hold: a value written for the baseline must still be accepted. This
  also runs per property, for example `UserFacingSocketConfig["connectTimeoutMs"]`. For
  **output** types (`WASocket`, `GroupsSocket`, `NewsletterSocket`, `BaileysEventMap`,
  `ConnectionState`), `New → Old` must hold per member, for example
  `WASocket["sendMessage"]`. Narrowing a socket method's parameter, or changing a member's
  type, is reported against that exact member.
- **Every other exported type** is checked in both directions. A failure is a **warning**,
  because without knowing whether users construct or receive the type, the gate cannot tell
  whether adding a required field or a union member is breaking. `--strict-types` turns these
  warnings into failures. To make one of them hard, add the type to `inputTypes` or
  `outputTypes`.

Two copies of a class with `private`/`protected` members never compare as assignable, because
TypeScript treats private members nominally. Because of that, any type that merely mentions
such a class (the socket config mentions `LIDMappingStore`) would fail. So before comparing, the
gate copies both packages' `.d.ts` files with private, protected and `#private` class members
removed. Consumers cannot use those members anyway.

### What the type check does not catch

- **Behaviour.** The gate compares shapes, not semantics. A function that keeps its signature
  but does something different passes.
- **Widened inputs and narrowed outputs** in a type that is not in `inputTypes`/`outputTypes`
  are only warnings (see above).
- **Generic types** are instantiated with `any` for every type parameter, so changes that only
  show up for specific type arguments are missed. Changed constraints show up only if `any`
  stops satisfying them.
- **Overloads.** The whole overload set is compared through assignability, so one dropped
  overload can be masked by a remaining overload that is broader.
- **Optional to required in a deep property, and `readonly` changes.** These show up only where
  they make assignability fail in the checked direction.
- **Type-level differences that do not affect assignability.** Examples: a renamed type
  parameter, JSDoc and `@deprecated` tags, changes inside `any`-typed positions. The
  baseline's own `any`s, for instance in parts of the event payloads, hide everything beneath
  them.
- **Consumer compiler settings.** The check uses the workspace's TypeScript version (5.9),
  `strict`, `skipLibCheck` and `nodenext`. It does not detect declarations that need a newer
  TypeScript than a consumer has, or that only break under `moduleResolution: node10`,
  `exactOptionalPropertyTypes` or with `skipLibCheck: false`.
- **Protected members.** Removing one of these breaks consumers who subclass, and the gate does
  not see it, because private and protected members are stripped. The runtime check still
  reports removed prototype methods as warnings.
- **CommonJS consumers** (`require('baileys')`). The package is ESM-only on both sides.

### What the runtime checks do not catch

- **Arity and behaviour.** The runtime checks see that `sock.messageMutex.mutex` is still a
  function, but not that its signature changed. The type check catches that.
- **Values computed at call time**, the contents of class instances (loggers, caches), anything
  past depth 12, and array items past index 64.
- **Socket members created after the connection opens.** The socket never connects, so only
  members that exist right after `makeWASocket()` are compared.

## Accepting a difference

Every finding has a stable `id`. Add an entry to `config.json` → `accepted` to turn a matching
finding into `accepted`, which does not fail the gate. `id` is a glob: `*` matches anything.
`check` and `kind` are optional filters. `message` is an optional regular expression the
finding's message must match. Use it when the id is broad, such as `<root>:makeWASocket`, so
the entry accepts one cause of the break and a different break on the same id still fails.
Always write a `reason`.

```json
{
	"check": "runtime",
	"kind": "value-changed",
	"id": "*:DEFAULT_CONNECTION_CONFIG.version[*]",
	"reason": "WA Web version, bumped by the update-version workflow"
}
```

To move the baseline to a new release, change `baseline`. Run with
`--baseline baileys@latest` as well, otherwise something added in 7.3.1 and removed in 7.3.2
passes against 7.3.0. The workflow does both.

## Files

- `check.mjs`: orchestration, tarball / package.json / runtime / socket checks, report.
- `types.mjs`: declaration stripping, consumer generation, type check.
- `dump-module.mjs`: child process, dumps one module's runtime surface.
- `dump-socket.mjs`: child process, builds an offline socket and dumps its members.
- `self-test.mjs`: applies known breaks to a copy of the baseline, then asserts each is
  reported and that the unmodified baseline passes against itself.
- `config.json`: baseline, input and output types, accepted differences.
