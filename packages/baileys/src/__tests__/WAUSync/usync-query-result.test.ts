import type { BinaryNode } from '../../WABinary'
import { USyncQuery } from '../../WAUSync'

const reply = (result: BinaryNode[]): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'usync',
			attrs: {},
			content: [
				{ tag: 'result', attrs: {}, content: result },
				{ tag: 'list', attrs: {}, content: [] }
			]
		}
	]
})

describe('USyncQuery result', () => {
	const query = new USyncQuery().withContactProtocol().withDeviceProtocol().withLIDProtocol()

	it('reads the error and the refresh interval of each protocol', () => {
		const parsed = query.parseUSyncQueryResult(
			reply([
				{
					tag: 'contact',
					attrs: {},
					content: [{ tag: 'error', attrs: { code: '429', text: 'rate-overlimit', backoff: '120' } }]
				},
				{ tag: 'devices', attrs: { refresh: '86400' } },
				{ tag: 'lid', attrs: {} }
			])
		)

		expect(parsed?.errors).toEqual({ contact: { code: 429, text: 'rate-overlimit', backoff: 120 } })
		expect(parsed?.refresh).toEqual({ devices: 86400 })
	})

	it('leaves both out when the server refused nothing', () => {
		expect(query.parseUSyncQueryResult(reply([]))).toEqual({ list: [], sideList: [] })
	})
})
