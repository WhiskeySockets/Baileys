// Loads any Baileys build (an old npm release or the current `lib/` build) and
// exposes the handful of operations the migration matrix needs, papering over
// the API differences between 6.x, the 7.0.0 release candidates and 7.0.x.
//
// Everything here goes through the loaded package's own public surface:
// `DEFAULT_CONNECTION_CONFIG.makeSignalRepository`, `useMultiFileAuthState`,
// `addTransactionCapability`, the `Utils` helpers and the key store itself.
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** A pino-shaped logger that drops everything. */
export const silentLogger = {
	level: 'silent',
	trace() {},
	debug() {},
	info() {},
	warn() {},
	error() {},
	fatal() {},
	child() {
		return silentLogger
	}
}

// Same defaults the socket uses (DEFAULT_CONNECTION_CONFIG.transactionOpts).
const TRANSACTION_OPTS = { maxCommitRetries: 10, delayBetweenTriesMs: 3000 }

/**
 * Parse the top-level keys of `SignalDataTypeMap` out of the package's own
 * typings. This is the only reliable way to tell which record types a given
 * release knows about.
 */
const readKeyTypes = async packageDir => {
	const dts = await readFile(join(packageDir, 'lib/Types/Auth.d.ts'), 'utf-8')
	const start = dts.indexOf('SignalDataTypeMap = {')
	if (start < 0) throw new Error(`SignalDataTypeMap not found in ${packageDir}`)
	const types = []
	let depth = 0
	const body = dts.slice(start + 'SignalDataTypeMap = '.length)
	for (const line of body.split('\n')) {
		if (depth === 1) {
			const m = line.match(/^\s*'?([a-z-]+)'?\s*:/)
			if (m) types.push(m[1])
		}

		depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length
		if (depth <= 0 && types.length) break
	}

	return types
}

/**
 * The extra arguments the release's own socket passes to `makeSignalRepository`
 * after `{ creds, keys }`. The signature changed three times during the 7.0.0
 * release candidates, so read it from the socket instead of guessing:
 *  - 6.x:           ()
 *  - 7.0.0-rc.1..3: (onWhatsApp)
 *  - 7.0.0-rc.4:    (logger, onWhatsApp)
 *  - 7.0.0-rc.5+:   (logger, pnFromLIDUSync)
 */
const readRepositoryCallShape = async packageDir => {
	const socket = await readFile(join(packageDir, 'lib/Socket/socket.js'), 'utf-8')
	const m = socket.match(/makeSignalRepository\(\{\s*creds,\s*keys\s*\}\s*((?:,\s*\w+\s*)*)\)/)
	if (!m) throw new Error(`could not find the makeSignalRepository call in ${packageDir}`)
	return m[1]
		.split(',')
		.map(arg => arg.trim())
		.filter(Boolean)
}

/**
 * Wrap a key store so every id ever written (and not deleted afterwards) is
 * recorded per type. Used to put the exact id set in the fixture manifest,
 * independently of how the store maps ids to file names.
 */
export const recordKeyIds = keys => {
	const ids = {}
	return {
		ids,
		keys: {
			...keys,
			get: (type, list) => keys.get(type, list),
			set: async data => {
				await keys.set(data)
				for (const type of Object.keys(data)) {
					ids[type] ||= new Set()
					for (const [id, value] of Object.entries(data[type] || {})) {
						if (value) ids[type].add(id)
						else ids[type].delete(id)
					}
				}
			}
		}
	}
}

/**
 * @param {string} packageDir directory holding the package.json of the Baileys build
 * @param {{ makeSignalRepository?: Function }} [overrides] use a different Signal repository
 *        implementation (same signature as the package's default) instead of the package's own
 */
