# Benchmarks

They show what a change to Baileys costs or saves: work, memory, SQL calls and time. Everything runs on one machine, without the internet, against a small WhatsApp server of its own and with the same input every time.

The **Benchmarks** workflow measures each pull request and writes the result into one comment there. Every later run updates that comment. If only documentation changed, nothing is measured.

## Read the comment

The first line counts cases. One case can have many numbers, on Node and on Bun: instructions, time, memory, SQL.

- **Better** and **worse** mean that all changes of the case go that way. **Mixed** has both, for example fewer SQL reads for more instructions.
- **Unchanged** means that no change could be told from the noise. If that is so for every case, the line says _no measurable change_.
- **Not compared** is a new case that the base can't run yet.
- **Incomplete** means that a job or a case failed, or that numbers are missing. The comment names them. What is missing can be better or worse.
- If the size of an npm package changed, the largest change is there too.

The table has only what changed. Each case is one row with its largest change, and _Also changed_ has the largest one of every other kind. Cases that are worse or mixed come first. In both groups, SQL is above memory, instructions and time, because apps feel it most. A `~` marks times, which are less certain. So a time only stands for its case if it changed at least twice as much as every other number. If many cases changed, the largest are visible and the others are folded.

Below the table are the commits that were compared. While a new run is going, the comment still shows the last one, so look at the commit. _Full report_ opens the run with all numbers, the noise and the messages of cases that failed.

A pull request runs its own code in these jobs, so one with bad intentions can fake its own numbers.

## What is compared

The pull request is merged into the newest commit of its base branch, and compared with that commit alone. Both are built and measured in the same job, so the report shows what this one pull request changes. It names both commits.

If the base has moved on, measure again with _Re-run all jobs_ on the run of the pull request.

## Read the full report

The base is measured twice as often as the pull request. How far its own runs are apart is the **noise**, shown as `±`. Every change beyond it is listed under _Worse_ or _Better_, from 0.1% on. So one report can have both, and a gain never hides a loss. The sizes of the npm packages have a list of their own.

A change is beyond the noise if every run of the pull request is above all runs of the base, or every one below, and if it is larger than the difference between the two halves of the runs of the base. A single run of the base may be off, because a busy machine can slow one down. Then the gap to the others has to be at least half as wide as they are apart. Two such runs can still hide a change, and one in the pull request can hide a gain.

Calls repeat exactly, so a single one more or less is listed. If only some runs have it, a timer was the reason, and only the full table shows it.

No entry doesn't mean that nothing changed, only that it could not be told from the noise. `±` in the full table is the largest distance of a run of the base from the middle of them all. A change much smaller than that can't be found. Numbers that differ by more than 10% between runs of the same code are marked as _noisy_.

It is the summary of the run: use the link in the comment, or _Details_ next to the check **Compare with the base** and then _Summary_.

A worse result never fails the job. It fails if a case breaks with the change or if numbers are missing. A case that can't run on the base, for example because it needs something new, is named but not compared.

| Result                    | What it is                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Instructions              | What the processor has to do, counted by valgrind: JavaScript, WebAssembly and crypto                               |
| Instructions, first run   | The same for the first run, which also loads code                                                                   |
| System calls              | What the operating system is asked for, for example to lock, read and write files                                   |
| Allocated                 | Memory that the engine requested for objects and buffers, also what was freed again                                 |
| Store calls               | Reads and writes of a key store in memory                                                                           |
| SQL reads, writes, other  | Statements of `useSqliteAuthState`. _Other_ are those that begin and end transactions, and settings                 |
| Commits and pages written | What reached the database, read from SQLite's write-ahead log. A statement outside of a transaction is a commit too |
| CPU time                  | Time of the processor, with the compiler of the runtime at work as in an app                                        |
| CPU time, warm-up         | What the first 8 runs take together, until the compiler has settled                                                 |
| Duration                  | Time until the work is done, for example until the app has all messages                                             |
| Longest block             | The longest time that the event loop could do nothing else                                                          |
| Checkpoint                | Time of the processor to copy what one run wrote from SQLite's log into the database. Not in the other times        |
| Process memory            | What the operating system gives to a process with 200 connections                                                   |
| In use, per connection    | What one connection keeps after a garbage collection                                                                |
| Size                      | The download of each npm package                                                                                    |

