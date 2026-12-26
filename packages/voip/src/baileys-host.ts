import { Buffer } from 'node:buffer'
import {
	assertMeId,
	type BinaryNode,
	type ConnectionState,
	decodeBinaryNode,
	DEF_TAG_PREFIX,
	encodeBinaryNode,
	encodeSignedDeviceIdentity,
	isHostedLidUser,
	isHostedPnUser,
	isLidUser,
	isPnUser,
	issueTcTokenIfNeeded,
	jidDecode,
	jidEncode,
	jidNormalizedUser,
	readTcToken,
	transferDevice,
	type WASocket
} from 'baileys'
import type { DeviceKeyPolicy, HostCallKeys, HostDeviceKey, RelayDialer, VoipHost } from './host.js'

export function createVoipHost(
	sock: WASocket,
	dialRelay: RelayDialer,
	/** Edits a stanza the engine built, before it is sent. */
	rewrite?: (node: BinaryNode) => void
): VoipHost {
	const { authState, signalRepository, ws } = sock
	const { lidMapping } = signalRepository

	const userDevices = async (users: string[]): Promise<string[]> => {
		if (!users.length) return []
		const devices = await sock.getUSyncDevices(
			users.map(user => jidNormalizedUser(user)),
			true,
			false
		)
		return [
			...new Set(
				devices
					.map(({ jid }) => jid)
					.filter(jid => !isHostedPnUser(jid) && !isHostedLidUser(jid) && jidDecode(jid)?.device !== 99)
			)
		]
	}

	const encryptForDevices = async (
		devices: string[],
		plaintext: Uint8Array,
		policy: DeviceKeyPolicy = 'skipUnverifiablePrekeys'
	): Promise<HostCallKeys> => {
		const requireAll = policy === 'requireAll'
		assertMeId(authState.creds)
		const ringDevices = [...new Set(devices)]
		if (!ringDevices.length) throw new Error('No devices to key')

		await sock.assertSessions(ringDevices)
		const account = authState.creds.account
		const deviceKeys: HostDeviceKey[] = []
		let requiresIdentity = false
		// The Rust caller already wraps and pads the call key before handing us the plaintext.
		for (const jid of ringDevices) {
			try {
				const { type, ciphertext } = await signalRepository.encryptMessage({ jid, data: plaintext })
				if (type === 'pkmsg') {
					requiresIdentity = true
					// A pkmsg is only accepted together with our device identity.
					if (!account) throw new Error('Missing call device identity')
				}

				deviceKeys.push({ jid, type, ciphertext })
			} catch (err) {
				// A key rotation every connected device must get fails as a whole.
				if (requireAll) throw err
				sock.onUnexpectedError(err instanceof Error ? err : new Error(String(err)), 'encrypting a call key')
			}
		}

		if (!deviceKeys.length) {
			throw new Error(requiresIdentity && !account ? 'Missing call device identity' : 'No devices could be keyed')
		}

		return {
			deviceKeys,
			ringDevices,
			...(requiresIdentity && account ? { deviceIdentity: encodeSignedDeviceIdentity(account, true) } : {})
		}
	}

	return {
		ownLid: () => authState.creds.me?.lid,
		ownPn: () => authState.creds.me?.id,
		isConnected: () => sock.getStatus() === 'open' && ws.isOpen,
		generateRequestId: () => sock.generateMessageTag(),

		async namespaceAlias(jid) {
			if (isHostedLidUser(jid)) {
				const lid = jidDecode(jid)
				const pn = lid && (await lidMapping.getPNForLID(jidEncode(lid.user, 'lid')))
				const user = jidDecode(pn || undefined)?.user
				return user ? transferDevice(jid, jidEncode(user, 'hosted')) : undefined
			}

			if (isLidUser(jid)) {
				return (await lidMapping.getPNForLID(jid)) ?? undefined
			}

			const pn = isHostedPnUser(jid) ? jid : jidNormalizedUser(jid)
			const lid = await lidMapping.getLIDForPN(pn)
			return lid ? transferDevice(jid, lid) : undefined
		},

		async learnIdentity(lid, pn, _offline, hasUsername) {
			// Baileys exposes no username calling privacy props. Treat the PN as private on these offers.
			if (hasUsername) return

			const lidAddress = jidDecode(lid)
			const pnAddress = jidDecode(pn)
			if (
				!lidAddress?.user ||
				!pnAddress?.user ||
				(!isLidUser(lid) && !isHostedLidUser(lid)) ||
				(!isPnUser(jidNormalizedUser(pn)) && !isHostedPnUser(pn))
			) {
				return
			}

			const lidUser = jidEncode(lidAddress.user, 'lid')
			const pnUser = jidEncode(pnAddress.user, 's.whatsapp.net')
			await lidMapping.storeLIDPNMappings([{ lid: lidUser, pn: pnUser }])
			await signalRepository.migrateSession(transferDevice(pn, isHostedPnUser(pn) ? pn : pnUser), lidUser)
		},

		async resolvePeer(jid) {
			const user = jidNormalizedUser(jid)
			if (isLidUser(user)) return user
			if (!isPnUser(user)) throw new Error('Expected a PN or LID call peer')

			let lid = await lidMapping.getLIDForPN(user)
			if (!lid) {
				await sock.getUSyncDevices([user], false, false)
				lid = await lidMapping.getLIDForPN(user)
			}

			if (!lid) throw new Error('No known LID for the call peer')
			return jidNormalizedUser(lid)
		},

		async prepareKeys(peer, plaintext) {
			const ringDevices = await userDevices([peer])
			if (!ringDevices.length) throw new Error('No callable devices for the peer')
			return encryptForDevices(ringDevices, plaintext)
		},

		userDevices,

		async groupParticipants(group) {
			const { participants } = await sock.groupMetadata(group)
			return [...new Set(participants.map(({ id }) => jidNormalizedUser(id)))]
		},

		encryptForDevices,

		decrypt: (jid, type, ciphertext) => signalRepository.decryptMessage({ jid, type, ciphertext }),

		readToken: jid => readTcToken(sock, jid),
		issueToken: jid => issueTcTokenIfNeeded(sock, jid),

		async sendNode(bytes) {
			const node = await decodeBinaryNode(Buffer.from(bytes))
			rewrite?.(node)
			await sock.sendNode(node)
		},

		watchAck(id) {
			const event = DEF_TAG_PREFIX + id
			if (ws.listenerCount(event)) throw new Error('Duplicate call request ID')

			let fail: (error: Error) => void
			const promise = new Promise<Uint8Array>((resolve, reject) => {
				const cleanup = () => {
					ws.off(event, onResponse)
					sock.ev.off('connection.update', onConnectionUpdate)
				}
				const onResponse = (node: BinaryNode) => {
					if (node.tag !== 'ack' && node.tag !== 'receipt' && node.tag !== 'iq') return

					try {
						const encoded = encodeBinaryNode(node)
						cleanup()
						resolve(encoded)
					} catch (err) {
						cleanup()
						reject(err)
					}
				}
				const onConnectionUpdate = ({ connection, lastDisconnect }: Partial<ConnectionState>) => {
					if (connection === 'close') fail(lastDisconnect?.error ?? new Error('Socket disconnected'))
				}
				fail = error => {
					cleanup()
					reject(error)
				}
				ws.on(event, onResponse)
				sock.ev.on('connection.update', onConnectionUpdate)
			})
			// The WASM caller may drop the waiter on cancellation before attaching a handler.
			void promise.catch(() => {})

			return { promise, cancel: () => fail(new Error('Call ack cancelled')) }
		},

		dialRelay
	}
}

