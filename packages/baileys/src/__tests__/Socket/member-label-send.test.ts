import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { GroupMetadata, MemberLabelOptions } from '../../Types'

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({ encodeFrame: (data: Uint8Array) => data })
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { unpadRandomMax16 } = await import('../../Utils/generics')
const { decodeBinaryNode, getBinaryNodeChild } = await import('../../WABinary')
const { proto } = await import('protococktail')
const { publishHistoryMemberLabels } = await import('../../Utils/member-label')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'

/** Sets a label in GROUP, where we are alone, and returns the label the group message carried */
const sentLabel = async (label: string, options?: MemberLabelOptions) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, name: 'Me' }
	const encrypted: Uint8Array[] = []
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		auth: { creds, keys: { get: async () => ({}), set: async () => {} } as never },
		userDevicesCache: {
			get: <T>() => [] as T,
			set: async () => {},
			del: async () => {},
			flushAll: async () => {}
		},
		cachedGroupMetadata: async () =>
			({
				id: GROUP,
				subject: 'g',
				owner: undefined,
				addressingMode: 'pn',
				participants: []
			}) as unknown as GroupMetadata,
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			encryptGroupMessage: async ({ data }) => {
				encrypted.push(data)
				return { ciphertext: new Uint8Array([1]), senderKeyDistributionMessage: new Uint8Array([2]) }
			}
		})
	})

	try {
		await sock.updateMemberLabel(GROUP, label, options)
		expect(encrypted).toHaveLength(1)
		const [frame] = (sock.ws as unknown as FakeSocketClient).sent
		const node = await decodeBinaryNode(Buffer.from(frame!))
		expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({
			appdata: 'member_tag',
			tag_reason: label ? 'user_update' : 'user_delete'
		})
		const { protocolMessage } = proto.Message.decode(unpadRandomMax16(encrypted[0]!))
		expect(protocolMessage!.type).toBe(proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE)
		const { memberLabel } = protocolMessage!
		// no event told about the new tag, so a history snapshot of it is news, and an older one is not
		const fromHistory: unknown[] = []
		sock.ev.on('group.member-tag.update', update => fromHistory.push(update))
		const snapshot = (memberLabel: object) =>
			publishHistoryMemberLabels(sock.ev, [
				{ id: GROUP, participant: [{ userJid: '5511999999999@s.whatsapp.net', memberLabel }] }
			] as never)
		snapshot({ label: 'Old', labelTimestamp: Number(memberLabel!.labelTimestamp) - 1 })
		expect(fromHistory).toEqual([])
		snapshot(memberLabel!)
		expect(fromHistory).toHaveLength(1)
		return proto.MemberLabel.toObject(memberLabel! as never)
	} finally {
		await sock.end(undefined)
	}
}

describe('updateMemberLabel', () => {
	it.each(['Moderator', ''])('sends the admin badge with the label "%s"', async label => {
		expect(await sentLabel(label, { showAdminBadge: true })).toMatchObject({ label, showAdminBadge: true })
	})

	it.each([[undefined], [{}], [{ showAdminBadge: false }]])('leaves the admin badge out for %j', async options => {
		const label = await sentLabel('Moderator', options)
		expect(label).toMatchObject({ label: 'Moderator' })
		expect(label).not.toHaveProperty('showAdminBadge')
	})
})
