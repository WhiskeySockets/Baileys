/**
 * Dependency-free Argo decoder for WhatsApp MEX (`<result format="argo">`) replies.
 *
 * Under an Android identity (`Browsers.android(...)`), WhatsApp answers `w:mex`
 * queries with Argo binary payloads instead of JSON.
 *
 * Wire layout:
 *   header(1 byte) [user-flags(var-bitset)]
 *   block segment* (each = label length + bytes, bound in first-use order)
 *   core segment   (label length + bytes)
 *
 * WhatsApp writes the 7 Argo header flags directly in bits 0..6 of the header
 * byte (bit 7 is a continuation marker), rather than Argo's LSB-continuation
 * VarBitSet. As a result the common `0x04` header is `OUT_OF_BAND_FIELD_ERRORS`
 * (bit 2), not `SELF_DESCRIBING` (bit 1 = `0x02`).
 */

export type MexArgoErrorLocation = {
	line: number
	column: number
}

export type MexArgoError = {
	message: string
	locations: MexArgoErrorLocation[] | null
	path: (string | number)[] | null
	extensions: Record<string, unknown> | null
}

export type MexArgoResult = {
	data: unknown
	errors: MexArgoError[]
	/** whether the reply had the GraphQL `data` envelope; without it `data` is the bare decoded value */
	hasEnvelope: boolean
}

export type WireField = {
	readonly name: string
	readonly of: WireSchema
	readonly omittable: boolean
}

export type WireSchema =
	| { readonly type: 'STRING' }
	| { readonly type: 'BYTES' }
	| { readonly type: 'BOOLEAN' }
	| { readonly type: 'VARINT' }
	| { readonly type: 'FLOAT64' }
	| { readonly type: 'DESC' }
	| { readonly type: 'ERROR' }
	| { readonly type: 'PATH' }
	| { readonly type: 'EXTENSIONS' }
	| { readonly type: 'NULLABLE'; readonly of: WireSchema }
	| { readonly type: 'ARRAY'; readonly of: WireSchema }
	| { readonly type: 'RECORD'; readonly fields: readonly WireField[] }
	| { readonly type: 'BLOCK'; readonly of: WireSchema; readonly key: string; readonly dedupe: boolean }

type ArgoHeader = {
	inline: boolean
	selfDescribing: boolean
	outOfBandFieldErrors: boolean
	selfDescribingErrors: boolean
	nullTerminated: boolean
	dedupe: boolean
}

type Block = {
	reader: Reader
	dedupe: boolean
	seen: (string | Uint8Array)[]
}

type DecoderState = {
	header: ArgoHeader
	core: Reader
	blockSlices: Uint8Array[]
	nextBlockIdx: number
	blocks: Map<string, Block>
	errors: MexArgoError[]
	/** fields the server marked as failed, with or without error details */
	failedFields: number
	pathRoot: WireSchema | null
	totalBytes: number
}

const FLAG_INLINE_EVERYTHING = 0x01
const FLAG_SELF_DESCRIBING = 0x02
const FLAG_OUT_OF_BAND_FIELD_ERRORS = 0x04
const FLAG_SELF_DESCRIBING_ERRORS = 0x08
const FLAG_NULL_TERMINATED_STRINGS = 0x10
const FLAG_NO_DEDUPLICATION = 0x20
const FLAG_HAS_USER_FLAGS = 0x40
const FLAG_HEADER_CONTINUATION = 0x80

const LABEL_NON_NULL = 0
const LABEL_NULL = -1
const LABEL_ABSENT = -2
const LABEL_ERROR = -3
const BACKREF_BASE = -4

const DESC_NULL = -1
const DESC_FALSE = 0
const DESC_TRUE = 1
const DESC_OBJECT = 2
const DESC_LIST = 3
const DESC_STRING = 4
const DESC_BYTES = 5
const DESC_INT = 6
const DESC_FLOAT = 7

const MARKER_PRESENT = 0
const MARKER_ABSENT = 1
const MARKER_FIELD_ERROR = 2

const MAX_VARINT_BYTES = 8
const MAX_USER_FLAG_BYTES = 16
const MAX_NESTING_DEPTH = 64

const TEXT_DECODER = new TextDecoder('utf-8')

class Reader {
	readonly arr: Uint8Array
	pos: number
	readonly end: number
	private view: DataView | null = null

