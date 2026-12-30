import { executeWMexQuery } from '../../Socket/mex'
import {
	decodeMexArgo,
	decodeMexArgoWithWire,
	isBinaryArgoPayload,
	MEX_WIRE_SCHEMAS,
	type WireSchema
} from '../../Socket/mex-argo'
import type { BinaryNode } from '../../WABinary'

// Schema-typed Argo reply for QueryIds.METADATA (6563316087068696):
// header 0x04 (OUT_OF_BAND_FIELD_ERRORS), 8 block segments, core of labels.
const METADATA_ARGO_HEX =
	'0440313230333633303030303030303030303030406e6577736c65747465723233310c414354495645a6013137303030303030303054657374204368616e6e656c313730303030303030302f762f707265766965772e6a70674368616e6e656c206465736372697074696f6e3137303030303030303041624364456634320e5052455649455714554e564552494649454406414c4c064f464614535542534352494245524000003a000c0014000218140100020e1c000226140c0304140000060006140003'

// Schema-typed error reply: data null, one error with extensions { error_code: 403 }.
const ERROR_ARGO_HEX = '041a6261646572726f725f636f646504a606160102060300000402140c03'

// Real captured Argo reply for QueryIds.REACHOUT_TIMELOCK (23983697327930364).
const REACHOUT_TIMELOCK_B64 = 'BBQxNzg4MTMyNzYzDkRFRkFVTFQMAAIUDgMD'

// Real captured multi-error Argo reply with Int-block path indexes and extensions.
const MULTI_ERROR_B64 =
	'BK4CVGhlIHNjaGVtYSBzcGVjaWZpZXMgdGhlIGZpZWxkIGlzIG5vbi1udWxsLCBidXQgYSBudWxsIHZhbHVlIHdhcyByZXR1cm5lZCBieSB0aGUgYmFja2VuZGNvZGVudWxsX3ZhbHVlQmFkIFJlcXVlc3RlcnJvcl9jb2RlaXNfcmV0cnlhYmxlc2V2ZXJpdHlDUklUSUNBTAgAAKAGNAEEsAEDAgAEAggIFBYDAgAEBhQMGAAQCBAD'

function encodeVarint(n: number): number[] {
	const out: number[] = []
	let v = n
	while (v >= 0x80) {
		out.push((v & 0x7f) | 0x80)
		v = Math.floor(v / 128)
	}

	out.push(v)
	return out
}

function encodeLabel(n: number): number[] {
	return encodeVarint(n >= 0 ? n * 2 : -n * 2 - 1)
}

function encodeSegment(bytes: Uint8Array | number[]): Uint8Array {
	const len = encodeLabel(bytes.length)
	const out = new Uint8Array(len.length + bytes.length)
	out.set(len, 0)
	out.set(bytes, len.length)
	return out
}

function buildArgoMessage(header: number, segments: (Uint8Array | number[])[]): Uint8Array {
	const parts = [new Uint8Array([header]), ...segments.map(encodeSegment)]
	const total = parts.reduce((sum, p) => sum + p.length, 0)
	const out = new Uint8Array(total)
	let offset = 0
	for (const p of parts) {
		out.set(p, offset)
		offset += p.length
	}

	return out
}

const argoReply = (bytes: Uint8Array, attrs: Record<string, string> = { format: 'argo' }): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'result', attrs, content: Buffer.from(bytes) }]
})

