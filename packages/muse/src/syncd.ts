import type { WasaRootSecretEntry, WasaRootSecretRecord } from './store.js';

interface ProtoField {
  fieldNumber: number;
  wireType: number;
  varint?: bigint;
  bytes?: Uint8Array;
}

const SYNC_ACTION_DATA_INDEX_FIELD = 1;
const SYNC_ACTION_DATA_VALUE_FIELD = 2;
const SYNC_ACTION_VALUE_WASA_ROOT_SECRET_FIELD = 89;
const WASA_ACTION_ENTRIES_FIELD = 1;
const WASA_ENTRY_ID_FIELD = 1;
const WASA_ENTRY_SECRET_FIELD = 2;
const WASA_ENTRY_EPOCH_FIELD = 3;
const WASA_ENTRY_STATUS_FIELD = 4;

const utf8Decoder = new TextDecoder('utf-8');

function readVarint(buf: Uint8Array, startOffset: number): { value: bigint; nextOffset: number } {
  let result = 0n;
  let shift = 0n;
  let offset = startOffset;

  while (offset < buf.length) {
    const byte = buf[offset];
    if (byte === undefined) {
      throw new Error('Unexpected end of buffer while reading varint');
    }
    offset += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: offset };
    }
    shift += 7n;
    if (shift > 70n) {
      throw new Error('Malformed protobuf varint');
    }
  }

  throw new Error('Truncated protobuf varint');
}

function parseProtoFields(buf: Uint8Array): ProtoField[] {
  const fields: ProtoField[] = [];
  let offset = 0;

  while (offset < buf.length) {
    const tag = readVarint(buf, offset);
    offset = tag.nextOffset;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 0x7n);

    if (wireType === 0) {
      const val = readVarint(buf, offset);
      offset = val.nextOffset;
      fields.push({ fieldNumber, wireType, varint: val.value });
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) {
        throw new Error('Truncated 64-bit protobuf field');
      }
      fields.push({ fieldNumber, wireType, bytes: buf.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 2) {
      const len = readVarint(buf, offset);
      offset = len.nextOffset;
      const byteLength = Number(len.value);
      if (byteLength < 0 || offset + byteLength > buf.length) {
        throw new Error('Truncated length-delimited protobuf field');
      }
      fields.push({ fieldNumber, wireType, bytes: buf.subarray(offset, offset + byteLength) });
      offset += byteLength;
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) {
        throw new Error('Truncated 32-bit protobuf field');
      }
      fields.push({ fieldNumber, wireType, bytes: buf.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
  }

  return fields;
}

function parseWasaEntry(bytes: Uint8Array): WasaRootSecretEntry | null {
  const fields = parseProtoFields(bytes);
  let id = '';
  let secret: Uint8Array | null = null;
  let epoch = '0';
  let status = 0;

  for (const field of fields) {
    if (field.fieldNumber === WASA_ENTRY_ID_FIELD && field.bytes) {
      id = utf8Decoder.decode(field.bytes);
    } else if (field.fieldNumber === WASA_ENTRY_SECRET_FIELD && field.bytes) {
      secret = new Uint8Array(field.bytes);
    } else if (field.fieldNumber === WASA_ENTRY_EPOCH_FIELD && field.varint !== undefined) {
      epoch = BigInt.asIntN(64, field.varint).toString();
    } else if (field.fieldNumber === WASA_ENTRY_STATUS_FIELD && field.varint !== undefined) {
      status = Number(field.varint);
    }
  }

  if (!id || !secret || secret.length !== 32) {
    return null;
  }

  return { id, secret, epoch, status };
}

/**
 * Extracts a `WasaRootSecretRecord` from raw `SyncActionData` protobuf bytes
 * (`SyncActionValue` field `89` -> `WasaRootSecretAction`).
 */
export function parseWasaRootSecretFromSyncActionData(
  bytes: Uint8Array,
): WasaRootSecretRecord | null {
  let outerFields: ProtoField[];
  try {
    outerFields = parseProtoFields(bytes);
  } catch {
    return null;
  }

  let indexField: ProtoField | undefined;
  let valueField: ProtoField | undefined;
  for (const field of outerFields) {
    if (field.fieldNumber === SYNC_ACTION_DATA_INDEX_FIELD && field.bytes) {
      indexField = field;
    } else if (field.fieldNumber === SYNC_ACTION_DATA_VALUE_FIELD && field.bytes) {
      valueField = field;
    }
  }
  if (!indexField?.bytes || !valueField?.bytes) {
    return null;
  }

  let indexParts: unknown;
  try {
    indexParts = JSON.parse(utf8Decoder.decode(indexField.bytes));
  } catch {
    return null;
  }
  if (!Array.isArray(indexParts) || indexParts[0] !== 'wasa_root_secret') {
    return null;
  }
  const botJid = typeof indexParts[1] === 'string' ? indexParts[1] : '';
  if (!botJid) {
    return null;
  }

  let valueFields: ProtoField[];
  try {
    valueFields = parseProtoFields(valueField.bytes);
  } catch {
    return null;
  }
  const actionField = valueFields.find(
    (field) => field.fieldNumber === SYNC_ACTION_VALUE_WASA_ROOT_SECRET_FIELD && field.bytes,
  );
  if (!actionField?.bytes) {
    return null;
  }

  let actionFields: ProtoField[];
  try {
    actionFields = parseProtoFields(actionField.bytes);
  } catch {
    return null;
  }

  const entries: WasaRootSecretEntry[] = [];
  for (const field of actionFields) {
    if (field.fieldNumber !== WASA_ACTION_ENTRIES_FIELD || !field.bytes) {
      continue;
    }
    const entry = parseWasaEntry(field.bytes);
    if (entry) {
      entries.push(entry);
    }
  }

  if (entries.length === 0) {
    return null;
  }

  return {
    botJid,
    entries,
    updatedAtMs: Date.now(),
  };
}