	constructor(arr: Uint8Array, pos = 0, end = arr.length) {
		this.arr = arr
		this.pos = pos
		this.end = end
	}

	byte(): number {
		if (this.pos >= this.end) {
			throw new RangeError('argo: unexpected end of buffer')
		}

		// Bounds checked above; noUncheckedIndexedAccess cannot narrow typed array indexing.
		return this.arr[this.pos++]!
	}

	bytes(n: number): Uint8Array {
		if (!Number.isSafeInteger(n) || n < 0) {
			throw new RangeError(`argo: invalid length ${n}`)
		}

		if (n > this.end - this.pos) {
			throw new RangeError(`argo: read ${n} byte(s) past end of buffer (${this.end - this.pos} left)`)
		}

		const out = this.arr.subarray(this.pos, this.pos + n)
		this.pos += n
		return out
	}

	f64(): number {
		if (this.end - this.pos < 8) {
			throw new RangeError('argo: read f64 past end of buffer')
		}

		this.view ??= new DataView(this.arr.buffer, this.arr.byteOffset, this.arr.byteLength)
		const out = this.view.getFloat64(this.pos, true)
		this.pos += 8
		return out
	}

	uvarint(): number {
		let value = 0
		let scale = 1
		let read = 0
		for (;;) {
			if (this.pos >= this.end) {
				throw new RangeError('argo: unexpected end of varint')
			}

			const b = this.arr[this.pos++]!
			read++
			const next = value + (b & 0x7f) * scale
			if (!Number.isSafeInteger(next)) {
				throw new RangeError('argo: varint overflow')
			}

			value = next
			if ((b & 0x80) === 0) {
				return value
			}

			if (read >= MAX_VARINT_BYTES) {
				throw new RangeError('argo: varint too long')
			}

			scale *= 128
		}
	}

	label(): number {
		const z = this.uvarint()
		return z % 2 === 0 ? z / 2 : -((z + 1) / 2)
	}

	peekLabel(): number {
		const start = this.pos
		const value = this.label()
		this.pos = start
		return value
	}
}

function toBytes(content: Uint8Array | ArrayBuffer): Uint8Array {
	if (content instanceof Uint8Array) {
		return content
	}

	if (content instanceof ArrayBuffer) {
		return new Uint8Array(content)
	}

	throw new TypeError(`argo: expected Uint8Array or ArrayBuffer, got ${typeof content}`)
}

function readHeader(reader: Reader): ArgoHeader {
	const flags = reader.byte()
	if (flags & FLAG_HEADER_CONTINUATION) {
		throw new Error('argo: header continuation is not supported')
	}

	if (flags & FLAG_HAS_USER_FLAGS) {
		// User flags use LSB continuation; drain and discard.
		let count = 0
		while ((reader.byte() & 1) === 1) {
			if (++count >= MAX_USER_FLAG_BYTES) {
				throw new RangeError('argo: user flags too long')
			}
		}
	}

	return {
		inline: (flags & FLAG_INLINE_EVERYTHING) !== 0,
		selfDescribing: (flags & FLAG_SELF_DESCRIBING) !== 0,
		outOfBandFieldErrors: (flags & FLAG_OUT_OF_BAND_FIELD_ERRORS) !== 0,
		selfDescribingErrors: (flags & FLAG_SELF_DESCRIBING_ERRORS) !== 0,
		nullTerminated: (flags & FLAG_NULL_TERMINATED_STRINGS) !== 0,
		dedupe: (flags & FLAG_NO_DEDUPLICATION) === 0
	}
}

function createState(bytes: Uint8Array, pathRoot: WireSchema | null): DecoderState {
	if (bytes.length === 0) {
		throw new RangeError('argo: empty MEX payload')
	}

	const reader = new Reader(bytes)
	const header = readHeader(reader)

	let core: Reader
	let blockSlices: Uint8Array[] = []
	if (header.inline) {
		core = reader
	} else {
		const segments: Uint8Array[] = []
		while (reader.pos < reader.end) {
			segments.push(reader.bytes(reader.label()))
		}

		const coreBytes = segments.pop()
		if (!coreBytes) {
			throw new Error('argo: missing core segment')
		}

		core = new Reader(coreBytes)
		blockSlices = segments
	}

	return {
		header,
		core,
		blockSlices,
		nextBlockIdx: 0,
		blocks: new Map(),
		errors: [],
		failedFields: 0,
		pathRoot,
		totalBytes: bytes.length
	}
}

