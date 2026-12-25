Scripts for time, instruction counts, app state and start-up of two core builds. `lib.mjs` expects the built checkouts in `~/Developer/wt/core09-before` and `~/Developer/wt/core09-after`. First: `node fixture.mjs before 20100`.

- Instructions: `python3 count.py out/count.jsonl 5 node,bun simd,nosimd`, app state: the same with `appcount.mjs` as last argument
- New sessions, time: `python3 rounds.py out/prekey.jsonl speed.mjs 24 node simd native,legacy prekey`, all operations: without `prekey`
- Start-up: `python3 rounds.py out/startup.jsonl startup.mjs 24 node,bun simd,nosimd native`
- Table with noise limit: `python3 table.py out/<file>.jsonl`

`ci-cases` is a copy of the benchmark cases from the branch `ci/benchmarks`.
