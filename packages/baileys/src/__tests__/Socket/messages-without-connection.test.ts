import P from 'pino'
import makeWASocket from '../../Socket'
import { encodeWAMessage } from '../../Utils/generics'
import type { BinaryNode } from '../../WABinary'
import { makeSession } from '../TestUtils/session'

describe('messages handed to a socket that never connected', () => {
	it('decrypts and emits them', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
		const sock = makeWASocket({
			auth: state,
			logger: P({ level: 'silent' }),
			autoConnect: false,
			defaultQueryTimeoutMs: 50
		})
		try {
			sock.signalRepository.decryptMessage = async () => encodeWAMessage({ conversation: 'hi' }) as Uint8Array
			const received = new Promise<string>(resolve =>
				sock.ev.on('messages.upsert', ({ messages }) => resolve(messages[0]!.key.id!))
			)
			sock.ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: 'HANDED-OVER', from: '9990002@lid', type: 'text', t: '1700000000' },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('x') }]
			} satisfies BinaryNode)

			expect(await received).toBe('HANDED-OVER')
		} finally {
			await sock.end(undefined)
			await clear()
		}
	})
})
