# Auth-state migration matrix

Users upgrading Baileys must keep their session: no relogin, no broken chats. This directory holds the tooling that checks that for every release a user can be upgrading from. It gates every release.

There are three parts:

1. **Fixtures.** `generate-fixtures.mjs` builds, with an old release's own code, the auth state of two synthetic parties (Alice and Bob) and saves it under `src/__tests__/fixtures/migration/<version>/`.
2. **Matrix tests.** `src/__tests__/Migration/migration-matrix.test.ts` opens every fixture with the current build and checks that nothing was lost. It runs as part of `corepack pnpm test`.
3. **Rollback check.** `check-rollback.mjs` lets the current build use and rewrite each 7.x fixture, then opens the result with the old release again. It needs the old packages at run time, so it is a script and not a jest test.

## What a fixture contains

Each party has, written by that release's `useMultiFileAuthState`:

- creds from `initAuthCreds`, plus a `migrationProbe` field Baileys does not know about;
- three pre-keys and the signed pre-key (one of Bob's pre-keys is consumed by Alice's first message);
- a 1:1 session in both directions with ratchet history: a pkmsg, several messages each way, and one message Bob skipped, so his session holds a skipped message key;
- a group sender key for each side (sender and receiver state) and `sender-key-memory`;
- an app-state sync key whose id contains `+` and `/`, and a `regular_high` LTHash version with one patch applied;
- on releases that have them: `lid-mapping`, `device-list`, `tctoken` (with the `__index` record from 7.0.0-rc10 on) and `identity-key`.

6.x has no LID support, so 6.x fixtures address each other by phone number. 7.x fixtures address by LID, as WhatsApp does today.

`manifest.json` records:

- the release, the libsignal it ran with, and the record types its `SignalDataTypeMap` declares;
- the exact ids of every record each party wrote;
- the pending ciphertexts the other side has not decrypted yet, with their plaintexts;
- one pending app-state patch per party, with the LTHash and version it must produce;
- `limitations`: scenario steps the release itself could not perform. For example, 7.0.0-rc.4 to 7.0.2 cannot decrypt a group message that arrives after a newer one, so their fixtures have no skipped sender message key.

The generator decrypts each fixture again with the same release before it finishes (the self check). If the old release cannot read its own fixture, generation fails. So a matrix failure is always a migration problem, never a bad fixture.

Fixtures are synthetic: the phone numbers are in the 555-01XX range reserved for fiction, the LIDs and the group id are made up, and every key is generated on the spot. Never put real auth state here.

## What the matrix checks

For every fixture, every Signal repository implementation, and two ways of opening the state (in place with `useMultiFileAuthState`, and after `migrateAuthState` into `useSqliteAuthState`), it checks that:

- `saveCreds` writes back every creds field, including unknown ones;
- the store lists exactly the records the old release wrote, per type;
- every pending 1:1 and group ciphertext decrypts;
- the 1:1 conversation continues in both directions on the old session (any `pkmsg` fails the check);
- the group continues in both directions on the stored sender keys, without a new distribution message;
- the pending app-state patch decodes with the stored key, and the LTHash and version match;
- on LID fixtures, phone numbers resolve to the stored LID sessions;
- `device-list` and `tctoken` records are still readable;
- on 6.x fixtures, the phone-number session keeps working once the contact's LID becomes known.

Bugs that already shipped are listed in `src/__tests__/Migration/known-issues.ts`. Each one turns its cases into `it.failing`: the run stays green while the bug is open, and goes red when it is fixed so the entry is removed with the fix. Never add an entry to make a new regression pass.

## Running it

All commands run from `packages/baileys`. Pick any scratch directory for the old releases; all releases take about 600 MB.

```sh
# 1. install the old releases (npm, --ignore-scripts, one prefix per version)
node scripts/migration/install-versions.mjs --scratch ../../.migration-scratch

# 2. the matrix (also part of `corepack pnpm test`)
node --experimental-vm-modules node_modules/jest/bin/jest.js src/__tests__/Migration

# 3. the rollback check needs the current build
corepack pnpm build
node scripts/migration/check-rollback.mjs --scratch ../../.migration-scratch
```

Step 2 needs only the committed fixtures, not the old releases.

To regenerate fixtures, all of them or a few:

```sh
node scripts/migration/generate-fixtures.mjs --scratch ../../.migration-scratch
node scripts/migration/generate-fixtures.mjs --scratch ../../.migration-scratch --versions 7.0.1,7.0.2
```

Keys are random, so regenerating rewrites every file. Only regenerate a version when its scenario changes, and commit the whole directory.

## Adding a release

When a new version is published:

1. Add it to `ALL_VERSIONS` in `versions.mjs`.
2. Install it, generate its fixture, run the matrix and the rollback check.
3. Commit the fixture.

## Adding a Signal repository implementation

Add it to `SIGNAL_REPOSITORIES` in `src/__tests__/Migration/signal-repositories.ts`. Its factory has the same signature as `SocketConfig['makeSignalRepository']`. Every case then runs against it too. `MIGRATION_SIGNAL_REPOSITORY=name` limits a run to one implementation.

To run the rollback check with another implementation on the current side, pass `--signal-repository <module>`. The module must export `makeLibSignalRepository`.

## Notes

- Old releases are data. `install-versions.mjs` never runs their install scripts. Their code runs only when the generator or the rollback check imports them.
- Up to 7.0.0-rc13, `libsignal` is a git dependency on `whiskeysockets/libsignal-node`, so a fresh install gets today's HEAD of that repo (6.0.1, commit 64345d0 when these fixtures were generated), not the commit users got at the time. The manifest records what was used.
- 6.17.16 pulls in a git-hosted eslint config and many dev packages; its install takes the longest (about 15 minutes on a cold cache).
- No published release ships `useSqliteAuthState`, so every fixture is multi-file. The SQLite path is covered by migrating each fixture into SQLite with the current build.
