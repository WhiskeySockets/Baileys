These files are read over the network by older Baileys releases (`fetchLatestBaileysVersion()`):

- `baileys-version.json`: Baileys 6.x
- `index.ts` (line 7): Baileys 7.0.x and 7.1.0

They are not part of the build. `packages/baileys/scripts/update-version.ts` keeps them in sync with `packages/baileys/src/Defaults/baileys-version.json`. Do not move or delete them.