function getBlock(state: DecoderState, key: string, dedupe: boolean, inCore = false): Block {
	const existing = state.blocks.get(key)
	if (existing) {
		return existing
	}

	let reader: Reader
	if (inCore || state.header.inline) {
		reader = state.core
	} else {
		const slice = state.blockSlices[state.nextBlockIdx++]
		if (!slice) {
			throw new Error(`argo: block '${key}' has no segment (${state.blockSlices.length} available)`)
		}

		reader = new Reader(slice)
	}

	const block: Block = {
		reader,
		dedupe: dedupe && state.header.dedupe,
		seen: []
	}
	state.blocks.set(key, block)
	return block
}

function readBlockBackref(block: Block, label: number, kind: 'string' | 'bytes'): string | Uint8Array {
	const prev = block.seen[-label + BACKREF_BASE]
	if (prev === undefined) {
		throw new RangeError(`argo: ${kind} back-reference ${label} is out of range`)
	}

	if ((kind === 'string') !== (typeof prev === 'string')) {
		throw new Error('argo: back-reference type mismatch')
	}

	return prev
}

function readBlockString(state: DecoderState, block: Block): string {
	const label = state.core.label()
	if (block.dedupe && label <= BACKREF_BASE) {
		return readBlockBackref(block, label, 'string') as string
	}

	if (label < 0) {
		throw new RangeError(`argo: unexpected string label ${label}`)
	}

	const data = block.reader.bytes(label)
	if (state.header.nullTerminated && block.reader.byte() !== 0) {
		throw new Error('argo: missing string null terminator')
	}

	const value = TEXT_DECODER.decode(data)
	if (block.dedupe) {
		block.seen.push(value)
	}

	return value
}

function readBlockBytes(state: DecoderState, block: Block): Uint8Array {
	const label = state.core.label()
	if (block.dedupe && label <= BACKREF_BASE) {
		return readBlockBackref(block, label, 'bytes') as Uint8Array
	}

	if (label < 0) {
		throw new RangeError(`argo: unexpected bytes label ${label}`)
	}

	const data = block.reader.bytes(label)
	if (block.dedupe) {
		block.seen.push(data)
	}

	return data
}

function setSafeProperty(target: Record<string, unknown>, key: string, value: unknown): void {
	if (key === '__proto__') {
		Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
	} else {
		target[key] = value
	}
}

function readDesc(state: DecoderState, depth: number): unknown {
	if (depth > MAX_NESTING_DEPTH) {
		throw new RangeError('argo: maximum nesting depth exceeded')
	}

	const marker = state.core.label()
	switch (marker) {
		case DESC_NULL:
			return null
		case DESC_FALSE:
			return false
		case DESC_TRUE:
			return true
		case DESC_STRING:
			return readBlockString(state, getBlock(state, 'String', true))
		case DESC_BYTES:
			return readBlockBytes(state, getBlock(state, 'Bytes', true))
		case DESC_INT:
			return getBlock(state, 'Int', false).reader.label()
		case DESC_FLOAT:
			return getBlock(state, 'Float', false).reader.f64()
		case DESC_LIST: {
			const count = state.core.label()
			if (count < 0 || count > state.core.end - state.core.pos) {
				throw new RangeError(`argo: invalid list length ${count}`)
			}

			const out: unknown[] = []
			for (let i = 0; i < count; i++) {
				out.push(readDesc(state, depth + 1))
			}

			return out
		}

		case DESC_OBJECT: {
			const count = state.core.label()
			if (count < 0 || count > state.core.end - state.core.pos) {
				throw new RangeError(`argo: invalid object size ${count}`)
			}

			const out: Record<string, unknown> = {}
			for (let i = 0; i < count; i++) {
				// bound on the first key: an empty object has no String segment
				const key = readBlockString(state, getBlock(state, 'String', true))
				setSafeProperty(out, key, readDesc(state, depth + 1))
			}

			return out
		}

		default:
			throw new Error(`argo: unknown self-describing marker ${marker}`)
	}
}

function readDescObject(state: DecoderState, depth: number): Record<string, unknown> {
	const marker = state.core.peekLabel()
	if (marker !== DESC_OBJECT) {
		throw new Error(`argo: expected self-describing object, got marker ${marker}`)
	}

	return readDesc(state, depth) as Record<string, unknown>
}