describe('MEX Argo decoding (Android identity)', () => {
	describe('isBinaryArgoPayload', () => {
		it('detects binary Argo headers and leaves JSON and text alone', () => {
			expect(isBinaryArgoPayload(Buffer.from(METADATA_ARGO_HEX, 'hex'))).toBe(true)
			expect(isBinaryArgoPayload(new Uint8Array([0x02, 0x00]))).toBe(true)
			expect(isBinaryArgoPayload(new Uint8Array([0x01, 0x00]))).toBe(true)
			expect(isBinaryArgoPayload(new Uint8Array([0x24, 0x00]))).toBe(true)
			expect(isBinaryArgoPayload(new Uint8Array([0x44, 0x00]))).toBe(true)
			expect(isBinaryArgoPayload(new Uint8Array([0x84, 0x00]))).toBe(false)
			expect(isBinaryArgoPayload(Buffer.from(JSON.stringify({ data: {} })))).toBe(false)
			expect(isBinaryArgoPayload(Buffer.from('  \n\t{"data":{}}'))).toBe(false)
			expect(isBinaryArgoPayload(Buffer.from('null'))).toBe(false)
			expect(isBinaryArgoPayload(Buffer.from('not json'))).toBe(false)
			expect(isBinaryArgoPayload(Buffer.alloc(0))).toBe(false)
			expect(isBinaryArgoPayload('{"data":{}}')).toBe(false)
		})
	})

	describe('schema-typed payloads', () => {
		it('decodes empty extensions without a String segment', () => {
			const decoded = decodeMexArgo(Buffer.from('04100000030303000400', 'hex'), '23983697327930364')
			expect(decoded).toEqual({
				data: { xwa2_fetch_account_reachout_timelock: { is_active: false } },
				errors: [],
				hasEnvelope: true
			})
		})

		it('decodes a newsletter metadata reply (QueryIds.METADATA)', () => {
			const decoded = decodeMexArgo(Buffer.from(METADATA_ARGO_HEX, 'hex'), '6563316087068696')
			expect(decoded.errors).toEqual([])
			expect(decoded.data).toEqual({
				xwa2_newsletter: {
					id: '120363000000000000@newsletter',
					state: { type: 'ACTIVE' },
					thread_metadata: {
						creation_time: '1700000000',
						name: { id: '2', text: 'Test Channel', update_time: '1700000000' },
						picture: null,
						preview: { id: '3', type: 'PREVIEW', direct_path: '/v/preview.jpg' },
						description: { id: '1', text: 'Channel description', update_time: '1700000000' },
						invite: 'AbCdEf',
						subscribers_count: '42',
						verification: 'UNVERIFIED',
						settings: { reaction_codes: { value: 'ALL' } }
					},
					viewer_metadata: { mute: 'OFF', role: 'SUBSCRIBER' }
				}
			})
		})

		it('decodes a captured reachout timelock reply (QueryIds.REACHOUT_TIMELOCK)', () => {
			const decoded = decodeMexArgo(Buffer.from(REACHOUT_TIMELOCK_B64, 'base64'), '23983697327930364')
			expect(decoded.errors).toEqual([])
			expect(decoded.data).toEqual({
				xwa2_fetch_account_reachout_timelock: {
					is_active: true,
					time_enforcement_ends: '1788132763',
					enforcement_type: 'DEFAULT'
				}
			})
		})

		it('decodes subscribed newsletters list with string back-references (6388546374527196)', () => {
			// Two subscribed newsletters sharing deduplicated Strings ("1700000000", "ACTIVE", "UNVERIFIED", "ALL").
			const idBlock = Buffer.from('1@newsletter2@newsletter', 'utf8')
			const stateBlock = Buffer.from('ACTIVE', 'utf8')
			const stringBlock = Buffer.from('1700000000', 'utf8')
			const verifyBlock = Buffer.from('UNVERIFIED', 'utf8')
			const reactionBlock = Buffer.from('ALL', 'utf8')

			const coreLabels = [
				0, // data present
				2, // xwa2_newsletter_subscribed length 2
				// Item 0
				0, // newsletter present
				12, // id "1@newsletter"
				0, // state present
				6, // type "ACTIVE" (seen[0])
				0, // thread_metadata present
				10, // creation_time "1700000000" (seen[0])
				-2, // name absent
				-2, // picture absent
				-2, // preview absent
				-2, // description absent
				-2, // invite absent
				-1, // handle null
				10, // verification "UNVERIFIED" (seen[0])
				0, // settings present
				0, // reaction_codes present
				3, // value "ALL" (seen[0])
				-2, // viewer_metadata absent
				// Item 1 (uses back-references -4 into state, string, verify, reaction blocks)
				0, // newsletter present
				12, // id "2@newsletter"
				0, // state present
				-4, // type backref -> "ACTIVE"
				0, // thread_metadata present
				-4, // creation_time backref -> "1700000000"
				-2, // name absent
				-2, // picture absent
				-2, // preview absent
				-2, // description absent
				-2, // invite absent
				-2, // handle absent
				-4, // verification backref -> "UNVERIFIED"
				0, // settings present
				0, // reaction_codes present
				-4, // value backref -> "ALL"
				-2, // viewer_metadata absent
				// Envelope tail
				-2, // errors absent
				-2 // extensions absent
			]
			const payload = buildArgoMessage(0x04, [
				idBlock,
				stateBlock,
				stringBlock,
				verifyBlock,
				reactionBlock,
				coreLabels.flatMap(encodeLabel)
			])

			const decoded = decodeMexArgo(payload, '6388546374527196')
			expect(decoded.errors).toEqual([])
			expect(decoded.data).toEqual({
				xwa2_newsletter_subscribed: [
					{
						id: '1@newsletter',
						state: { type: 'ACTIVE' },
						thread_metadata: {
							creation_time: '1700000000',
							handle: null,
							verification: 'UNVERIFIED',
							settings: { reaction_codes: { value: 'ALL' } }
						}
					},
					{
						id: '2@newsletter',
						state: { type: 'ACTIVE' },
						thread_metadata: {
							creation_time: '1700000000',
							verification: 'UNVERIFIED',
							settings: { reaction_codes: { value: 'ALL' } }
						}
					}
				]
			})
		})

		it('decodes the limit of new chats (QueryIds.THREAD_CAPPING_INFO)', async () => {
			const strings = '170000000017026784001700000100EXAMPLE'
			const payload = buildArgoMessage(0x04, [
				[...encodeLabel(10), ...encodeLabel(3)],
				Buffer.from(strings),
				Buffer.from('ELIGIBLE'),
				Buffer.from('NOT_ELIGIBLE'),
				Buffer.from('FIRST_WARNING'),
				Buffer.from('ACTIVE'),
				[
					...[0, 0, 0, 0], // data, the limit, total_quota and used_quota are present
					...[10, 10, 10], // the times
					...[8, 12, 13], // ote_status, mv_status and capping_status
					...[0, 6, 7], // subscription_status
					...[-2, -2] // errors and extensions absent
				].flatMap(encodeLabel)
			])
			const cap = await executeWMexQuery(
				{},
				'27910975521856601',
				'xwa2_message_capping_info',
				async () => argoReply(payload),
				() => 'tag'
			)

			expect(cap).toEqual({
				total_quota: 10,
				used_quota: 3,
				cycle_start_timestamp: '1700000000',
				cycle_end_timestamp: '1702678400',
				server_sent_timestamp: '1700000100',
				ote_status: 'ELIGIBLE',
				mv_status: 'NOT_ELIGIBLE',
				capping_status: 'FIRST_WARNING',
				subscription_status: { status: 'ACTIVE', name: 'EXAMPLE' }
			})
		})

		it('decodes the capabilities of all channels (QueryIds.NEWSLETTERS_ADMIN_CAPABILITIES)', async () => {
			const payload = buildArgoMessage(0x04, [
				Buffer.from('1@newsletter2@newsletter'),
				Buffer.from('INSIGHTSPOLLS'),
				[
					...[0, 2], // data is present, with two channels
					...[12, 2, 8, 5], // the first has two capabilities
					...[12, 1, -4], // the second has the first of them
					...[-2, -2] // errors and extensions absent
				].flatMap(encodeLabel)
			])
			const channels = await executeWMexQuery(
				{},
				'29854140540934001',
				'xwa2_newsletters_admin_capabilities',
				async () => argoReply(payload),
				() => 'tag'
			)

			expect(channels).toEqual([
				{ id: '1@newsletter', capabilities: ['INSIGHTS', 'POLLS'] },
				{ id: '2@newsletter', capabilities: ['INSIGHTS'] }
			])
		})

		it('uses xwa2_newsletter_subscribers root for QueryIds.SUBSCRIBERS and resolves error paths', () => {
			const schema = MEX_WIRE_SCHEMAS['9783111038412085']
			expect(schema?.type).toBe('RECORD')
			const decoded = decodeMexArgo(Buffer.from(MULTI_ERROR_B64, 'base64'), '9783111038412085')
			expect(decoded.data).toBeNull()
			expect(decoded.errors).toHaveLength(2)
			expect(decoded.errors[0]?.path).toEqual(['xwa2_newsletter_subscribers'])
			expect(decoded.errors[1]).toEqual({
				message: 'Bad Request',
				locations: null,
				path: ['xwa2_newsletter_subscribers'],
				extensions: { error_code: 400, is_retryable: false, severity: 'CRITICAL' }
			})
		})
	})

	describe('error decoding', () => {
		it('preserves extensions.error_code on a binary error reply', async () => {
			const decoded = decodeMexArgo(Buffer.from(ERROR_ARGO_HEX, 'hex'), '6563316087068696')
			expect(decoded.errors).toEqual([
				{
					message: 'bad',
					locations: null,
					path: [],
					extensions: { error_code: 403 }
				}
			])

			const query = async () => argoReply(Buffer.from(ERROR_ARGO_HEX, 'hex'))
			await expect(
				executeWMexQuery({}, '6563316087068696', 'xwa2_newsletter', query, () => 'tag-1')
			).rejects.toMatchObject({ output: { statusCode: 403 } })
		})

		it('decodes error locations and Int-block paths consistently', () => {
			const strBlock = Buffer.from('boom', 'utf8')
			// Int block: location(line=3, col=9), path index 0
			const intBlock = new Uint8Array([3, 9, 0].flatMap(encodeLabel))
			const core = [
				-1, // data null
				1, // 1 error
				4, // message "boom"
				1, // 1 location
				1, // path length 1
				-2, // extensions absent
				-2 // top-level extensions absent
			].flatMap(encodeLabel)

			const payload = buildArgoMessage(0x04, [strBlock, intBlock, core])
			const decoded = decodeMexArgo(payload, '6563316087068696')
			expect(decoded.data).toBeNull()
			expect(decoded.errors).toEqual([
				{
					message: 'boom',
					locations: [{ line: 3, column: 9 }],
					path: ['xwa2_newsletter'],
					extensions: null
				}
			])
		})

		it('decodes an inline error reply with absent locations, path and extensions as nulls', () => {
			// Header 0x01 (INLINE_EVERYTHING): data null (-1), 1 error, message "bad" (3 + bytes),
			// locations absent (-2), path absent (-2), extensions absent (-2), top extensions absent (-2).
			const bytes = new Uint8Array([
				0x01,
				...encodeLabel(-1),
				...encodeLabel(1),
				...encodeLabel(3),
				0x62,
				0x61,
				0x64,
				...encodeLabel(-2),
				...encodeLabel(-2),
				...encodeLabel(-2),
				...encodeLabel(-2)
			])
			const decoded = decodeMexArgo(bytes, '6563316087068696')
			expect(decoded.errors).toEqual([{ message: 'bad', locations: null, path: null, extensions: null }])
		})

		it('handles out-of-band field error marker (-3) on nullable fields', () => {
			const strBlock = Buffer.from('not found', 'utf8')
			const intBlock = new Uint8Array(encodeLabel(0))
			const core = [
				0, // data present
				-3, // xwa2_newsletter: out-of-band field error -> null
				1, // 1 error in top-level errors
				9, // "not found"
				-2, // locations absent
				1, // path length 1 -> Int block [0] -> "xwa2_newsletter"
				-2, // extensions absent
				-2 // top-level extensions absent
			].flatMap(encodeLabel)
			const payload = buildArgoMessage(0x04, [strBlock, intBlock, core])

			const decoded = decodeMexArgo(payload, '6563316087068696')
			expect(decoded.data).toEqual({ xwa2_newsletter: null })
			expect(decoded.errors).toEqual([
				{
					message: 'not found',
					locations: null,
					path: ['xwa2_newsletter'],
					extensions: null
				}
			])
		})
		it('handles inline field errors when FLAG_OUT_OF_BAND_FIELD_ERRORS is not set', () => {
			const strBlock = Buffer.from('field failed', 'utf8')
			const core = [
				0, // data present
				-3, // xwa2_newsletter: inline field error
				1, // 1 inline error
				12, // "field failed"
				-2, // locations absent
				-2, // path absent
				-2, // extensions absent
				-2, // top-level errors absent
				-2 // top-level extensions absent
			].flatMap(encodeLabel)
			const payload = buildArgoMessage(0x00, [strBlock, core])

			const decoded = decodeMexArgo(payload, '6563316087068696')
			expect(decoded.data).toEqual({ xwa2_newsletter: null })
			expect(decoded.errors).toEqual([{ message: 'field failed', locations: null, path: null, extensions: null }])
		})

		it('decodes self-describing errors when FLAG_SELF_DESCRIBING_ERRORS (0x08) is set', () => {
			const strBlock = Buffer.from('messageoops', 'utf8')
			const core = [
				-1, // data null
				1, // 1 error
				2, // DESC_OBJECT
				1, // 1 field
				7, // "message"
				4, // DESC_STRING
				4, // "oops"
				-2 // top-level extensions absent
			].flatMap(encodeLabel)
			// 0x0c = OUT_OF_BAND_FIELD_ERRORS (0x04) | SELF_DESCRIBING_ERRORS (0x08)
			const payload = buildArgoMessage(0x0c, [strBlock, core])

			const decoded = decodeMexArgo(payload, '6563316087068696')
			expect(decoded.data).toBeNull()
			expect(decoded.errors).toEqual([{ message: 'oops', locations: null, path: null, extensions: null }])
		})
	})

	describe('self-describing payloads', () => {
		it('decodes a self-describing payload without a wire schema (header 0x02)', () => {
			// 0x02 = FLAG_SELF_DESCRIBING: { ok: true }
			const decoded = decodeMexArgo(Buffer.from('AgRvawgEAgQC', 'base64'))
			expect(decoded.data).toEqual({ ok: true })
			expect(decoded.errors).toEqual([])
		})

		it('decodes all self-describing scalar types (null, bool, string, bytes, int, float, list)', () => {
			// Strings appear in read order: keys a, b, c, d, value "z", then keys e, g, h, k.
			const orderedStrings = Buffer.from('abcdzeghk', 'utf8')
			const bytesBlock = new Uint8Array([0xde, 0xad])
			const intBlock = new Uint8Array(encodeLabel(-42))
			const floatBlock = new Uint8Array(8)
			new DataView(floatBlock.buffer).setFloat64(0, 3.5, true)
			const core = [
				2,
				8,
				1,
				-1, // a: null
				1,
				0, // b: false
				1,
				1, // c: true
				1,
				4,
				1, // d: "z"
				1,
				5,
				2, // e: Uint8Array([0xde, 0xad])
				1,
				6, // g: -42
				1,
				7, // h: 3.5
				1,
				3,
				1,
				1 // k: [true]
			].flatMap(encodeLabel)

			const payload = buildArgoMessage(0x02, [orderedStrings, bytesBlock, intBlock, floatBlock, core])
			expect(decodeMexArgo(payload).data).toEqual({
				a: null,
				b: false,
				c: true,
				d: 'z',
				e: new Uint8Array([0xde, 0xad]),
				g: -42,
				h: 3.5,
				k: [true]
			})
		})

		it('decodes inline self-describing payloads with nested scalars and user flags', () => {
			// Header 0x43 = INLINE (0x01) | SELF_DESCRIBING (0x02) | HAS_USER_FLAGS (0x40)
			// User flags: single byte 0x00 (no continuation).
			const str = (s: string) => [...encodeLabel(s.length), ...Buffer.from(s, 'utf8')]
			const payload = new Uint8Array([
				0x43,
				0x00,
				...encodeLabel(2), // DESC_OBJECT
				...encodeLabel(2), // 2 fields
				...str('name'),
				...encodeLabel(4), // DESC_STRING
				...str('chan'),
				...encodeLabel(2), // key "ok"
				0x6f,
				0x6b,
				...encodeLabel(1) // DESC_TRUE
			])

			const decoded = decodeMexArgo(payload)
			expect(decoded.data).toEqual({ name: 'chan', ok: true })
			expect(decoded.errors).toEqual([])
		})

		it('supports null-terminated strings when FLAG_NULL_TERMINATED_STRINGS is set', () => {
			const strBlock = Buffer.from('ok\0yes\0', 'utf8')
			const core = [2, 1, 2, 4, 3].flatMap(encodeLabel)
			const payload = buildArgoMessage(0x12, [strBlock, core])
			expect(decodeMexArgo(payload).data).toEqual({ ok: 'yes' })
		})
	})

	describe('executeWMexQuery integration', () => {
		it('returns metadata from an Argo reply with format="argo"', async () => {
			const query = async () => argoReply(Buffer.from(METADATA_ARGO_HEX, 'hex'))
			const result = await executeWMexQuery<{ id: string }>(
				{ input: { key: '120363000000000000@newsletter', type: 'JID' } },
				'6563316087068696',
				'xwa2_newsletter',
				query,
				() => 'tag-1'
			)
			expect(result.id).toBe('120363000000000000@newsletter')
		})

		it('detects binary Argo replies even if format attribute is omitted', async () => {
			const query = async () => argoReply(Buffer.from(REACHOUT_TIMELOCK_B64, 'base64'), {})
			const result = await executeWMexQuery<{ is_active: boolean }>(
				{},
				'23983697327930364',
				'xwa2_fetch_account_reachout_timelock',
				query,
				() => 'tag-1'
			)
			expect(result.is_active).toBe(true)
		})

		it('rejects with Boom 502 on truncated error section instead of reporting success', async () => {
			// Take METADATA_ARGO_HEX and corrupt its final `0003` (0 errors, extensions absent)
			// into `0214` (1 error whose message requests 10 bytes from the exhausted String block).
			const corrupted = Buffer.from(METADATA_ARGO_HEX.slice(0, -4) + '0214', 'hex')
			const query = async () => argoReply(corrupted)
			await expect(
				executeWMexQuery({}, '6563316087068696', 'xwa2_newsletter', query, () => 'tag-1')
			).rejects.toMatchObject({
				isBoom: true,
				output: { statusCode: 502 }
			})
		})

		it('rejects with Boom 502 when a schema-typed reply has no registered wire schema', async () => {
			const query = async () => argoReply(Buffer.from(REACHOUT_TIMELOCK_B64, 'base64'))
			await expect(executeWMexQuery({}, '999999999999', 'xwa2_unknown', query, () => 'tag-1')).rejects.toMatchObject({
				isBoom: true,
				output: { statusCode: 502 },
				message: expect.stringContaining('no wire schema')
			})
		})

		it('rejects a reply without the data envelope instead of reading its fields as an answer', async () => {
			const bare = Buffer.from('AgRvawgEAgQC', 'base64') // { ok: true }
			await expect(
				executeWMexQuery(
					{},
					'1',
					'ok',
					async () => argoReply(bare),
					() => 'tag'
				)
			).rejects.toMatchObject({ output: { statusCode: 502 } })
		})

		it('rejects when a field failed but the error details are missing', async () => {
			const core = [
				0, // data present
				-3, // xwa2_newsletter: out-of-band field error
				-2, // top-level errors absent
				-2 // top-level extensions absent
			].flatMap(encodeLabel)
			const payload = buildArgoMessage(0x04, [core])
			await expect(
				executeWMexQuery(
					{},
					'6563316087068696',
					'xwa2_newsletter',
					async () => argoReply(payload),
					() => 'tag'
				)
			).rejects.toThrow('a field failed without error details')
		})

		it('rejects with Boom 502 when format="argo" carries non-binary content', async () => {
			const query = async (): Promise<BinaryNode> => ({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'result', attrs: { format: 'argo' }, content: 'not-bytes' }]
			})
			await expect(
				executeWMexQuery({}, '6563316087068696', 'xwa2_newsletter', query, () => 'tag-1')
			).rejects.toMatchObject({
				isBoom: true,
				output: { statusCode: 502 }
			})
		})

		it('keeps the JSON path unchanged for success, GraphQL errors, and invalid JSON', async () => {
			const okQuery = async (): Promise<BinaryNode> => ({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'result',
						attrs: {},
						content: Buffer.from(JSON.stringify({ data: { xwa2_newsletter: { id: '1@newsletter' } } }))
					}
				]
			})
			const result = await executeWMexQuery<{ id: string }>(
				{},
				'6563316087068696',
				'xwa2_newsletter',
				okQuery,
				() => 'tag-1'
			)
			expect(result.id).toBe('1@newsletter')

			const errQuery = async (): Promise<BinaryNode> => ({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'result',
						attrs: {},
						content: Buffer.from(JSON.stringify({ errors: [{ message: 'denied', extensions: { error_code: 403 } }] }))
					}
				]
			})
			await expect(
				executeWMexQuery({}, '6563316087068696', 'xwa2_newsletter', errQuery, () => 'tag-1')
			).rejects.toMatchObject({ isBoom: true, output: { statusCode: 403 } })

			const badJsonQuery = async (): Promise<BinaryNode> => ({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'result', attrs: {}, content: Buffer.from('not json') }]
			})
			await expect(
				executeWMexQuery({}, '6563316087068696', 'xwa2_newsletter', badJsonQuery, () => 'tag-1')
			).rejects.toThrow(SyntaxError)
		})
	})

	describe('malformed and adversarial inputs', () => {
		it('rejects empty payloads, header continuations, long user flags, and missing core segments', () => {
			expect(() => decodeMexArgo(new Uint8Array(0))).toThrow(/empty/)
			expect(() => decodeMexArgo(new Uint8Array([0x80, 0x00]))).toThrow(/header continuation/)
			expect(() => decodeMexArgo(new Uint8Array([0x40, ...new Array(18).fill(0x01)]))).toThrow(/user flags too long/)
			expect(() => decodeMexArgo(new Uint8Array([0x04]))).toThrow(/missing core/)
		})

		it('rejects truncated and overflowing varints', () => {
			expect(() => decodeMexArgo(new Uint8Array([0x03, 0x80]))).toThrow(/unexpected end of varint/)
			// 9 continuation bytes -> exceeds MAX_VARINT_BYTES
			expect(() => decodeMexArgo(new Uint8Array([0x03, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]))).toThrow(
				/varint/
			)
		})

		it('rejects truncated segment lengths and out-of-bounds reads', () => {
			// Header 0x02, segment claims 50 bytes but only 2 remain.
			expect(() => decodeMexArgo(new Uint8Array([0x02, ...encodeLabel(50), 0x01, 0x02]))).toThrow(/past end of buffer/)
			// Truncated reachout timelock payload.
			const full = Buffer.from(REACHOUT_TIMELOCK_B64, 'base64')
			expect(() => decodeMexArgo(full.subarray(0, full.length - 3), '23983697327930364')).toThrow()
		})

		it('rejects huge collection counts without attempting unbounded allocation', () => {
			// Inline self-describing DESC_LIST with count = 1_000_000_000
			const hugeList = new Uint8Array([0x03, ...encodeLabel(3), ...encodeLabel(1_000_000_000)])
			expect(() => decodeMexArgo(hugeList)).toThrow(/invalid list length/)

			// Inline self-describing DESC_OBJECT with count = 1_000_000_000
			const hugeObj = new Uint8Array([0x03, ...encodeLabel(2), ...encodeLabel(1_000_000_000)])
			expect(() => decodeMexArgo(hugeObj)).toThrow(/invalid object size/)

			// Schema-typed ARRAY with count = 1_000_000_000
			const arrSchema: WireSchema = { type: 'ARRAY', of: { type: 'BOOLEAN' } }
			const hugeArr = new Uint8Array([0x01, ...encodeLabel(1_000_000_000)])
			expect(() => decodeMexArgoWithWire(hugeArr, arrSchema)).toThrow(/invalid array length/)
		})

		it('rejects excessive nesting depth instead of overflowing the call stack', () => {
			// 80 nested DESC_LIST(1) markers: [DESC_LIST, 1] x 80 + DESC_NULL
			const body: number[] = [0x03]
			for (let i = 0; i < 80; i++) {
				body.push(...encodeLabel(3), ...encodeLabel(1))
			}

			body.push(...encodeLabel(-1))
			expect(() => decodeMexArgo(new Uint8Array(body))).toThrow(/nesting depth/)
		})

		it('rejects out-of-range back-references and back-references under FLAG_NO_DEDUPLICATION', () => {
			// Self-describing string with backref -4 when nothing has been seen yet.
			const badBackref = buildArgoMessage(0x02, [new Uint8Array(0), [4, -4].flatMap(encodeLabel)])
			expect(() => decodeMexArgo(badBackref)).toThrow(/out of range/)

			// Same valid string followed by backref -4, but with FLAG_NO_DEDUPLICATION (0x20) set.
			const noDedupe = buildArgoMessage(0x22, [Buffer.from('a', 'utf8'), [3, 2, 4, 1, 4, -4].flatMap(encodeLabel)])
			expect(() => decodeMexArgo(noDedupe)).toThrow(/unexpected string label/)
		})

		it('rejects missing null terminator when FLAG_NULL_TERMINATED_STRINGS is set', () => {
			const missingNul = buildArgoMessage(0x12, [Buffer.from('ab', 'utf8'), [4, 2].flatMap(encodeLabel)])
			expect(() => decodeMexArgo(missingNul)).toThrow(/unexpected end of buffer/)

			const nonZeroTerminator = buildArgoMessage(0x12, [Buffer.from('abX', 'utf8'), [4, 2].flatMap(encodeLabel)])
			expect(() => decodeMexArgo(nonZeroTerminator)).toThrow(/null terminator/)
		})

		it('rejects trailing bytes in core, blocks, or unread segments, and invalid booleans', () => {
			const timelock = Buffer.from(REACHOUT_TIMELOCK_B64, 'base64')
			// Schema that ignores all fields leaves bytes behind.
			const emptySchema: WireSchema = {
				type: 'RECORD',
				fields: [{ name: 'data', of: { type: 'NULLABLE', of: { type: 'RECORD', fields: [] } }, omittable: false }]
			}
			expect(() => decodeMexArgoWithWire(timelock, emptySchema)).toThrow(/trailing byte/)

			// Corrupt boolean label `is_active` from 1 (0x02) to 2 (0x04).
			const badBool = Uint8Array.from(timelock)
			badBool[badBool.length - 5] = 0x04
			expect(() => decodeMexArgo(badBool, '23983697327930364')).toThrow(/invalid boolean label 2/)
		})

		it('does not pollute Object.prototype on __proto__ keys in self-describing objects', () => {
			const strBlock = Buffer.from('__proto__polluted', 'utf8')
			// { "__proto__": { "polluted": true } }
			const core = [2, 1, 9, 2, 1, 8, 1].flatMap(encodeLabel)
			const payload = buildArgoMessage(0x02, [strBlock, core])

			const decoded = decodeMexArgo(payload)
			expect(({} as Record<string, unknown>).polluted).toBeUndefined()
			expect(Object.prototype.hasOwnProperty.call(decoded.data, '__proto__')).toBe(true)
		})
	})
})
