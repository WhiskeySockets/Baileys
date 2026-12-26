# libsignal

Signal Protocol sessions and sender keys for Node.js. The ratchet, the key
agreement and the signatures run in
[`baileys-core`](../core), the Rust and WebAssembly core of
Baileys. This package gives it a small async API over a store you provide.

Version 7 replaces libsignal-node 6.x (`libsignal` on npm up to 6.0.1). The API
is new; the session storage format is not. Sessions are written in the same
JSON shape 6.x writes, so a store can move from 6.x to 7.x and back.

```bash
npm install libsignal
```

Node.js 20 or newer. ESM and CommonJS builds are included, with types.

## How it works

Every operation does the same four things:

1. Locks the rows it needs (through your store's `transaction`, if it has one).
2. Reads them: our identity, the peer's session and identity, and for a prekey
   message the one-time and signed pre-keys it names.
3. Runs the protocol in the core on that snapshot. Nothing is written while it
   runs.
4. Passes everything that changed to `store.commit` in one call.

If any step fails, nothing is written. A store that commits atomically never
holds half of a ratchet step.

## Example

```ts
import { createAddress, decrypt, encrypt, processPreKeyBundle } from 'libsignal'

const bob = createAddress('bob', 1)

// Start a session from Bob's published keys.
await processPreKeyBundle(aliceStore, bob, bobBundle)

// The first messages are prekey messages until Bob replies.
const message = await encrypt(aliceStore, bob, new TextEncoder().encode('hi'))
// message.type === 'pkmsg'

// On Bob's side:
const plaintext = await decrypt(bobStore, createAddress('alice', 1), message)
```

Group messages use sender keys:

```ts
import { groupDecrypt, groupEncrypt, processSenderKeyDistribution } from 'libsignal'

const { ciphertext, senderKeyDistributionMessage } = await groupEncrypt(store, groupId, me, plaintext)
// Send senderKeyDistributionMessage to members that do not have it yet,
// over their 1:1 sessions. Each member then runs:
await processSenderKeyDistribution(memberStore, groupId, me, senderKeyDistributionMessage)
const plaintext = await groupDecrypt(memberStore, groupId, me, ciphertext)
```

## The store

All byte values are `Uint8Array`. Row ids for sessions and identities are the
address string, `name.deviceId` (see `addressToString`). Every method may
return a value or a promise.

```ts
type SessionStore = {
	getLocalIdentity(): LocalIdentity // { identityKeyPair: { public, private }, registrationId }
	loadSession(address: string): StoredSession | null | undefined
	loadIdentity(address: string): Uint8Array | null | undefined
	loadPreKey(id: number): KeyPair | null | undefined
	loadSignedPreKey(id: number): { keyPair: KeyPair; signature: Uint8Array } | null | undefined
	commit(writes: SignalWrites): void
	transaction?<T>(records: RecordRef[], work: () => Promise<T>): Promise<T>
	isTrustedIdentity?(address: string, identityKey: Uint8Array, direction: 'sending' | 'receiving'): boolean
}

type SenderKeyStore = {
	loadSenderKey(id: string): Uint8Array | null | undefined
	commit(writes: SignalWrites): void
	transaction?<T>(records: RecordRef[], work: () => Promise<T>): Promise<T>
}

type SignalWrites = {
	sessions?: { [address: string]: StoredSession | null } // null deletes the row
	identities?: { [address: string]: Uint8Array }
	preKeys?: { [id: string]: null } // a consumed one-time pre-key
	senderKeys?: { [id: string]: Uint8Array }
}
```

- `commit` receives everything one operation changed. Write it atomically if
  your storage can. If it throws, the operation throws the same error.
- `transaction` receives the rows the operation touches (`session` and
  `identity` for the address, or the `sender-key` id) so you can lock them,
  across processes if needed. Without it, operations on the same row are
  queued inside the current process only.
- `isTrustedIdentity` is asked when an operation would record a new or changed
  identity key for a peer. Return `false` to refuse; the operation throws
  `UntrustedIdentityError` and writes nothing. Without it, keys are trusted on
  first use, and a changed key replaces the old one and starts a new session.

## API

Main entry, `libsignal`:

| Function | Description |
|---|---|
| `encrypt(store, address, plaintext, options?)` | `{ type: 'pkmsg' \| 'msg', ciphertext }` |
| `decrypt(store, address, { type, ciphertext }, options?)` | plaintext |
| `processPreKeyBundle(store, address, bundle, options?)` | starts an outgoing session |
| `hasSession(store, address)` | whether a session that can send exists |
| `deleteSession(store, address \| addresses)` | deletes session rows in one commit |
| `createSenderKeyDistribution(store, groupId, sender, options?)` | our distribution message, creating our sender key if needed |
| `processSenderKeyDistribution(store, groupId, sender, message, options?)` | stores a member's sender key |
| `groupEncrypt(store, groupId, sender, plaintext, options?)` | `{ ciphertext, senderKeyDistributionMessage }` |
| `groupDecrypt(store, groupId, sender, ciphertext, options?)` | plaintext |
| `senderKeyId(groupId, sender)` | the id a sender key is stored under |
| `createAddress`, `addressToString`, `parseAddress` | addresses are plain `{ name, deviceId }` values |
| `generateIdentityKeyPair`, `generateRegistrationId`, `generatePreKey`, `generateSignedPreKey` | key generation |
| `SignalError`, `UntrustedIdentityError`, `isSignalError` | errors |

`options` is `{ sessionFormat?, senderKeyFormat?, onSenderKeyReplaced?, logger? }`. Both formats
default to `'legacy'` (see below). `logger` is pino-compatible and receives a
warning when a stored session cannot be read and is treated as absent.
`onSenderKeyReplaced` is called when our own sender key cannot be read and
a new one takes its place. Send the new distribution message to every member then.

`libsignal/crypto`: `aesCbcEncrypt`, `aesCbcDecrypt` (AES-256-CBC, PKCS#7),
`hmacSha256`, `verifyMac`, `sha512`, `hkdf` (HKDF-SHA256), `deriveSecrets`
(HKDF split into 32-byte chunks). These use `node:crypto`.

`libsignal/curve`: `generateKeyPair`, `getPublicKey`, `calculateAgreement`
(X25519), `calculateSignature`, `verifySignature` (XEdDSA). These run in the
core. Public keys come out as 33 bytes with the `0x05` type byte; inputs accept
that or the raw 32 bytes. `verifySignature` returns a boolean.

`libsignal/session-format`: the codec between the 6.x JSON session shape and
the core's typed model (`toTypedRecord`, `fromTypedRecord`, `toStoredSession`),
plus `isLegacySessionRecord`, `hasOpenSession` and related helpers, for hosts
that inspect or move stored rows outside an operation.

## Errors

Every error from an operation is a `SignalError` with a stable `code`, except
errors your store throws, which pass through unchanged. The message keeps the
core's text for logs; branch on `code`.

| Code | Meaning |
|---|---|
| `UNTRUSTED_IDENTITY` | `isTrustedIdentity` returned false (`UntrustedIdentityError`, with `address` and `identityKey`) |
| `NO_SESSION` | no session to encrypt with, no session matching the message, or no sender key for the group |
| `INVALID_MESSAGE` | malformed message, bad MAC, or too far ahead |
| `DUPLICATE_MESSAGE` | the message key was already used: a replay |
| `MISSING_PRE_KEY` | a prekey message names a pre-key the store does not have |
| `INVALID_KEY` | a key or signature with the wrong length or format |
| `INVALID_BUNDLE` | a malformed pre-key bundle or one whose signature does not verify |
| `INVALID_SESSION` | a stored session that cannot be read |
| `LEGACY_SESSION_IMPORT_LIMIT` | a 6.x session holds more skipped message keys than the core imports |
| `LEGACY_FORMAT_UNREPRESENTABLE` | the updated session cannot be written in the 6.x shape |
| `SENDER_KEY_ERROR`, `PROTOCOL_ERROR` | anything else |

## Storage format and 6.x compatibility

Sessions are written in the libsignal-node 6.x JSON shape by default
(`sessionFormat: 'legacy'`), the object 6.x's `SessionRecord.serialize()`
returns. 6.0.1 loads such a record with `SessionRecord.deserialize()` and
continues the session, and 7.x reads records 6.x wrote. The test suite runs
both directions: messages between a 6.0.1 party and a 7.x party, and one party
switching library between messages on the same stored rows.

`sessionFormat: 'native'` writes the core's own record bytes instead. Reads
accept both formats in either mode, so a store can hold a mix. Sender keys
follow `senderKeyFormat` the same way.

Identities and pre-keys are plain bytes and key pairs; 6.x did not define how
they were stored, so there is nothing to convert.

## Migrating from 6.x

| 6.x | 7.x |
|---|---|
| `new SessionBuilder(storage, addr).initOutgoing(device)` | `processPreKeyBundle(store, address, bundle)` |
| `new SessionCipher(storage, addr).encrypt(buffer)` returning `{ type: 3 \| 1, body }` | `encrypt(store, address, bytes)` returning `{ type: 'pkmsg' \| 'msg', ciphertext }` |
| `cipher.decryptPreKeyWhisperMessage(body)` | `decrypt(store, address, { type: 'pkmsg', ciphertext })` |
| `cipher.decryptWhisperMessage(body)` | `decrypt(store, address, { type: 'msg', ciphertext })` |
| `cipher.hasOpenSession()` | `hasSession(store, address)` |
| `cipher.closeOpenSession()` | `deleteSession(store, address)` (deletes the row; 6.x kept it as a closed session) |
| `new ProtocolAddress(id, deviceId)`, `.toString()` | `createAddress(name, deviceId)`, `addressToString(address)` |
| `SessionRecord.deserialize(data)` / `record.serialize()` | not needed: the store holds the JSON row as is |
| `storage.loadSession` / `storeSession` (a `SessionRecord`) | `store.loadSession` / `commit({ sessions })` (the JSON row or bytes) |
| `storage.getOurIdentity()`, `getOurRegistrationId()` | `store.getLocalIdentity()` |
| `storage.loadPreKey(id)`, `removePreKey(id)` | `store.loadPreKey(id)`, `commit({ preKeys: { [id]: null } })` |
| `storage.loadSignedPreKey(id)` (`{ privKey, pubKey }`) | `store.loadSignedPreKey(id)` (`{ keyPair, signature }`) |
| `storage.isTrustedIdentity(id, key)` | `store.isTrustedIdentity(address, key, direction)` (optional) |
| key pairs `{ pubKey, privKey }` as `Buffer` | `{ public, private }` as `Uint8Array` |
| `keyhelper.generateIdentityKeyPair()` etc. | `generateIdentityKeyPair()` etc. from `libsignal` |
| `crypto.encrypt` / `decrypt` / `calculateMAC` / `hash` / `deriveSecrets` / `verifyMAC` | `aesCbcEncrypt` / `aesCbcDecrypt` / `hmacSha256` / `sha512` / `deriveSecrets` / `verifyMac` from `libsignal/crypto` |
| `curve.generateKeyPair` / `calculateAgreement` / `calculateSignature` / `verifySignature` | same names from `libsignal/curve` |
| `curve.getPublicFromPrivateKey` | `getPublicKey` from `libsignal/curve` |
| `SessionError`, `MessageCounterError`, `PreKeyError`, `UntrustedIdentityKeyError` | `SignalError` with `code` `NO_SESSION`, `DUPLICATE_MESSAGE`, `MISSING_PRE_KEY`; `UntrustedIdentityError` |
| (none) | group messages: `groupEncrypt`, `groupDecrypt`, sender-key distribution |

Behavior that differs from 6.x:

- A pre-key bundle's signed pre-key signature is verified. 6.x skipped the
  check.
- When a peer's identity key changes, the session built on the old key is
  deleted, and the next prekey message from the peer starts a new one. Without
  `isTrustedIdentity` the new key is accepted.
- A replayed message fails with `DUPLICATE_MESSAGE` for both message types.
  6.x reported it as `MessageCounterError` for prekey messages and as a generic
  `SessionError` for whisper messages.
- Operations do not log to the console.

### Removed

- The 6.x classes and their module paths: `SessionCipher`, `SessionBuilder`,
  `SessionRecord`, `ProtocolAddress`, and every `libsignal/src/*` path
  (`crypto`, `curve`, `keyhelper`, `protocol_address`, `session_builder`,
  `session_cipher`, `session_record`, `errors`, `numeric_fingerprint`,
  `base_key_type`, `chain_type`, `queue_job`, `protobufs`,
  `WhisperTextProtocol`).
- `FingerprintGenerator` (`numeric_fingerprint`).
- The `protobufjs` and `curve25519-js` dependencies.

## License

MIT. This is a new implementation on the MIT-licensed core; it does not contain
code from libsignal-node, which is GPL-3.0.
