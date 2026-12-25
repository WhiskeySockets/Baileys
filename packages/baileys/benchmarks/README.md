# Benchmarks

They show whether a change makes Baileys do more work, use more memory or block the event loop for longer. Everything runs on one machine, without the internet, and with the same input every time.

The **Benchmarks** workflow builds each pull request and its base, measures both in the same job and writes a table. To open it, click _Details_ next to the check **Compare with the base**, then _Summary_. A worse result never fails the job. It fails only if a case breaks or a number is missing. If only documentation changed, nothing is measured.

## Read the result

| Result                     | What it is                                                                                         | Marked 🔺                                            |
| -------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Instructions               | What the processor has to do, counted by valgrind. It includes JavaScript, WebAssembly and crypto. | more than 3% above the base                          |
| Allocated                  | All memory that was requested, also what was freed again                                           | more than 3% above the base                          |
| Store calls                | Reads and writes of the key store                                                                  | any increase                                         |
| Longest block              | The longest time that the event loop could do nothing else                                         | more than 25% above the base, in all 8 pairs of runs |
| Memory per idle connection | What one more open connection keeps in memory                                                      | more than 3% above the base                          |
| npm package                | The size of the download                                                                           | more than 1% above the base                          |

All of these except the longest block are nearly the same in every run (within 1%), so a mark means that something changed. V8 doesn't optimize the JavaScript while it counts. A change that only helps V8 optimize better does not show there.

The longest block is a time. Other work on the machine can change it a lot, and a small increase without a mark says nothing. Look at it if you change where long work gives way to other work, because the other results don't show that.

Work that waits for a disk or for WhatsApp is not measured.

If a result is worse, look for new work per message, per device or per connection. If the cost is worth it, say so in the pull request.

## Run them

You need Node 22 or newer. Build your change, and the version to compare it with in a second folder:

```bash
pnpm install && pnpm build
git worktree add ../baileys-base origin/master
(cd ../baileys-base && pnpm install && pnpm build)
pnpm --filter baileys bench --base "$PWD/../baileys-base/packages/baileys"
```

Instructions are only counted on Linux and need `valgrind`. The other results work everywhere.

If you changed anything in `packages/core`, also run `pnpm build:core` in both folders before `pnpm build`. Otherwise both use the published version of the core, and your change is not measured. [AGENTS.md](../../../AGENTS.md) lists the tools this needs.

## Add a case

Add it to `cases.mjs`. Keep it offline, with fixed input, and let it take a few milliseconds. It must fail when the result is wrong.