/** The two offers of a voice chat, which share one call id. */
export type VoiceChatStage = 'wave' | 'invite'

/**
 * A voice chat is a lightweight group call, offered twice under one call id: first to every member
 * as a `wave`, then, once someone in the chat rings you, as an `invite` marked joinable. WhatsApp
 * answers an accept of the wave with error 403.
 */
export function voiceChatOffer(node: BinaryNode): { callId: string; stage: VoiceChatStage } | undefined {
	const offer = Array.isArray(node.content) ? node.content.find(child => child.tag === 'offer') : undefined
	const callId = offer?.attrs['call-id']
	if (!offer || !callId || offer.attrs.lightweight !== '1') return undefined
	return { callId, stage: offer.attrs.joinable === '1' ? 'invite' : 'wave' }
}

/** Who sends the `<ack>` for a call stanza: Baileys' generic one, or the engine's typed one. */
export type CallStanzaAck = 'baileys' | 'handled'

/** Mirrors Baileys' `CallStanzaHandler` (7.2+) structurally, so older typings still compile. */
type CallStanzaHook = (node: BinaryNode) => Promise<{ ack: CallStanzaAck }>
type HookableSocket = WASocket & { setCallStanzaHandler?: (handler: CallStanzaHook | undefined) => void }

/**
 * The handler each socket last had installed by `tapCallStanzas`. Baileys has one handler slot and no
 * getter, so this is how a stale disposer knows not to clear a newer tap's handler.
 */
const installedHandlers = new WeakMap<WASocket, CallStanzaHook>()

/**
 * Forwards every `<call>` stanza to `onNode` as encoded bytes, in arrival order.
 *
 * On Baileys with `setCallStanzaHandler`, `onNode` decides the ack: resolve with `'handled'` when
 * the engine sends its own typed ack (through `VoipHost.sendNode`), anything else to let Baileys send
 * its generic one. A throw or rejection is reported and falls back to Baileys' ack. On older Baileys
 * the stanza is tapped from `CB:call`, Baileys always acks, and the decision is ignored.
 *
 * Returns a function that stops forwarding.
 */
export function tapCallStanzas(
	sock: WASocket,
	onNode: (encoded: Uint8Array, node: BinaryNode) => CallStanzaAck | void | Promise<CallStanzaAck | void>
): () => void {
	const report = (err: unknown) =>
		sock.onUnexpectedError(err instanceof Error ? err : new Error(String(err)), 'forwarding a call stanza')

	const hookable = sock as HookableSocket
	if (hookable.setCallStanzaHandler) {
		const handler: CallStanzaHook = async node => {
			try {
				return { ack: (await onNode(encodeBinaryNode(node), node)) === 'handled' ? 'handled' : 'baileys' }
			} catch (err) {
				report(err)
				return { ack: 'baileys' }
			}
		}
		hookable.setCallStanzaHandler(handler)
		installedHandlers.set(sock, handler)
		return () => {
			if (installedHandlers.get(sock) !== handler) return
			installedHandlers.delete(sock)
			hookable.setCallStanzaHandler?.(undefined)
		}
	}

	const listener = (node: BinaryNode) => {
		try {
			const result = onNode(encodeBinaryNode(node), node)
			if (result instanceof Promise) result.catch(report)
		} catch (err) {
			report(err)
		}
	}
	sock.ws.on('CB:call', listener)
	return () => sock.ws.off('CB:call', listener)
}
