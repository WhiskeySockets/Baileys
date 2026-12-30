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

const isUint8Bytes = (value: unknown): value is Uint8Array =>
	value instanceof Uint8Array ||
	(ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === "[object Uint8Array]");

type StepArguments = Parameters<typeof core.advanceSession>;
type StepResult = ReturnType<typeof core.advanceSession>;

/**
 * Internal to libsignal. Advances one session under the caller's lock. The caller checks the peer
 * identity, tries the newest session first, and saves the updated row before
 * releasing the output.
 *
 * Keys and counters describe the root, our sending chain and one receiving
 * chain. The other receiving ratchets prevent mistaking an earlier chain for
 * a new one. Without skipped keys only the next message can succeed.
 *
 * To send in a session that waits for a pre-key reply, its base key follows the
 * keys. Our registration id, the signed pre-key id and the one-time pre-key id
 * (-1 without one) follow the counters.
 *
 * With the receiving chain's skipped keys, the fourth result is the consumed
 * counter or the seeds before the opened message, in order. A single string
 * describes a failed candidate. Undefined or a throw leaves the original row
 * to the complete snapshot operation.
 * @internal
 */
export function advanceSession(
	sending: boolean,
	localIdentity: Uint8Array,
	peerIdentity: Uint8Array,
	keys: readonly string[],
	counters: readonly number[],
	older: readonly string[],
	payload: Uint8Array,
): Exclude<StepResult, [string]>;
export function advanceSession(...args: StepArguments): StepResult;
export function advanceSession(...args: StepArguments): StepResult {
	const [, localIdentity, peerIdentity, keys, counters, older, payload] = args;
	// The binding would throw after it copied the earlier arguments, and never free them.
	// Accept only Uint8Array and Buffer (including cross-realm) so other typed arrays fall back to the snapshot path.
	const complete =
		isUint8Bytes(localIdentity) &&
		isUint8Bytes(peerIdentity) &&
		isUint8Bytes(payload) &&
		Array.isArray(keys) &&
		Array.isArray(counters) &&
		Array.isArray(older);
	return complete ? guarded(() => core.advanceSession(...args)) : undefined;
}
