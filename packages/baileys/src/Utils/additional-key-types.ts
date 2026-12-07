import type { AdditionalSignalDataTypeMap, SignalDataTypeMap, SignalKeyStore } from '../Types'

/** Every key type Baileys stores: `SignalDataTypeMap` plus `AdditionalSignalDataTypeMap` */
export type StoredDataTypeMap = SignalDataTypeMap & AdditionalSignalDataTypeMap

type Awaitable<T> = T | Promise<T>

/** A {@link SignalKeyStore} typed for every key type Baileys stores */
export type StoredKeyStore = {
	get<T extends keyof StoredDataTypeMap>(type: T, ids: string[]): Awaitable<{ [id: string]: StoredDataTypeMap[T] }>
	set(data: { [T in keyof StoredDataTypeMap]?: { [id: string]: StoredDataTypeMap[T] | null } }): Awaitable<void>
	list?<T extends keyof StoredDataTypeMap>(type: T): AsyncIterable<readonly [id: string, value: StoredDataTypeMap[T]]>
	listIds?<T extends keyof StoredDataTypeMap>(type: T): AsyncIterable<string>
}

/**
 * The same store, typed to accept `AdditionalSignalDataTypeMap` types. Key stores
 * take any type name at runtime; only the 7.x types leave these out.
 */
export const withAdditionalKeyTypes = (keys: SignalKeyStore) => keys as unknown as StoredKeyStore