/**
 * Labeled types write their own leading label in the core, so an enclosing
 * `NULLABLE` or omittable record field peeks instead of consuming a dedicated
 * presence marker.
 */
function isLabeled(wire: WireSchema): boolean {
	switch (wire.type) {
		case 'STRING':
		case 'BYTES':
		case 'BOOLEAN':
		case 'ARRAY':
		case 'NULLABLE':
		case 'PATH':
			return true
		case 'BLOCK':
			return isLabeled(wire.of)
		default:
			return false
	}
}

function readOmittable(state: DecoderState, labeled: boolean): number {
	if (labeled) {
		if (state.core.peekLabel() !== LABEL_ABSENT) {
			return MARKER_PRESENT
		}

		state.core.label()
		return MARKER_ABSENT
	}

	const label = state.core.label()
	if (label === LABEL_ABSENT) {
		return MARKER_ABSENT
	}

	if (label === LABEL_NON_NULL) {
		return MARKER_PRESENT
	}

	throw new Error(`argo: unexpected omittable marker ${label}`)
}

function readNullable(state: DecoderState, labeled: boolean): number {
	if (labeled) {
		const peeked = state.core.peekLabel()
		if (peeked !== LABEL_NULL && peeked !== LABEL_ERROR) {
			return MARKER_PRESENT
		}

		state.core.label()
		return peeked === LABEL_NULL ? MARKER_ABSENT : MARKER_FIELD_ERROR
	}

	const label = state.core.label()
	if (label === LABEL_NULL) {
		return MARKER_ABSENT
	}

	if (label === LABEL_ERROR) {
		return MARKER_FIELD_ERROR
	}

	if (label === LABEL_NON_NULL) {
		return MARKER_PRESENT
	}

	throw new Error(`argo: unexpected nullable marker ${label}`)
}

function resolvePath(indexes: readonly number[], root: WireSchema | null): (string | number)[] {
	const path: (string | number)[] = []
	let wire = root
	for (const index of indexes) {
		while (wire !== null && (wire.type === 'NULLABLE' || wire.type === 'BLOCK')) {
			wire = wire.of
		}

		if (wire?.type === 'ARRAY') {
			path.push(index)
			wire = wire.of
			continue
		}

		const field = wire?.type === 'RECORD' ? wire.fields[index] : undefined
		if (!field) {
			path.push(index)
			wire = null
			continue
		}

		path.push(field.name)
		wire = field.of
	}

	return path
}

function readPath(state: DecoderState): (string | number)[] {
	const count = state.core.label()
	if (count < 0) {
		throw new RangeError(`argo: invalid path length ${count}`)
	}

	if (count === 0) {
		return []
	}

	// Path element indexes live in the Int block (not core).
	const intBlock = getBlock(state, 'Int', false)
	if (count > intBlock.reader.end - intBlock.reader.pos) {
		throw new RangeError(`argo: invalid path length ${count}`)
	}

	const indexes: number[] = []
	for (let i = 0; i < count; i++) {
		indexes.push(intBlock.reader.label())
	}

	return resolvePath(indexes, state.pathRoot)
}

function normalizeErrorObject(value: Record<string, unknown>): MexArgoError {
	const rawLocations = value.locations
	const locations = Array.isArray(rawLocations)
		? rawLocations
				.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
				.map(entry => ({ line: Number(entry.line), column: Number(entry.column) }))
		: null
	const rawPath = value.path
	const path = Array.isArray(rawPath)
		? rawPath.filter((entry): entry is string | number => typeof entry === 'string' || typeof entry === 'number')
		: null
	const rawExt = value.extensions
	const extensions =
		typeof rawExt === 'object' && rawExt !== null && !Array.isArray(rawExt) ? (rawExt as Record<string, unknown>) : null
	return {
		message: typeof value.message === 'string' ? value.message : '',
		locations,
		path,
		extensions
	}
}

