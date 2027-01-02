import { isSignalError } from 'libsignal'
import { initAuthCreds } from '../../Utils/auth-utils'
import { Curve } from '../../Utils/crypto'
import { encodeBigEndian } from '../../Utils/generics'
import { parseAndInjectE2ESessions, xmppPreKey, xmppSignedPreKey } from '../../Utils/signal'
import type { BinaryNode } from '../../WABinary'
import { openInMemory } from '../TestUtils/signal-side'

type Edit = (node: BinaryNode) => BinaryNode | undefined

const jidOf = (i: number) => `${200000000000 + i}@lid`

const makeUser = (i: number): BinaryNode => {
	const { registrationId, signedIdentityKey, signedPreKey } = initAuthCreds()
	return {
		tag: 'user',
		attrs: { jid: jidOf(i) },
		content: [
			{ tag: 'registration', attrs: {}, content: encodeBigEndian(registrationId) },
			{ tag: 'identity', attrs: {}, content: signedIdentityKey.public },
			xmppPreKey(Curve.generateKeyPair(), 1),
			xmppSignedPreKey(signedPreKey)
		]
	}
}

const without: Edit = () => undefined
const withContent =
	(content: BinaryNode['content']): Edit =>
	node => ({ ...node, content })
/** changes the node at the path */
const at =
	([tag, ...path]: string[], edit: Edit): Edit =>
	node => ({
		...node,
		content: (node.content as BinaryNode[]).flatMap(
			child => (child.tag !== tag ? child : (path.length ? at(path, edit) : edit)(child)) ?? []
		)
	})
const withJid =
	(jid?: string): Edit =>
	node => ({ ...node, attrs: (jid === undefined ? {} : { jid }) as BinaryNode['attrs'] })

describe.each([
	['one address per name', false],
	['LID layout', true]
])('keys of a device that are incomplete or malformed (%s)', (_, lidLayout) => {
	it.each<[string, Edit]>([
		['no registration ID', at(['registration'], without)],
		['an empty registration ID', at(['registration'], withContent(Buffer.alloc(0)))],
		['no identity', at(['identity'], without)],
		['an identity of the wrong size', at(['identity'], withContent(Buffer.alloc(31, 1)))],
		['no signed pre-key', at(['skey'], without)],
		['an empty signed pre-key', at(['skey'], withContent(undefined))],
		['a signed pre-key without ID', at(['skey', 'id'], without)],
		['a signed pre-key without value', at(['skey', 'value'], without)],
		['a signed pre-key without signature', at(['skey', 'signature'], without)],
		['a one-time key without ID', at(['key', 'id'], without)],
		['a one-time key without value', at(['key', 'value'], without)],
		['no content', withContent(undefined)],
		['no JID', withJid()],
		['an empty JID', withJid('')],
		['a JID without user', withJid('@lid')],
		['a JID without server', withJid('abc')],
		['a hosted device with another server', withJid('200000000002:99@lid')],
		['a JID with an empty server', withJid('200000000002@')],
		['a device that is no number', withJid('200000000002:x@lid')],
		['a negative device', withJid('200000000002:-1@lid')],
		['a device number that is too large', withJid('200000000002:4294967297@lid')]
	])('%s: fails for this device only', async (_, edit) => {
		const { repository } = openInMemory(lidLayout)
		const users = Array.from({ length: 5 }, (_, i) => makeUser(i))
		users[2] = edit(users[2]!)!
		const withoutKeys = new Set(users.map((_, i) => jidOf(i)))
		const answer = { tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] }

		const error = await parseAndInjectE2ESessions(answer, repository, true, withoutKeys).then(
			() => undefined,
			(err: unknown) => err
		)
		expect(error).toBeInstanceOf(Error)
		expect([...withoutKeys]).toEqual([jidOf(2)])
		const sessions = await Promise.all(users.map((_, i) => repository.validateSession(jidOf(i))))
		expect(sessions.map(({ exists }) => exists)).toEqual([true, true, false, true, true])
	})

	it('reports a store that fails as such', async () => {
		const { repository, store } = openInMemory(lidLayout)
		store.set = async () => {
			throw new Error('disk full')
		}

		const answer = { tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: [makeUser(0), makeUser(1)] }] }
		const withoutKeys = new Set([jidOf(0), jidOf(1)])
		const error = await parseAndInjectE2ESessions(answer, repository, true, withoutKeys).catch((err: unknown) => err)
		expect(error).toEqual(new Error('disk full'))
		expect(isSignalError(error)).toBe(false)
		expect(withoutKeys.size).toBe(0)
	})
})
