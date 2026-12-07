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
import type { HostDeviceKey, RelayDialer, VoipHost } from './host.js'

export function createVoipHost(sock: WASocket, dialRelay: RelayDialer): VoipHost {
	const { authState, signalRepository, ws } = sock
	const { lidMapping } = signalRepository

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
			assertMeId(authState.creds)
			const devices = await sock.getUSyncDevices([jidNormalizedUser(peer)], true, false)
			const ringDevices = [
				...new Set(
					devices
						.map(({ jid }) => jid)
						.filter(jid => !isHostedPnUser(jid) && !isHostedLidUser(jid) && jidDecode(jid)?.device !== 99)
				)
			]
			if (!ringDevices.length) throw new Error('No callable devices for the peer')

			await sock.assertSessions(ringDevices)
			const account = authState.creds.account
			const deviceKeys: HostDeviceKey[] = []
			let requiresIdentity = false
			// The Rust caller already wraps and pads the call key before handing us the plaintext.
			for (const jid of ringDevices) {
				try {
					const { type, ciphertext } = await signalRepository.encryptMessage({
						jid,
						data: plaintext
					})
					if (type === 'pkmsg') {
						requiresIdentity = true
						if (!account) continue
					}

					deviceKeys.push({ jid, type, ciphertext })
				} catch (err) {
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
		},

		decrypt: (jid, type, ciphertext) => signalRepository.decryptMessage({ jid, type, ciphertext }),

		readToken: jid => readTcToken(sock, jid),
		issueToken: jid => issueTcTokenIfNeeded(sock, jid),

		async sendNode(bytes) {
			await sock.sendNode(await decodeBinaryNode(Buffer.from(bytes)))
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

export function tapCallStanzas(sock: WASocket, onNode: (encoded: Uint8Array) => void): () => void {
	const listener = (node: BinaryNode) => {
		try {
			onNode(encodeBinaryNode(node))
		} catch (err) {
			sock.onUnexpectedError(err instanceof Error ? err : new Error(String(err)), 'forwarding a call stanza')
		}
	}
	sock.ws.on('CB:call', listener)
	return () => sock.ws.off('CB:call', listener)
}