function readError(state: DecoderState, depth: number): MexArgoError {
	if (state.header.selfDescribing || state.header.selfDescribingErrors) {
		return normalizeErrorObject(readDescObject(state, depth))
	}

	const message = readBlockString(state, getBlock(state, 'String', true))

	let locations: MexArgoErrorLocation[] | null = null
	if (readOmittable(state, true) === MARKER_PRESENT) {
		const count = state.core.label()
		if (count < 0) {
			throw new RangeError(`argo: invalid error locations length ${count}`)
		}

		locations = []
		if (count > 0) {
			const intBlock = getBlock(state, 'Int', false)
			if (count * 2 > intBlock.reader.end - intBlock.reader.pos) {
				throw new RangeError(`argo: invalid error locations length ${count}`)
			}

			for (let i = 0; i < count; i++) {
				locations.push({
					line: intBlock.reader.label(),
					column: intBlock.reader.label()
				})
			}
		}
	}

	const path = readOmittable(state, true) === MARKER_PRESENT ? readPath(state) : null
	const extensions = readOmittable(state, false) === MARKER_PRESENT ? readDescObject(state, depth + 1) : null
	return { message, locations, path, extensions }
}

function decodeWireValue(state: DecoderState, wire: WireSchema, block: Block | null, depth: number): unknown {
	if (depth > MAX_NESTING_DEPTH) {
		throw new RangeError('argo: maximum nesting depth exceeded')
	}

	switch (wire.type) {
		case 'BLOCK': {
			const inCore = wire.of.type === 'BOOLEAN'
			return decodeWireValue(state, wire.of, getBlock(state, wire.key, wire.dedupe, inCore), depth + 1)
		}

		case 'STRING':
			return readBlockString(state, block ?? getBlock(state, 'String', true))
		case 'BYTES':
			return readBlockBytes(state, block ?? getBlock(state, 'Bytes', true))
		case 'BOOLEAN': {
			const label = state.core.label()
			if (label !== 0 && label !== 1) {
				throw new RangeError(`argo: invalid boolean label ${label}`)
			}

			return label === 1
		}

		case 'VARINT':
			return (block?.reader ?? state.core).label()
		case 'FLOAT64':
			return (block?.reader ?? state.core).f64()
		case 'DESC':
			return readDesc(state, depth + 1)
		case 'EXTENSIONS':
			return readDescObject(state, depth + 1)
		case 'ERROR':
			return readError(state, depth + 1)
		case 'PATH':
			return readPath(state)
		case 'NULLABLE': {
			const marker = readNullable(state, isLabeled(wire.of))
			if (marker === MARKER_ABSENT) {
				return null
			}

			if (marker === MARKER_FIELD_ERROR) {
				state.failedFields++
				if (!state.header.outOfBandFieldErrors) {
					const count = state.core.label()
					if (count < 0 || count > state.core.end - state.core.pos) {
						throw new RangeError(`argo: invalid inline error count ${count}`)
					}

					for (let i = 0; i < count; i++) {
						state.errors.push(readError(state, depth + 1))
					}
				}

				return null
			}

			return decodeWireValue(state, wire.of, block, depth + 1)
		}

		case 'ARRAY': {
			const count = state.core.label()
			if (count < 0 || count > state.totalBytes) {
				throw new RangeError(`argo: invalid array length ${count}`)
			}

			const out: unknown[] = []
			for (let i = 0; i < count; i++) {
				out.push(decodeWireValue(state, wire.of, block, depth + 1))
			}

			return out
		}

		case 'RECORD': {
			const out: Record<string, unknown> = {}
			for (const field of wire.fields) {
				if (field.omittable && readOmittable(state, isLabeled(field.of)) === MARKER_ABSENT) {
					continue
				}

				out[field.name] = decodeWireValue(state, field.of, block, depth + 1)
			}

			return out
		}
	}
}

function assertFullyConsumed(state: DecoderState): void {
	if (state.core.pos !== state.core.end) {
		throw new Error(`argo: ${state.core.end - state.core.pos} trailing byte(s) in core`)
	}

	for (const [key, block] of state.blocks) {
		if (block.reader === state.core) {
			continue
		}

		if (block.reader.pos !== block.reader.end) {
			throw new Error(`argo: ${block.reader.end - block.reader.pos} trailing byte(s) in block '${key}'`)
		}
	}

	if (state.nextBlockIdx !== state.blockSlices.length) {
		throw new Error(`argo: ${state.blockSlices.length - state.nextBlockIdx} unread block(s)`)
	}
}

function dataFieldSchema(wire: WireSchema | null): WireSchema | null {
	if (wire?.type !== 'RECORD') {
		return null
	}

	return wire.fields.find(field => field.name === 'data')?.of ?? null
}

