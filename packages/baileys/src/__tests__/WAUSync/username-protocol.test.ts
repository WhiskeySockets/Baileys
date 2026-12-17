import { USyncUsernameProtocol } from '../../WAUSync'

describe('USyncUsernameProtocol', () => {
	const protocol = new USyncUsernameProtocol()

	it('reads a username sent as raw bytes', () => {
		expect(protocol.parser({ tag: 'username', attrs: {}, content: Buffer.from('john.doe') })).toBe('john.doe')
	})

	it('reads a username sent as a string', () => {
		expect(protocol.parser({ tag: 'username', attrs: {}, content: 'john.doe' })).toBe('john.doe')
	})

	it('returns null for an empty username', () => {
		expect(protocol.parser({ tag: 'username', attrs: {} })).toBeNull()
		expect(protocol.parser({ tag: 'username', attrs: {}, content: Buffer.alloc(0) })).toBeNull()
	})
})
