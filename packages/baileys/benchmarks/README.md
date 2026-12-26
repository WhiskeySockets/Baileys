# Benchmarks

They show what a change to Baileys costs or saves: work, memory, SQL calls and time. Everything runs on one machine, without the internet, against a small WhatsApp server of its own and with the same input every time.

The **Benchmarks** workflow measures each pull request. To open the report, click _Details_ next to the check **Compare with the base**, then _Summary_. If only documentation changed, nothing is measured.

## What is compared

The pull request is merged into the newest commit of its base branch, and compared with that commit alone. Both are built and measured in the same job, so the report shows what this one pull request changes. It names both commits.

If the base has moved on, measure again: use _Re-run all jobs_ on the run of the pull request. Maintainers can also start the workflow by hand with the number of a pull request. That doesn't work for forks, because a manual run shares its caches with the other workflows of the branch.

## Read the report

The base is measured twice as often as the pull request. How far its own runs are apart is the **noise**, shown as `±`. Every change beyond it is listed under _Worse_ or _Better_, however small. So one report can have both, and a gain never hides a loss.

A change is beyond the noise if at least 95% of all pairs of a run of the pull request and a run of the base agree on the direction, and if it is larger than the difference between the two halves of the runs of the base. For calls that are the same in every run of the base, any other number is a change.

No entry doesn't mean that nothing changed, only that it could not be told from the noise. Look at `±` in the full table to see how small a change the measurement could have found.

A worse result never fails the job. It fails if a case breaks with the change or if numbers are missing. A case that can't run on the base, for example because it needs something new, is named but not compared.

| Result                    | What it is                                                                                          |
| ------------------------- | --------------------------------------------------------------------------------------------------- |
| Instructions              | What the processor has to do, counted by valgrind: JavaScript, WebAssembly and crypto. Node only.   |
| Allocated                 | Memory that V8 requested for objects and buffers, also what was freed again. Node only.             |
| Store calls               | Reads and writes of a key store in memory                                                           |
| SQL reads, writes, other  | Statements of `useSqliteAuthState`. _Other_ are those that begin and end transactions, and settings |
| Commits and pages written | What reached the database, read from SQLite's write-ahead log                                       |
| CPU time                  | Time of the processor, with the compiler of the runtime at work as in an app                        |
| Duration                  | Time until the work is done, for example until the app has all messages                             |
| Longest block             | The longest time that the event loop could do nothing else                                          |
| Process memory            | What the operating system gives to a process with 200 connections                                   |
| In use, per connection    | What one connection keeps after a garbage collection                                                |
| Size                      | The download of each npm package                                                                    |

- **Instructions and allocated bytes** repeat well, but V8 doesn't optimize the JavaScript while it counts. A change that only helps V8 optimize better shows in the CPU time instead.
- **Times** depend on what else the machine does, so they have the most noise. The versions take turns, and the fastest of 5 rounds counts.
- **SQLite cases** use a file on the disk. SQLite's checkpoints are off while calls are counted, so that no page is missed.
- **Process memory** is measured without asking for a garbage collection, as in an app. The peak is taken while 4000 messages arrive at 200 connections. Only _in use_ collects garbage first, from the benchmark and not from the library.
- **Bun** runs the same cases. Its instructions are not counted, because its compiler does other work in every run.

If a result is worse, look for new work per message, per device or per connection. If the cost is worth it, say so in the pull request.

## Run them

You need Node 22 or newer and `openssl`. Build your change, and the version to compare it with in a second folder:

```bash
pnpm install && pnpm build
git worktree add ../baileys-base origin/master
(cd ../baileys-base && pnpm install && pnpm build)
pnpm --filter baileys bench --base "$PWD/../baileys-base/packages/baileys"
```

This takes a while. `--part calls` counts only the calls, which takes about a minute and doesn't depend on the machine. The other parts are `work`, `time`, `memory` and `size`. `--runtime bun` uses Bun, and `--samples 2` measures less often.

Instructions are only counted on Linux and need `valgrind`. The other results work everywhere.

If you changed anything in `packages/core`, also run `pnpm build:core` in both folders before `pnpm build`. Otherwise both use the published version of the core, and your change is not measured. [AGENTS.md](../../../AGENTS.md) lists the tools this needs.

## Add a case

Add it to `cases.mjs`, `store-cases.mjs` for the key stores or `socket-cases.mjs` for whole connections. Keep it offline, with fixed input, and let it take a few milliseconds. It must fail when the result is wrong.