function decodeArgo(bytes: Uint8Array, wire: WireSchema | null, queryId?: string): MexArgoResult {
	const state = createState(bytes, dataFieldSchema(wire))
	let decoded: unknown
	if (state.header.selfDescribing) {
		decoded = readDesc(state, 0)
	} else {
		if (!wire) {
			throw new Error(`argo: no wire schema for query ${queryId ?? 'unknown'}`)
		}

		decoded = decodeWireValue(state, wire, null, 0)
	}

	assertFullyConsumed(state)

	if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
		return { data: decoded, errors: state.errors, hasEnvelope: false }
	}

	const root = decoded as Record<string, unknown>
	const rootErrors = Array.isArray(root.errors)
		? root.errors.map(entry =>
				typeof entry === 'object' && entry !== null
					? normalizeErrorObject(entry as Record<string, unknown>)
					: { message: String(entry), locations: null, path: null, extensions: null }
			)
		: []
	const errors = [...state.errors, ...rootErrors]
	if (state.failedFields > 0 && errors.length === 0) {
		// without this a failed lookup would read as "no result"
		errors.push({ message: 'a field failed without error details', locations: null, path: null, extensions: null })
	}

	const hasEnvelope = 'data' in root
	return { data: hasEnvelope ? (root.data ?? null) : root, errors, hasEnvelope }
}

export function decodeMexArgo(content: Uint8Array | ArrayBuffer, queryId?: string): MexArgoResult {
	const bytes = toBytes(content)
	const wire = queryId ? (MEX_WIRE_SCHEMAS[queryId] ?? null) : null
	return decodeArgo(bytes, wire, queryId)
}

export function decodeMexArgoWithWire(content: Uint8Array | ArrayBuffer, wire: WireSchema): MexArgoResult {
	return decodeArgo(toBytes(content), wire)
}

/** First bytes that can start JSON text: whitespace, `"`, `-`, digits, `[`, `f`, `n`, `t` and `{` */
const JSON_FIRST_BYTES = new Set(Buffer.from('\t\n\r "-0123456789[fnt{'))

/** True when binary content cannot be JSON text but starts with a possible Argo header (bit 7 clear) */
export function isBinaryArgoPayload(content: unknown): boolean {
	if (!(content instanceof Uint8Array) || content.length === 0) {
		return false
	}

	const first = content[0]!
	return first < FLAG_HEADER_CONTINUATION && !JSON_FIRST_BYTES.has(first)
}

// Wire schemas for MEX queries whose selection order matches the persisted web
// documents Baileys sends (WAWebMexFetchNewsletterJobQuery,
// WAWebMexFetchAllNewslettersMetadataJobQuery).
const nullableString = (key: string): WireSchema => ({
	type: 'NULLABLE',
	of: { type: 'BLOCK', of: { type: 'STRING' }, key, dedupe: true }
})

const nullableInt = (): WireSchema => ({
	type: 'NULLABLE',
	of: { type: 'BLOCK', of: { type: 'VARINT' }, key: 'Int', dedupe: false }
})

const nullableRecord = (fields: readonly [string, WireSchema, boolean?][]): WireSchema => ({
	type: 'NULLABLE',
	of: {
		type: 'RECORD',
		fields: fields.map(([name, of, omittable = true]) => ({ name, of, omittable }))
	}
})

const textObject = (): WireSchema =>
	nullableRecord([
		['id', nullableString('ID'), false],
		['text', nullableString('String'), false],
		['update_time', nullableString('String'), false]
	])

const mediaObject = (): WireSchema =>
	nullableRecord([
		['id', nullableString('ID'), false],
		['type', nullableString('XWA2PictureType'), false],
		['direct_path', nullableString('String'), false]
	])

const newsletterWire = (withSubscribersCount: boolean): WireSchema => {
	const thread: [string, WireSchema, boolean?][] = [
		['creation_time', nullableString('String'), true],
		['name', textObject(), true],
		['picture', mediaObject(), true],
		['preview', mediaObject(), true],
		['description', textObject(), true],
		['invite', nullableString('String'), true],
		['handle', nullableString('String'), true]
	]
	if (withSubscribersCount) {
		thread.push(['subscribers_count', nullableString('String'), true])
	}

	thread.push(
		['verification', nullableString('XWA2NewsletterVerifyState'), true],
		[
			'settings',
			nullableRecord([
				[
					'reaction_codes',
					nullableRecord([['value', nullableString('XWA2NewsletterReactionCodesSettingValue'), false]]),
					false
				]
			]),
			true
		]
	)
	return nullableRecord([
		['id', nullableString('ID'), false],
		['state', nullableRecord([['type', nullableString('XWA2NewsletterStateType'), false]]), true],
		['thread_metadata', nullableRecord(thread), false],
		[
			'viewer_metadata',
			nullableRecord([
				['mute', nullableString('XWA2NewsletterMuteSetting'), false],
				['role', nullableString('XWA2NewsletterRole'), false]
			]),
			true
		]
	])
}

