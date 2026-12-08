# Call tester

One page for testing baileys-voip calls against real phones and WhatsApp apps. Dev-only and not published.

```sh
pnpm --filter baileys-voip tester            # http://127.0.0.1:7480
pnpm --filter baileys-voip tester -- --port 7480 --data ~/.baileys-voip-tester
pnpm --filter baileys-voip tester:test
pnpm --filter baileys-voip tester:typecheck
```

1. Open http://127.0.0.1:7480. Scan the QR with the phone whose account Baileys should use (WhatsApp > Settings > Linked devices > Link a device), or enter its number and use the pairing code instead. The link is saved in `<data>/auth`, so you only do this once.
2. Press **Turn on sound** to hear the other side.
3. Use the call controls, or work through the test matrix: add a row for each device you test, open its checklist, and record Pass, Fail or Skip for each step. Steps marked Baileys have a button that does them on this side. The other steps are instructions for you on the other device. Where Baileys can measure the result (ringing, connected, sound in, video in, ended), the page shows it live.

Results are saved to `<data>/results.json`. **Export results** downloads the same data.

Baileys sends either a tone or this page's microphone. For video it sends a drawn test pattern or this page's camera, or your screen while sharing. Video is encoded in the browser with WebCodecs, so use a recent Chrome or Edge. The Baileys socket log goes to `<data>/baileys.log`.