export const loadBaileys = async (packageDir, overrides = {}) => {
	const pkg = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf-8'))
	const mod = await import(pathToFileURL(join(packageDir, pkg.main || 'lib/index.js')).href)
	// CommonJS builds (6.17.16) expose module.exports as the default export; ESM builds
	// export makeWASocket as default and everything else by name.
	const api = mod.default && typeof mod.default === 'object' ? mod.default : mod
	const keyTypes = await readKeyTypes(packageDir)
	const makeSignalRepository = overrides.makeSignalRepository || api.DEFAULT_CONNECTION_CONFIG.makeSignalRepository

	const callShape = await readRepositoryCallShape(packageDir)
	const stubs = {
		logger: silentLogger,
		// 7.0.0-rc.1..4: onWhatsApp(...jids) => [{ jid, exists, lid? }]
		onWhatsApp: async (...jids) => jids.flat().map(jid => ({ jid, exists: false })),
		// 7.0.0-rc.5+: pnFromLIDUSync(jids) => LIDMapping[]
		pnFromLIDUSync: async () => []
	}
	/**
	 * Call the repository factory with the same arguments that release's socket
	 * passes. The lookups never hit the network: every mapping the scenario
	 * needs is stored up front, and the stubs answer "unknown" for the rest.
	 */
	const createRepository = auth => makeSignalRepository(auth, ...callShape.map(name => stubs[name] ?? (async () => [])))

	return {
		version: pkg.version,
		packageDir,
		api,
		proto: api.proto,
		keyTypes,
		hasKeyType: type => keyTypes.includes(type),
		hasLid: keyTypes.includes('lid-mapping'),
		hasSqlite: typeof api.useSqliteAuthState === 'function',

		/** Import a module by its published `lib/` path; resolves to undefined if this release lacks it. */
		async importLib(relativePath) {
			const file = join(packageDir, 'lib', relativePath)
			try {
				await access(file)
			} catch {
				return undefined
			}

			return import(pathToFileURL(file).href)
		},

		/**
		 * Open a party's multi-file auth folder with this build and build a Signal
		 * repository over it, wired the same way the socket wires it.
		 */
		async openParty(folder, { record = false } = {}) {
			const { state, saveCreds } = await api.useMultiFileAuthState(folder)
			const recorder = record ? recordKeyIds(state.keys) : undefined
			const baseKeys = recorder ? recorder.keys : state.keys
			const keys = api.addTransactionCapability(baseKeys, silentLogger, TRANSACTION_OPTS)
			const auth = { creds: state.creds, keys }
			const repository = createRepository(auth)
			return { state, creds: state.creds, keys, auth, repository, saveCreds, recordedIds: recorder?.ids }
		},

		async storeLidMappings(repository, pairs) {
			if (repository.lidMapping?.storeLIDPNMappings) {
				await repository.lidMapping.storeLIDPNMappings(pairs)
			} else if (repository.getLIDMappingStore) {
				await repository.getLIDMappingStore().storeLIDPNMappings(pairs)
			} else if (repository.storeLIDPNMapping) {
				for (const { lid, pn } of pairs) await repository.storeLIDPNMapping(lid, pn)
			} else {
				throw new Error(`${pkg.version}: no way to store LID mappings`)
			}
		},

		/** Inject a session towards `peerJid` from the peer's published bundle, through the wire parser. */
		async injectSessionFromBundle(repository, peerJid, peerCreds, preKey) {
			const node = {
				tag: 'iq',
				attrs: {},
				content: [
					{
						tag: 'list',
						attrs: {},
						content: [
							{
								tag: 'user',
								attrs: { jid: peerJid },
								content: [
									{ tag: 'registration', attrs: {}, content: api.encodeBigEndian(peerCreds.registrationId) },
									{ tag: 'identity', attrs: {}, content: peerCreds.signedIdentityKey.public },
									api.xmppSignedPreKey(peerCreds.signedPreKey),
									api.xmppPreKey(preKey.keyPair, preKey.keyId)
								]
							}
						]
					}
				]
			}
			await api.parseAndInjectE2ESessions(node, repository)
		},

		async generatePreKeys(party, count) {
			const { update, preKeys } = await api.getNextPreKeys({ creds: party.creds, keys: party.keys }, count)
			Object.assign(party.creds, update)
			return Object.entries(preKeys).map(([keyId, keyPair]) => ({ keyId: Number(keyId), keyPair }))
		},

		async encrypt(party, jid, text) {
			const { type, ciphertext } = await party.repository.encryptMessage({ jid, data: Buffer.from(text, 'utf-8') })
			return { type, ciphertext: Buffer.from(ciphertext) }
		},

		async decrypt(party, jid, type, ciphertext) {
			const out = await party.repository.decryptMessage({ jid, type, ciphertext: Buffer.from(ciphertext) })
			return Buffer.from(out).toString('utf-8')
		},

		async encryptGroup(party, group, meId, text) {
			const { ciphertext, senderKeyDistributionMessage } = await party.repository.encryptGroupMessage({
				group,
				meId,
				data: Buffer.from(text, 'utf-8')
			})
			return { ciphertext: Buffer.from(ciphertext), skdm: Buffer.from(senderKeyDistributionMessage) }
		},

		async processSkdm(party, group, authorJid, skdm) {
			await party.repository.processSenderKeyDistributionMessage({
				item: { groupId: group, axolotlSenderKeyDistributionMessage: skdm },
				authorJid
			})
		},

		async decryptGroup(party, group, authorJid, ciphertext) {
			const out = await party.repository.decryptGroupMessage({ group, authorJid, msg: Buffer.from(ciphertext) })
			return Buffer.from(out).toString('utf-8')
		}
	}
}