const mexEnvelope = (dataWire: WireSchema): WireSchema => ({
	type: 'RECORD',
	fields: [
		{ name: 'data', of: dataWire, omittable: false },
		{ name: 'errors', of: { type: 'ARRAY', of: { type: 'ERROR' } }, omittable: true },
		{ name: 'extensions', of: { type: 'EXTENSIONS' }, omittable: true }
	]
})

export const MEX_WIRE_SCHEMAS: Readonly<Record<string, WireSchema>> = Object.freeze({
	// QueryIds.METADATA (WAWebMexFetchNewsletterJobQuery)
	'6563316087068696': mexEnvelope(nullableRecord([['xwa2_newsletter', newsletterWire(true), false]])),
	// Subscribed newsletters list (WAWebMexFetchAllNewslettersMetadataJobQuery)
	'6388546374527196': mexEnvelope(
		nullableRecord([
			['xwa2_newsletter_subscribed', { type: 'NULLABLE', of: { type: 'ARRAY', of: newsletterWire(false) } }, false]
		])
	),
	// QueryIds.SUBSCRIBERS — error replies decode with resolved root path;
	// success shape is unconfirmed so non-null non-DESC payloads fail cleanly.
	'9783111038412085': mexEnvelope(
		nullableRecord([['xwa2_newsletter_subscribers', { type: 'NULLABLE', of: { type: 'DESC' } }, false]])
	),
	// QueryIds.REACHOUT_TIMELOCK
	'23983697327930364': mexEnvelope(
		nullableRecord([
			[
				'xwa2_fetch_account_reachout_timelock',
				{
					type: 'RECORD',
					fields: [
						{ name: 'is_active', of: { type: 'BOOLEAN' }, omittable: false },
						{ name: 'time_enforcement_ends', of: nullableString('String'), omittable: true },
						{ name: 'enforcement_type', of: nullableString('XWA2ReachoutTimelockType'), omittable: true }
					]
				},
				false
			]
		])
	),
	// QueryIds.THREAD_CAPPING_INFO (WAWebMexFetchNewChatMessageCappingInfoJobQuery)
	'27910975521856601': mexEnvelope(
		nullableRecord([
			[
				'xwa2_message_capping_info',
				nullableRecord([
					['total_quota', nullableInt(), false],
					['used_quota', nullableInt(), false],
					['cycle_start_timestamp', nullableString('String'), false],
					['cycle_end_timestamp', nullableString('String'), false],
					['server_sent_timestamp', nullableString('String'), false],
					['ote_status', nullableString('XWA2MessageCappingOTEStatus'), false],
					['mv_status', nullableString('XWA2MessageCappingMVStatus'), false],
					['capping_status', nullableString('XWA2MessageCappingStatus'), false],
					[
						'subscription_status',
						nullableRecord([
							['status', nullableString('XWA2MessageCappingSubscriptionStatusType'), false],
							['name', nullableString('String'), false]
						]),
						false
					]
				]),
				false
			]
		])
	),
	// QueryIds.NEWSLETTERS_ADMIN_CAPABILITIES (WAWebMexFetchNewslettersAdminCapabilitiesJobQuery)
	'29854140540934001': mexEnvelope(
		nullableRecord([
			[
				'xwa2_newsletters_admin_capabilities',
				{
					type: 'NULLABLE',
					of: {
						type: 'ARRAY',
						of: {
							type: 'RECORD',
							fields: [
								{ name: 'id', of: nullableString('ID'), omittable: false },
								{
									name: 'capabilities',
									of: {
										type: 'NULLABLE',
										of: {
											type: 'ARRAY',
											of: { type: 'BLOCK', of: { type: 'STRING' }, key: 'XWA2NewsletterAdminCapability', dedupe: true }
										}
									},
									omittable: false
								}
							]
						}
					}
				},
				false
			]
		])
	)
})
