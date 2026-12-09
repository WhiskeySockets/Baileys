# Call tester

A local page for testing baileys-voip calls against real phones and WhatsApp apps. It ships with the package as the `baileys-voip-tester` command.

```sh
npx -p baileys-voip -p node-datachannel baileys-voip-tester   # http://127.0.0.1:7480
npx -p baileys-voip -p node-datachannel baileys-voip-tester --port 7480 --data ~/.baileys-voip-tester
```

In this repository, build the package first, then run it with `pnpm --filter baileys-voip tester`. The build copies `page.html` and `page.js` next to `dist/tester/server.js` (see `scripts/copy-tester.mjs`). The checklist logic is covered by `test/tester-checklist.test.ts`, which runs with the package's `pnpm test`.

The tester needs `node-datachannel` installed next to the package, because it carries the call media. Video is encoded in the browser with WebCodecs, so use a recent Chrome or Edge.

## Using it

1. Open http://127.0.0.1:7480. Scan the QR code with the phone whose account Baileys should use (WhatsApp > Settings > Linked devices > Link a device), or enter its number and use a pairing code. The link is saved in `<data>/auth`, so you do this once.
2. Press **Turn on sound** to hear the other side.
3. Use the call controls, or work through the test matrix. Add a row for each 1:1 counterpart (number, platform, who calls, voice or video) or for a group call (two or more people, optionally tied to a WhatsApp group). Open the row's checklist and record Pass, Fail or Skip for each step.

Steps marked Baileys have a button that does them on this side. The rest are instructions for you on the other device. Where Baileys can measure the result (ringing, connected, sound in, video in, upgrade requests, the other side's orientation, group participants joining and leaving), the page shows it live. The measurement only counts for a call that the row's own step button started, so start calls from the checklist. Some steps stay locked until the step they depend on passes.

Results are saved to `<data>/results.json`, and **Export results** downloads the same file. The Baileys socket log goes to `<data>/baileys.log`. Set `BAILEYS_LOG_LEVEL` to change its level (default `trace`, so bug reports carry every stanza). At `trace` the log holds phone numbers, JIDs and stanza payloads, so check it before you share it.

Baileys sends a tone or this page's microphone. For video it sends a drawn test pattern, this page's camera, or your screen while sharing.

## Known behavior

- **Screen share is a group-call feature.** The engine only has a screen-share signal in group video calls. In a 1:1 call the page sends the screen as Baileys' ordinary video instead, and only after Baileys has agreed. Earlier versions swapped the screen in as camera video before asking, so a refused share still replaced the camera.
- **There is no "switch to voice" signal.** WhatsApp keeps a call a video call while either side's video is on. The downgrade step stops Baileys' video, asks you to turn the camera off on the other device, and passes once neither side sends video.
- **Group calls go active from the roster.** The engine never marks a group or call-link call connected. `Call` reports `CallStatus.Active` once the roster shows another participant connected, and media can arrive before that. The group checklist checks the roster: its join step passes once as many participants as the row lists are connected.
