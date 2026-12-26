import * as core from "../pkg/baileys_core.js";
import type {
	ProtocolAddress,
	SenderKeyDistributionMessage,
	SenderKeyName,
	SignalStorage,
} from "../pkg/baileys_core.js";
import { guarded } from "./guard.js";

type Record = Uint8Array | null | undefined;

/**
 * The host's store around synchronous core calls. The record is loaded before
 * the call and written after it, so the core never waits inside WASM, where a
 * throw or a panic would leave the promise pending for good.
 */
class SenderKeyStorage {
	readonly #host: SignalStorage;
	#loaded: Record;
	#written: Uint8Array | undefined;
	#last: Promise<unknown> = Promise.resolve();

	/** What the core sees. */
	readonly view: SignalStorage;

	constructor(host: SignalStorage) {
		this.#host = host;
		this.view = {
			get legacySenderKeyWrites() {
				return host.legacySenderKeyWrites;
			},
			loadSenderKey: () => this.#written ?? this.#loaded,
			storeSenderKey: (_id, record) => {
				this.#written = record;
			},
		};
	}

	/** One call at a time: two that start from the same record would use the same message key. */
	run<T>(id: () => string, call: () => T): Promise<T> {
		const result = this.#last.then(() => this.#run(id(), call));
		this.#last = result.catch(() => {});
		return result;
	}

	async #run<T>(id: string, call: () => T): Promise<T> {
		try {
			this.#loaded = await this.#host.loadSenderKey(id);
			const result = guarded(call);
			// The core changed the record: it is stored before the caller gets anything.
			if (this.#written) await this.#host.storeSenderKey(id, this.#written);
			return result;
		} finally {
			this.#loaded = undefined;
			this.#written = undefined;
		}
	}
}

/** The core reads the bytes only after waiting for the store, and the caller may use the buffer again before that. */
const copyOf = (bytes: Uint8Array): Uint8Array => {
	const copy = new Uint8Array(bytes.length);
	copy.set(bytes);
	return copy;
};

/** Encrypts and decrypts with one sender's key for a group. */
export interface GroupCipher {
	encrypt(plaintext: Uint8Array): Promise<Uint8Array>;
	/** Ciphertext and its pre-encryption distribution from the same sender record. */
	encryptWithDistribution?(plaintext: Uint8Array): Promise<[Uint8Array, Uint8Array]>;
	decrypt(ciphertext: Uint8Array): Promise<Uint8Array>;
	free(): void;
	[Symbol.dispose](): void;
}

// The type comes from the interface: private fields in it would refuse every other implementation.
export const GroupCipher: {
	new (storage: SignalStorage, group_id: string, sender: ProtocolAddress): GroupCipher;
	readonly prototype: GroupCipher;
} = class GroupCipher {
	readonly #storage: SenderKeyStorage;
	readonly #cipher: core.GroupCipher;
	readonly #id: string;

	constructor(storage: SignalStorage, groupId: string, sender: ProtocolAddress) {
		this.#storage = new SenderKeyStorage(storage);
		this.#cipher = new core.GroupCipher(this.#storage.view, groupId, sender);
		const name = new core.SenderKeyName(groupId, sender);
		this.#id = name.toString();
		name.free();
	}

	async encrypt(plaintext: Uint8Array): Promise<Uint8Array> {
		const bytes = copyOf(plaintext);
		return this.#storage.run(() => this.#id, () => this.#cipher.encrypt(bytes));
	}

	async encryptWithDistribution(plaintext: Uint8Array): Promise<[Uint8Array, Uint8Array]> {
		const bytes = copyOf(plaintext);
		return this.#storage.run(() => this.#id, () => this.#cipher.encryptWithDistribution(bytes));
	}

	async decrypt(ciphertext: Uint8Array): Promise<Uint8Array> {
		const bytes = copyOf(ciphertext);
		return this.#storage.run(() => this.#id, () => this.#cipher.decrypt(bytes));
	}

	free(): void {
		this.#cipher.free();
	}

	[Symbol.dispose](): void {
		this.free();
	}
};

/** The ID of the record, also when the caller gave the object or a subclass a `toString()` of its own. */
const idOf = (name: SenderKeyName): string => core.SenderKeyName.prototype.toString.call(name);

/** Creates our sender key for a group and stores the ones other members send. */
export interface GroupSessionBuilder {
	create(sender_key_name: SenderKeyName): Promise<SenderKeyDistributionMessage>;
	process(sender_key_name: SenderKeyName, skdm: SenderKeyDistributionMessage): Promise<void>;
	free(): void;
	[Symbol.dispose](): void;
}

export const GroupSessionBuilder: {
	new (storage: SignalStorage): GroupSessionBuilder;
	readonly prototype: GroupSessionBuilder;
} = class GroupSessionBuilder {
	readonly #storage: SenderKeyStorage;
	readonly #builder: core.GroupSessionBuilder;

	constructor(storage: SignalStorage) {
		this.#storage = new SenderKeyStorage(storage);
		this.#builder = new core.GroupSessionBuilder(this.#storage.view);
	}

	create(name: SenderKeyName): Promise<SenderKeyDistributionMessage> {
		return this.#storage.run(() => idOf(name), () => this.#builder.create(name));
	}

	process(name: SenderKeyName, message: SenderKeyDistributionMessage): Promise<void> {
		return this.#storage.run(() => idOf(name), () => this.#builder.process(name, message));
	}

	free(): void {
		this.#builder.free();
	}

	[Symbol.dispose](): void {
		this.free();
	}
};
