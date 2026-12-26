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

/** Synchronous, like the binding. The store commits before publishing the result. */
export const advanceSessionChain: typeof core.advanceSessionChain = (...args) =>
	guarded(() => core.advanceSessionChain(...args));