- **Instructions and allocated bytes** repeat well, but the engines don't optimize the JavaScript while they are counted. A change that only helps the compiler shows in the CPU time instead.
- **Instructions are not everything.** They leave out the work of the operating system. SQLite locks its file for every statement outside a transaction, so look at the system calls and the CPU time next to them.
- **Where the engine puts things in memory** also changes the instructions a little, and anything moves them, even the name of a folder. So every process has its own seed and some extra objects, and this luck is a part of the noise.
- **Times** depend on what else the machine does, so they have the most noise. The versions take turns, and the fastest of 4 runs after the warm-up counts. A change can make the warm-up longer and every later run shorter, or the other way round, so both are shown.
- **SQLite cases** use a file on the disk, as an app does. Those that load keys open the file again before each run. By itself, SQLite does a checkpoint after every 1000 pages, so it would fall into some runs only, and a change of the pages would move it to others. While times are measured, each run starts with an empty log and has no checkpoint in it. The checkpoint after it is measured on its own. An app does fewer, and a page that was written several times in between is copied once, so there it costs less. While calls are counted there are none, so that no page is missed.
- **Process memory** is measured without asking for a garbage collection, as in an app. The peak is taken while 4000 messages arrive at 200 connections. Only _in use_ collects garbage first, from the benchmark and not from the library.
- **Bun** runs the same cases. Its instructions are counted without its compiler, which would do other work in every run. Crypto and whole connections are left out there: WebAssembly would run without a compiler too, which no app does. Bun doesn't tell what it allocates.

If a result is worse, look for new work per message, per device or per connection. If the cost is worth it, say so in the pull request.

## Run them

You need Node 22 or newer and `openssl`. Build your change, and the version to compare it with in a second folder:

```bash
pnpm install && pnpm build
git worktree add ../baileys-base origin/master
(cd ../baileys-base && pnpm install && pnpm build)
pnpm --filter baileys bench --base "$PWD/../baileys-base/packages/baileys"
```

This takes a while. `--part calls` counts only the calls, which takes about a minute and doesn't depend on the machine. The other parts are `work`, `time`, `memory` and `size`. `--runtime bun` uses Bun, `--cases sqlite` measures the cases with that in their name, and `--samples 2` measures less often.

Instructions are only counted on Linux and need `valgrind`. The other results work everywhere.

If you changed anything in `packages/core`, also run `pnpm build:core` in both folders before `pnpm build`. Otherwise both use the published version of the core, and your change is not measured. [AGENTS.md](../../../AGENTS.md) lists the tools this needs.

## How the comment is made

`benchmarks.yml` runs code from forks, so it can only read, and it has no secrets. It saves its numbers as artifacts. When it is done, `benchmark-comment.yml` starts on the default branch with a token that can write comments. It runs nothing of the pull request, and treats the artifacts as hostile: `comment.mjs` lets only numbers and narrow names through. GitHub tells it which pull request has the measured commit as its newest one. If there is none, it writes nothing.

`parts.mjs` lists the jobs. The comment uses the list and the metrics of the default branch, so a pull request that changes them can get an incomplete comment until it is merged. Its summary is right.

## Add a case

Add it to `cases.mjs`, `store-cases.mjs` for the key stores or `socket-cases.mjs` for whole connections. Keep it offline, with fixed input, and let it take a few milliseconds. It must fail when the result is wrong. Its name looks like `group: what it does`, with only letters, digits, spaces and `,()+-`, because the comment refuses others.
