# Benchmarks

They show whether a change makes Baileys slower, heavier or more likely to block the event loop. Everything runs offline and with the same input every time. The **Benchmarks** workflow runs them on each pull request and only reports: a worse result never fails a pull request.

## Run them

You need Node 22 or newer and a build:

```bash
pnpm install && pnpm build
pnpm --filter baileys bench
```

To compare your change with another version, build that version in a second folder:

```bash
git worktree add ../baileys-base origin/master
(cd ../baileys-base && pnpm install && pnpm build)
pnpm --filter baileys bench:compare --base "$PWD/../baileys-base/packages/baileys"
```

If you changed the Rust code in `packages/core`, also run `pnpm build:core` in both folders before `pnpm build`. Otherwise both use the published version of the core, and your change is not measured. [AGENTS.md](../../../AGENTS.md) lists the tools this needs.

Close other programs first. Your own machine is noisier than the comparison in CI.

## Read the result

**CPU time** (`cpu.mjs`) comes from CodSpeed, which comments on the pull request. It counts the work of the processor in a simulation, so the numbers hardly change between runs. It leaves out time spent in the operating system, such as disk and network access.

**Memory, event loop and package size** (`compare.mjs`) is a table in the summary of the job. To open it, click *Details* next to the check, then *Summary*. It measures your change and its base on the same machine, in turns.

- `memory per idle connection`: what one more open connection keeps in memory.
- `block: …`: the longest time that the event loop could do nothing else during that work. While it is blocked, no other connection, timer or request in the process moves on, so this matters more than the total time.
- `npm package …`: the size of the download.

A row is marked 🔺 only if it is clearly worse in every round. A small change without a mark is noise.

If a result is worse:

1. Run the job again. If the mark is gone, it was noise.
2. Look for new work per message, per device or per connection, and for long loops that never let the event loop continue. `mapYielding` in `src/Utils` helps with those.
3. If the cost is worth it, say so in the pull request.

## Add a case

Add it to `cases.mjs`. Keep it offline, with fixed input, and let it take a few milliseconds. `prepare` makes new input for every run and is not measured, and `run` must throw when the result is wrong.
