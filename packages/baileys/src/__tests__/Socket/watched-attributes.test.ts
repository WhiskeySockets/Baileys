import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import { AbstractSocketClient, getWatchedAttributes } from '../../Socket/Client/types'

class IdleSocketClient extends AbstractSocketClient {
	isOpen = false
	isClosed = true
	isClosing = false
	isConnecting = false
	connect() {}
	close() {}
	send() {
		return false
	}
}

// the listened names are kept for the whole process, so this has a file of its own
it('looks for listeners of every name once there were too many to remember', () => {
	const ws = new IdleSocketClient(new URL('wss://localhost'), DEFAULT_CONNECTION_CONFIG)
	const listen = (from: number, to: number) => {
		for (let i = from; i < to; i++) ws.on(`CB:tag-${i},type`, () => {})
	}

	listen(0, 1_000)
	// the same ones again don't count
	listen(0, 1_000)
	expect(getWatchedAttributes('tag-1')).toEqual(new Set(['type']))
	expect(getWatchedAttributes('other')).toEqual(new Set())

	listen(1_000, 1_001)
	expect(getWatchedAttributes('tag-1')).toBeUndefined()
	expect(getWatchedAttributes('other')).toBeUndefined()
	listen(1_001, 1_002)
	expect(getWatchedAttributes('tag-1001')).toBeUndefined()
})
