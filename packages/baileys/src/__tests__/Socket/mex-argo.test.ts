import { decodeMexArgo, isBinaryArgoPayload, MEX_WIRE_SCHEMAS } from '../../Socket/mex-argo'
import { executeWMexQuery } from '../../Socket/mex'
import type { BinaryNode } from '../../WABinary'

// Schema-typed Argo reply for QueryIds.METADATA (6563316087068696), as
// returned under an Android identity: header 0x04, block segments keyed by
// GraphQL type, core segment of labels. Decodes to the same shape the JSON
// reply carries under `data.xwa2_newsletter`.
const METADATA_ARGO_HEX =
	'0440313230333633303030303030303030303030406e6577736c65747465723233310c414354495645a6013137303030303030303054657374204368616e6e656c313730303030303030302f762f707265766965772e6a70674368616e6e656c206465736372697074696f6e3137303030303030303041624364456634320e5052455649455714554e564552494649454406414c4c064f464614535542534352494245524000003a000c0014000218140100020e1c000226140c0304140000060006140003'

// Self-describing (DESC) Argo payload: no wire schema needed.
const DESC_ARGO_HEX =
	'04e601787761325f6e6577736c65747465726964313230333633303030303030303030303030406e6577736c65747465727374617465747970654143544956457468726561645f6d657461646174616e616d657465787454657374204368616e6e656c73756273637269626572735f636f756e7434323604021e040604083a0a040208080c1e040408040208081822080400'

const argoReply = (hex: string): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'result', attrs: { format: 'argo' }, content: Buffer.from(hex, 'hex') }]
})

describe('MEX Argo decoding (Android identity)', () => {
	it('detects binary Argo payloads and leaves JSON alone', () => {
		expect(isBinaryArgoPayload(Buffer.from(METADATA_ARGO_HEX, 'hex'))).toBe(true)
		expect(isBinaryArgoPayload(Buffer.from(JSON.stringify({ data: {} })))).toBe(false)
	})

	it('decodes a schema-typed newsletter metadata reply', () => {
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
					handle: null,
					subscribers_count: '42',
					verification: 'UNVERIFIED',
					settings: { reaction_codes: { value: 'ALL' } }
				},
				viewer_metadata: { mute: 'OFF', role: 'SUBSCRIBER' }
			}
		})
	})

	it('decodes a self-describing payload without a wire schema', () => {
		const decoded = decodeMexArgo(Buffer.from(DESC_ARGO_HEX, 'hex'))
		expect(decoded.data).toEqual({
			xwa2_newsletter: {
				id: '120363000000000000@newsletter',
				state: { type: 'ACTIVE' },
				thread_metadata: {
					name: { text: 'Test Channel' },
					subscribers_count: '42'
				}
			}
		})
	})

	it('executeWMexQuery returns metadata from an Argo reply instead of throwing on JSON.parse', async () => {
		const query = async () => argoReply(METADATA_ARGO_HEX)
		const result = await executeWMexQuery<{ id: string }>(
			{ input: { key: '120363000000000000@newsletter', type: 'JID' } },
			'6563316087068696',
			'xwa2_newsletter',
			query,
			() => 'tag-1'
		)
		expect(result.id).toBe('120363000000000000@newsletter')
	})


	// Schema-typed error reply: data null, one error whose extensions carry
	// error_code 403. The extensions presence marker must be consumed before
	// the DESC value, or extensions decode as `false` and the caller falls
	// back to status 400.
	const ERROR_ARGO_HEX = '041a6261646572726f725f636f646504a606160102060300000402140c03'

	// Inline self-describing reply: data decodes, then a truncated error
	// record follows, so the decoder reports errorSectionError with the
	// data preserved.
	const TRUNCATED_ERROR_ARGO_HEX =
		'06040234787761325f67726f75705f7570646174655f70726f706572747904020a7374617465080c4143544956450214'

	it('keeps extensions.error_code on a binary error reply', async () => {
		const decoded = decodeMexArgo(Buffer.from(ERROR_ARGO_HEX, 'hex'), '6563316087068696')
		expect(decoded.errors).toHaveLength(1)
		expect(decoded.errors[0].extensions).toEqual({ error_code: 403 })

		const query = async () => argoReply(ERROR_ARGO_HEX)
		await expect(
			executeWMexQuery({}, '6563316087068696', 'xwa2_newsletter', query, () => 'tag-1')
		).rejects.toMatchObject({ output: { statusCode: 403 } })
	})

	it('decodes an error with absent path and extensions as nulls', () => {
		// Inline wire reply: data null, one error, locations/path/extensions
		// all absent.
		const decoded = decodeMexArgo(Buffer.from('0203020662616403030303', 'hex'), '6563316087068696')
		expect(decoded.errors).toEqual([{ message: 'bad', locations: null, path: null, extensions: null }])
	})

	it('uses the xwa2_newsletter_subscribers root for SUBSCRIBERS', () => {
		const schema = MEX_WIRE_SCHEMAS['9783111038412085'] as {
			fields: { name: string; of: { of: { fields: { name: string }[] } } }[]
		}
		expect(schema.fields[0].of.of.fields[0].name).toBe('xwa2_newsletter_subscribers')
	})

	it('surfaces an unparsed Argo error section instead of reporting success', async () => {
		const query = async () => argoReply(TRUNCATED_ERROR_ARGO_HEX)
		await expect(
			executeWMexQuery({}, '123', 'xwa2_group_update_property', query, () => 'tag-1')
		).rejects.toMatchObject({
			data: {
				response: { state: 'ACTIVE' },
				errorSectionError: expect.stringContaining('past end of buffer')
			}
		})
	})

	it('executeWMexQuery keeps the JSON path unchanged', async () => {
		const query = async (): Promise<BinaryNode> => ({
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
		const result = await executeWMexQuery<{ id: string }>({}, '6563316087068696', 'xwa2_newsletter', query, () => 'tag-1')
		expect(result.id).toBe('1@newsletter')
	})
})
