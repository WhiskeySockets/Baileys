import * as core from "../pkg/baileys_core.js";
import type {
	BundleOutput,
	DecryptOutput,
	EncryptOutput,
	ProtocolAddress,
	SignalSnapshot,
	SnapshotBundle,
} from "../pkg/baileys_core.js";
import { guarded } from "./guard.js";

// The bindings are synchronous and throw. Async functions around them turn
// everything that can go wrong into a rejection.

export async function encryptWithSnapshot(
	snapshot: SignalSnapshot,
	address: ProtocolAddress,
	plaintext: Uint8Array,
): Promise<EncryptOutput> {
	return guarded(() => core.encryptWithSnapshot(snapshot, address, plaintext));
}

export async function decryptWhisperWithSnapshot(
	snapshot: SignalSnapshot,
	address: ProtocolAddress,
	ciphertext: Uint8Array,
): Promise<DecryptOutput> {
	return guarded(() => core.decryptWhisperWithSnapshot(snapshot, address, ciphertext));
}

export async function decryptPreKeyWithSnapshot(
	snapshot: SignalSnapshot,
	address: ProtocolAddress,
	ciphertext: Uint8Array,
): Promise<DecryptOutput> {
	return guarded(() => core.decryptPreKeyWithSnapshot(snapshot, address, ciphertext));
}

/**
 * Builds an outgoing session from a peer bundle. Like the other operations it
 * writes nothing: everything to store comes back in `changes`.
 */
export async function processBundleWithSnapshot(
	snapshot: SignalSnapshot,
	address: ProtocolAddress,
	bundle: SnapshotBundle,
): Promise<BundleOutput> {
	return guarded(() => core.processBundleWithSnapshot(snapshot, address, bundle));
}

/**
 * Advance one established v1 chain. The caller supplies the next message
 * index and canonical base64 keys and must persist the result before use.
 * Undefined leaves the message to the complete snapshot operation.
 */
export const advanceSessionChain: typeof core.advanceSessionChain = (...args) =>
	guarded(() => core.advanceSessionChain(...args));

/**
 * Open message zero from an unseen v1 ratchet. Chain names are canonical
 * base64, sender first and then receivers oldest to newest. Persist the
 * returned root, sender and receiver atomically before releasing plaintext.
 * Undefined requests the snapshot path. Protocol failures throw.
 */
export const receiveSessionRatchet: typeof core.receiveSessionRatchet = (...args) =>
	guarded(() => core.receiveSessionRatchet(...args));
