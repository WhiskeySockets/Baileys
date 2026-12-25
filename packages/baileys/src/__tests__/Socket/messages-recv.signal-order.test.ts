import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import makeWASocket from '../../Socket'
import type { SignalAuthState, SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import type { BinaryNode } from '../../WABinary'

const GROUP = '120363000000000001@g.us'
const GROUP2 = '120363000000000002@g.us'
const ALICE = '100000000000001@lid'
const ALICE_DEV2 = '100000000000001:2@lid'
const ALICE_PN = '15550000001@s.whatsapp.net'
const BOB = '100000000000002@lid'
const BOB_PN = '15550000002:0@s.whatsapp.net'
const BOB_PN_BARE = '15550000002@s.whatsapp.net'
const BOB_DEV2 = '100000000000002:2@lid'
const BOB_DEV3 = '100000000000002:3@lid'
const CAROL = '100000000000003@lid'
/** Signal sessions keep the keys of 5 earlier turns of a conversation */
const TURNS = 8

const logger = P({ level: 'silent' })
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

type StoreHooks = {
	onGet?: (type: string, ids: string[]) => Promise<void> | void
}

const makeStore = (hooks?: StoreHooks): SignalKeyStore => {
	const rows = new Map<string, unknown>()
	return {
		get: async (type, ids) => {
			if (hooks?.onGet) await hooks.onGet(type, ids)
			return Object.fromEntries(
				ids.filter(id => rows.has(`${type}:${id}`)).map(id => [id, rows.get(`${type}:${id}`)])
			) as never
		},
		set: async (data: SignalDataSet) => {
			for (const [type, bucket] of Object.entries(data)) {
				for (const [id, value] of Object.entries(bucket ?? {})) {
					if (value === null) rows.delete(`${type}:${id}`)
					else rows.set(`${type}:${id}`, value)
				}
			}
		}
	}
}

const encode = (message: proto.IMessage) => Buffer.concat([proto.Message.encode(message).finish(), Buffer.from([1])])

const makePeer = async (
	me: { id: string; lid: string },
	target: { jid: string; creds: ReturnType<typeof initAuthCreds>; preKey: { id: number; public: Uint8Array } }
) => {
	const peerCreds = initAuthCreds()
	peerCreds.me = me
	const peerAuth: SignalAuthState = {
		creds: peerCreds,
		keys: addTransactionCapability(makeStore(), logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	}
	const repo = makeLibSignalRepository(peerAuth, logger)
	await repo.injectE2ESession({
		jid: target.jid,
		session: {
			registrationId: target.creds.registrationId,
			identityKey: generateSignalPubKey(target.creds.signedIdentityKey.public),
			preKey: { keyId: target.preKey.id, publicKey: generateSignalPubKey(target.preKey.public) },
			signedPreKey: {
				keyId: target.creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(target.creds.signedPreKey.keyPair.public),
				signature: target.creds.signedPreKey.signature
			}
		}
	})
	return repo
}

const setup = async (storeHooks?: StoreHooks) => {
	const creds = initAuthCreds()
	creds.me = { id: BOB_PN, lid: BOB }
	const keys = makeStore(storeHooks)
	const preKeys = [1, 2, 3, 4, 5].map(id => ({ id, pair: Curve.generateKeyPair() }))
	await keys.set({
		'pre-key': Object.fromEntries(preKeys.map(({ id, pair }) => [id, pair]))
	})
	const sock = makeWASocket({
		auth: { creds, keys },
		logger,
		autoConnect: false,
		markOnlineOnConnect: false,
		defaultQueryTimeoutMs: 50
	})
	// Disable USync network lookup when running offline with autoConnect: false
	;(sock.signalRepository.lidMapping as unknown as { pnToLIDFunc?: undefined }).pnToLIDFunc = undefined

	const upserts = new Map<string, boolean>()
	const upsertOrder: string[] = []
	sock.ev.on('messages.upsert', ({ messages }) => {
		for (const msg of messages) {
			upserts.set(msg.key.id!, msg.message?.conversation === msg.key.id && !msg.messageStubType)
			upsertOrder.push(msg.key.id!)
		}
	})

	const alice = await makePeer(
		{ id: '15550000001:0@s.whatsapp.net', lid: ALICE },
		{ jid: BOB, creds, preKey: { id: 1, public: preKeys[0]!.pair.public } }
	)

	const receive = (attrs: { [key: string]: string }, content: BinaryNode[]) =>
		sock.ws.emit('CB:message', {
			tag: 'message',
			attrs: { type: 'text', t: Math.floor(Date.now() / 1000).toString(), ...attrs },
			content
		} satisfies BinaryNode)

	return {
		sock,
		creds,
		preKeys,
		alice,
		upserts,
		upsertOrder,
		receive,
		receiveDirect: async (id: string, opts?: { from?: string; extraAttrs?: { [key: string]: string } }) => {
			const { type, ciphertext } = await alice.encryptMessage({ jid: BOB, data: encode({ conversation: id }) })
			receive({ id, from: opts?.from ?? ALICE, ...opts?.extraAttrs }, [
				{ tag: 'enc', attrs: { v: '2', type }, content: ciphertext }
			])
		},
		/** a group message that brings Alice's sender key, as the first one after a member left does */
		receiveGroupWithNewKey: async (
			id: string,
			opts?: { group?: string; participant?: string; extraAttrs?: { [key: string]: string } }
		) => {
			const group = opts?.group ?? GROUP
			const participant = opts?.participant ?? ALICE
			const { senderKeyDistributionMessage, ciphertext } = await alice.encryptGroupMessage({
				group,
				meId: participant,
				data: encode({ conversation: id })
			})
			const key = await alice.encryptMessage({
				jid: BOB,
				data: encode({
					senderKeyDistributionMessage: {
						groupId: group,
						axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage
					}
				})
			})
			receive({ id, from: group, participant, ...opts?.extraAttrs }, [
				{ tag: 'enc', attrs: { v: '2', type: key.type }, content: key.ciphertext },
				{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: ciphertext }
			])
		},
		receiveGroupPlain: async (
			id: string,
			opts?: { group?: string; participant?: string; extraAttrs?: { [key: string]: string } }
		) => {
			const group = opts?.group ?? GROUP
			const participant = opts?.participant ?? ALICE
			const { ciphertext } = await alice.encryptGroupMessage({
				group,
				meId: participant,
				data: encode({ conversation: id })
			})
			receive({ id, from: group, participant, ...opts?.extraAttrs }, [
				{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: ciphertext }
			])
		},
		reply: async (toJid = ALICE) => {
			const { type, ciphertext } = await sock.signalRepository.encryptMessage({
				jid: toJid,
				data: encode({ conversation: 'reply' })
			})
			await alice.decryptMessage({ jid: BOB, type, ciphertext })
		},
		/** whether the message was decrypted; undefined when it did not arrive in time */
		waitFor: async (id: string, ms: number) => {
			for (const end = Date.now() + ms; Date.now() < end && !upserts.has(id); await sleep(5)) sock.ev.flush()
			return upserts.get(id)
		}
	}
}

describe('inbound Signal session ordering across chats', () => {
	it('reads a new sender key that waited in a busy group while the direct chat went on, and follow-up skmsg', async () => {
		const { sock, receiveDirect, receiveGroupWithNewKey, receiveGroupPlain, reply, waitFor } = await setup()
		try {
			await receiveDirect('HELLO')
			expect(await waitFor('HELLO', 2000)).toBe(true)
			await reply()

			// earlier messages of the group are still being handled
			let release!: () => void
			void sock.messageMutex.mutex(GROUP, () => new Promise<void>(resolve => (release = resolve)))
			await receiveGroupWithNewKey('GROUP')
			await receiveGroupPlain('GROUP_NEXT')
			await sleep(50)

			for (let turn = 0; turn < TURNS; turn++) {
				await receiveDirect(`DIRECT${turn}`)
				expect(await waitFor(`DIRECT${turn}`, 2000)).toBe(true)
				await reply()
			}

			// A hung or slow group handler must not block the sender's direct chat.
			for (let turn = 0; turn < TURNS; turn++) {
				expect(await waitFor(`DIRECT${turn}`, 10)).toBe(true)
			}

			release()
			expect(await waitFor('GROUP', 2000)).toBe(true)
			expect(await waitFor('GROUP_NEXT', 2000)).toBe(true)
		} finally {
			await sock.end(undefined)
		}
	})

	it('does not let a hung direct-chat handler block the sender in a group', async () => {
		const { sock, receiveDirect, receiveGroupWithNewKey, reply, waitFor } = await setup()
		try {
			await receiveDirect('HELLO')
			expect(await waitFor('HELLO', 2000)).toBe(true)
			await reply()

			// Direct chat handler hangs on an earlier message
			let releaseDm!: () => void
			void sock.messageMutex.mutex(ALICE, () => new Promise<void>(resolve => (releaseDm = resolve)))
			await receiveDirect('DM_QUEUED')
			await sleep(30)

			// Group SKDM from Alice must decrypt and emit without waiting for the hung DM handler
			await receiveGroupWithNewKey('GROUP_UNBLOCKED')
			expect(await waitFor('GROUP_UNBLOCKED', 2000)).toBe(true)

			releaseDm()
			expect(await waitFor('DM_QUEUED', 2000)).toBe(true)
		} finally {
			await sock.end(undefined)
		}
	})

	it('leaves the keys of a waiting message unused until its chat gets to it', async () => {
		const { sock, receiveDirect, reply, waitFor } = await setup()
		try {
			await receiveDirect('HELLO')
			expect(await waitFor('HELLO', 2000)).toBe(true)
			await reply()

			const decryptMessage = jest.spyOn(sock.signalRepository, 'decryptMessage')
			let release!: () => void
			void sock.messageMutex.mutex(ALICE, () => new Promise<void>(resolve => (release = resolve)))
			await receiveDirect('WAITING')
			await receiveDirect('WAITING_TOO')
			await sleep(50)
			// after a crash now, the server's second copy must still be readable
			expect(decryptMessage).not.toHaveBeenCalled()

			release()
			expect(await waitFor('WAITING', 2000)).toBe(true)
			expect(await waitFor('WAITING_TOO', 2000)).toBe(true)
			expect(decryptMessage).toHaveBeenCalledTimes(2)
		} finally {
			await sock.end(undefined)
		}
	})

	it('preserves per-chat emission order when an earlier decrypt finishes slower than a later one', async () => {
		let delayCarol = false
		let releaseCarol!: () => void
		const carolGate = new Promise<void>(resolve => (releaseCarol = resolve))
		const { sock, creds, preKeys, receive, receiveGroupWithNewKey, upsertOrder, waitFor } = await setup({
			onGet: async (type, ids) => {
				if (delayCarol && type === 'session' && ids.some(id => id.startsWith('100000000000003'))) {
					delayCarol = false
					await carolGate
				}
			}
		})
		try {
			const carol = await makePeer(
				{ id: '15550000003:0@s.whatsapp.net', lid: CAROL },
				{ jid: BOB, creds, preKey: { id: 2, public: preKeys[1]!.pair.public } }
			)

			delayCarol = true
			const { senderKeyDistributionMessage, ciphertext } = await carol.encryptGroupMessage({
				group: GROUP,
				meId: CAROL,
				data: encode({ conversation: 'CAROL_FIRST' })
			})
			const key = await carol.encryptMessage({
				jid: BOB,
				data: encode({
					senderKeyDistributionMessage: {
						groupId: GROUP,
						axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage
					}
				})
			})
			receive({ id: 'CAROL_FIRST', from: GROUP, participant: CAROL }, [
				{ tag: 'enc', attrs: { v: '2', type: key.type }, content: key.ciphertext },
				{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: ciphertext }
			])
			await receiveGroupWithNewKey('ALICE_SECOND')
			await sleep(50)

			// ALICE_SECOND already decrypted, but must not emit before CAROL_FIRST in the same chat
			expect(upsertOrder).not.toContain('ALICE_SECOND')

			releaseCarol()
			expect(await waitFor('CAROL_FIRST', 2000)).toBe(true)
			expect(await waitFor('ALICE_SECOND', 2000)).toBe(true)
			expect(upsertOrder.indexOf('CAROL_FIRST')).toBeLessThan(upsertOrder.indexOf('ALICE_SECOND'))
		} finally {
			await sock.end(undefined)
		}
	})

	it('orders PN and LID messages of the same person when mapped and across a live PN-to-LID move', async () => {
		let pausePnDecrypt = false
		let releasePnDecrypt!: () => void
		const pnGate = new Promise<void>(resolve => (releasePnDecrypt = resolve))
		const { sock, receiveDirect, receiveGroupWithNewKey, reply, waitFor } = await setup({
			onGet: async (type, ids) => {
				if (pausePnDecrypt && type === 'session' && ids.some(id => id === '15550000001.0')) {
					pausePnDecrypt = false
					await pnGate
				}
			}
		})
		try {
			// Start session under Alice's PN with no LID mapping stored yet
			await receiveDirect('PN_INIT', { from: ALICE_PN })
			expect(await waitFor('PN_INIT', 2000)).toBe(true)
			await reply(ALICE_PN)

			// Pause the next PN decrypt so messages queue across a PN -> LID move
			pausePnDecrypt = true
			await receiveDirect('PN_SLOW', { from: ALICE_PN })
			await sleep(20)

			// Group SKDM arrives on PN (no alt), then DM arrives on LID carrying sender_pn (triggers migration),
			// then another DM arrives on LID with NO sender_pn while earlier messages are still queued.
			await receiveGroupWithNewKey('PN_GROUP', { participant: ALICE_PN })
			await receiveDirect('LID_MOVE', { from: ALICE, extraAttrs: { sender_pn: ALICE_PN } })
			await receiveDirect('LID_AFTER', { from: ALICE })
			await sleep(30)

			releasePnDecrypt()
			expect(await waitFor('PN_SLOW', 2000)).toBe(true)
			expect(await waitFor('PN_GROUP', 2000)).toBe(true)
			expect(await waitFor('LID_MOVE', 2000)).toBe(true)
			expect(await waitFor('LID_AFTER', 2000)).toBe(true)

			// Now that the mapping is cached, PN group SKDM (no alt) and LID DMs (no alt) stay ordered too
			let releaseGroup!: () => void
			void sock.messageMutex.mutex(GROUP2, () => new Promise<void>(resolve => (releaseGroup = resolve)))
			await receiveGroupWithNewKey('MAPPED_PN_GROUP', { group: GROUP2, participant: ALICE_PN })
			await sleep(30)
			for (let turn = 0; turn < TURNS; turn++) {
				await receiveDirect(`MAPPED_LID_DM${turn}`, { from: ALICE })
				expect(await waitFor(`MAPPED_LID_DM${turn}`, 2000)).toBe(true)
				await reply(ALICE)
			}

			releaseGroup()
			expect(await waitFor('MAPPED_PN_GROUP', 2000)).toBe(true)
		} finally {
			await sock.end(undefined)
		}
	})

	it('does not let a message without alt overtake an earlier message with alt during LID migration lookup', async () => {
		let pauseAltLookup = false
		let releaseAltLookup!: () => void
		const altGate = new Promise<void>(resolve => (releaseAltLookup = resolve))
		const { sock, receiveDirect, receiveGroupWithNewKey, reply, waitFor } = await setup({
			onGet: async (type, ids) => {
				if (pauseAltLookup && type === 'lid-mapping' && ids.includes('15550000001')) {
					pauseAltLookup = false
					await altGate
				}
			}
		})
		try {
			await receiveDirect('INIT')
			expect(await waitFor('INIT', 2000)).toBe(true)
			await reply()

			// GROUP_ALT carries participant_pn (slow lid-mapping lookup); DM_NO_ALT arrives right after without alt.
			pauseAltLookup = true
			await receiveGroupWithNewKey('GROUP_ALT', { extraAttrs: { participant_pn: ALICE_PN } })
			await receiveDirect('DM_NO_ALT')
			await sleep(30)

			// DM_NO_ALT must wait for GROUP_ALT rather than overtaking during the lid-mapping await
			expect(await waitFor('DM_NO_ALT', 30)).toBeUndefined()

			releaseAltLookup()
			expect(await waitFor('GROUP_ALT', 2000)).toBe(true)
			expect(await waitFor('DM_NO_ALT', 2000)).toBe(true)
		} finally {
			await sock.end(undefined)
		}
	})

	it('does not block other senders of a group while the address of one is looked up', async () => {
		let isHeld = false
		let releaseLookup!: () => void
		const lookup = new Promise<void>(resolve => (releaseLookup = resolve))
		const { sock, creds, preKeys, receive, receiveGroupWithNewKey, receiveGroupPlain, upsertOrder, waitFor } =
			await setup({
				onGet: async (type, ids) => {
					if (isHeld && type === 'lid-mapping' && ids.some(id => id.startsWith('15550000001'))) await lookup
				}
			})
		try {
			const carol = await makePeer(
				{ id: '15550000003:0@s.whatsapp.net', lid: CAROL },
				{ jid: BOB, creds, preKey: { id: 2, public: preKeys[1]!.pair.public } }
			)
			isHeld = true
			await receiveGroupWithNewKey('ALICE', { extraAttrs: { participant_pn: ALICE_PN } })
			// has no Signal session of its own, but needs the sender key of the first
			await receiveGroupPlain('ALICE_NEXT')
			const { type, ciphertext } = await carol.encryptMessage({ jid: BOB, data: encode({ conversation: 'CAROL' }) })
			receive({ id: 'CAROL', from: GROUP, participant: CAROL }, [
				{ tag: 'enc', attrs: { v: '2', type }, content: ciphertext }
			])
			expect(await waitFor('CAROL', 1000)).toBe(true)
			expect(upsertOrder).toEqual(['CAROL'])

			releaseLookup()
			expect(await waitFor('ALICE', 2000)).toBe(true)
			expect(await waitFor('ALICE_NEXT', 2000)).toBe(true)
			expect(upsertOrder).toEqual(['CAROL', 'ALICE', 'ALICE_NEXT'])
		} finally {
			releaseLookup()
			await sock.end(undefined)
		}
	})

	it('does not block another device of the same person when one device is slow', async () => {
		const { sock, creds, preKeys, receive, receiveDirect, waitFor } = await setup()
		try {
			// Mapping already exists so device 2's sender_pn does not trigger a full-account migrateSession across device 0
			await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: ALICE, pn: ALICE_PN }])
			const aliceDev2 = await makePeer(
				{ id: '15550000001:2@s.whatsapp.net', lid: ALICE_DEV2 },
				{ jid: BOB, creds, preKey: { id: 2, public: preKeys[1]!.pair.public } }
			)

			// Pause only Alice device 0's decryption inside sessionDecryptMutex
			let releaseDev0!: () => void
			const dev0Gate = new Promise<void>(resolve => (releaseDev0 = resolve))
			const origDecrypt = sock.signalRepository.decryptMessage.bind(sock.signalRepository)
			let pausedOnce = false
			sock.signalRepository.decryptMessage = async opts => {
				if (!pausedOnce && opts.jid === ALICE) {
					pausedOnce = true
					await dev0Gate
				}

				return origDecrypt(opts)
			}

			await receiveDirect('DEV0_SLOW')
			await sleep(20)

			// Device 2 has its own Signal session and must not wait for device 0's decrypt
			const enc = await aliceDev2.encryptMessage({ jid: BOB, data: encode({ conversation: 'DEV2_FAST' }) })
			receive({ id: 'DEV2_FAST', from: ALICE_DEV2 }, [
				{ tag: 'enc', attrs: { v: '2', type: enc.type }, content: enc.ciphertext }
			])

			expect(await waitFor('DEV2_FAST', 2000)).toBe(true)
			releaseDev0()
			expect(await waitFor('DEV0_SLOW', 2000)).toBe(true)
		} finally {
			await sock.end(undefined)
		}
	})

	it('keeps our own companion devices independent and unblocked by a hung chat handler', async () => {
		const { sock, creds, preKeys, receive, waitFor } = await setup()
		try {
			const meDev2 = await makePeer(
				{ id: '15550000002:2@s.whatsapp.net', lid: BOB_DEV2 },
				{ jid: BOB, creds, preKey: { id: 3, public: preKeys[2]!.pair.public } }
			)
			const meDev3 = await makePeer(
				{ id: '15550000002:3@s.whatsapp.net', lid: BOB_DEV3 },
				{ jid: BOB, creds, preKey: { id: 4, public: preKeys[3]!.pair.public } }
			)

			// Companion device 2 decrypt pauses; companion device 3 must proceed immediately
			let releaseMeDev2!: () => void
			const meDev2Gate = new Promise<void>(resolve => (releaseMeDev2 = resolve))
			const origDecrypt = sock.signalRepository.decryptMessage.bind(sock.signalRepository)
			let pausedOnce = false
			sock.signalRepository.decryptMessage = async opts => {
				if (!pausedOnce && opts.jid === BOB_DEV2) {
					pausedOnce = true
					await meDev2Gate
				}

				return origDecrypt(opts)
			}

			const enc2 = await meDev2.encryptMessage({ jid: BOB, data: encode({ conversation: 'ME_DEV2' }) })
			receive({ id: 'ME_DEV2', from: BOB_DEV2, recipient: ALICE }, [
				{ tag: 'enc', attrs: { v: '2', type: enc2.type }, content: enc2.ciphertext }
			])
			await sleep(20)

			const enc3 = await meDev3.encryptMessage({ jid: BOB, data: encode({ conversation: 'ME_DEV3' }) })
			receive({ id: 'ME_DEV3', from: BOB_DEV3, recipient: CAROL }, [
				{ tag: 'enc', attrs: { v: '2', type: enc3.type }, content: enc3.ciphertext }
			])
			expect(await waitFor('ME_DEV3', 2000)).toBe(true)

			releaseMeDev2()
			expect(await waitFor('ME_DEV2', 2000)).toBe(true)

			// A hung handler in one chat (e.g. peer history sync) must not block our own device in another chat
			let releasePeer!: () => void
			void sock.messageMutex.mutex(BOB_PN_BARE, () => new Promise<void>(resolve => (releasePeer = resolve)))
			const encPeer = await meDev2.encryptMessage({ jid: BOB, data: encode({ conversation: 'ME_PEER' }) })
			receive({ id: 'ME_PEER', from: BOB_DEV2, recipient: BOB_PN_BARE }, [
				{ tag: 'enc', attrs: { v: '2', type: encPeer.type }, content: encPeer.ciphertext }
			])
			await sleep(20)

			const encOther = await meDev2.encryptMessage({ jid: BOB, data: encode({ conversation: 'ME_OTHER' }) })
			receive({ id: 'ME_OTHER', from: BOB_DEV2, recipient: GROUP2 }, [
				{ tag: 'enc', attrs: { v: '2', type: encOther.type }, content: encOther.ciphertext }
			])
			expect(await waitFor('ME_OTHER', 2000)).toBe(true)

			releasePeer()
			expect(await waitFor('ME_PEER', 2000)).toBe(true)
		} finally {
			await sock.end(undefined)
		}
	})

	it('learns the LID of a sender from a group message that still waits for its chat', async () => {
		const { sock, receiveDirect, receiveGroupPlain, reply, waitFor } = await setup()
		try {
			// the session is saved under the phone number
			await receiveDirect('PN', { from: ALICE_PN })
			expect(await waitFor('PN', 2000)).toBe(true)
			await reply(ALICE_PN)

			let release!: () => void
			void sock.messageMutex.mutex(GROUP, () => new Promise<void>(resolve => (release = resolve)))
			await receiveGroupPlain('GROUP_WAITS', { extraAttrs: { participant_pn: ALICE_PN } })
			await sleep(50)

			await receiveDirect('LID')
			expect(await waitFor('LID', 2000)).toBe(true)
			release()
		} finally {
			await sock.end(undefined)
		}
	})
})
