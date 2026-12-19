type Awaitable<T> = T | Promise<T>;

export interface WasaRootSecretEntry {
  id: string;
  /** 32-byte WASA root secret. */
  secret: Uint8Array;
  epoch: string;
  status: number;
}

export interface WasaRootSecretRecord {
  botJid: string;
  entries: WasaRootSecretEntry[];
  updatedAtMs: number;
}

export interface CanonicalTokenRecord {
  accessToken: string;
  fbid?: string;
  obtainedAtMs: number;
}

export interface MuseDataTypeMap {
  'wasa-root-secret': WasaRootSecretRecord;
  'canonical-token': CanonicalTokenRecord;
}

export type MuseDataType = keyof MuseDataTypeMap;

export type MuseDataSet = {
  [T in MuseDataType]?: { [id: string]: MuseDataTypeMap[T] | null };
};

export interface MuseKeyStore {
  get<T extends MuseDataType>(
    type: T,
    ids: string[],
  ): Awaitable<{ [id: string]: MuseDataTypeMap[T] }>;
  set(data: MuseDataSet): Awaitable<void>;
  clear?(): Awaitable<void>;
}

export function createMemoryMuseKeyStore(): MuseKeyStore {
  const buckets = new Map<MuseDataType, Map<string, MuseDataTypeMap[MuseDataType]>>();

  return {
    get<T extends MuseDataType>(
      type: T,
      ids: string[],
    ): { [id: string]: MuseDataTypeMap[T] } {
      const bucket = buckets.get(type);
      const result = Object.create(null) as { [id: string]: MuseDataTypeMap[T] };
      if (!bucket) {
        return result;
      }
      for (const id of ids) {
        const value = bucket.get(id);
        if (value !== undefined) {
          result[id] = value as MuseDataTypeMap[T];
        }
      }
      return result;
    },

    set(data: MuseDataSet): void {
      for (const type of Object.keys(data) as MuseDataType[]) {
        const entries = data[type];
        if (!entries) {
          continue;
        }
        let bucket = buckets.get(type);
        if (!bucket) {
          bucket = new Map();
          buckets.set(type, bucket);
        }
        for (const [id, value] of Object.entries(entries)) {
          if (value === null || value === undefined) {
            bucket.delete(id);
          } else {
            bucket.set(id, value);
          }
        }
      }
    },

    clear(): void {
      buckets.clear();
    },
  };
}
