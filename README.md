# Memory of baileys-core before and after whatsapp-rust 0.9.0

Temporary measurement scripts, not part of the library. macOS, Node 24, python3, no install.

1. Build `20881cad0b` and `b168c55edc`, each in its own checkout: `BAILEYS_CORE_SKIP_PREBUILT=1 pnpm install --frozen-lockfile && pnpm --filter baileys-core build && pnpm build`
2. `./setup.sh <checkout of 20881cad0b> <checkout of b168c55edc>` copies both builds and writes 5,100 test messages
3. `./run.sh check`, then `./run.sh trace`, then `./run.sh memory`, then `./run.sh report`

Results are in `out/`.
