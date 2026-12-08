/**
 * Call tester: one Baileys session on real WhatsApp, one page with the call controls and the test
 * matrix. Run with `pnpm --filter baileys-voip tester`, then open http://127.0.0.1:7480.
 *
 * The page talks to this server over one WebSocket: JSON for commands and state, binary for media
 * (the page's microphone and camera in, the other side's audio and video out).
 */
import makeWASocket, {
	DisconnectReason,
	makeCacheableSignalKeyStore,
	useMultiFileAuthState,
	type WASocket
} from 'baileys'
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { type WebSocket, WebSocketServer } from 'ws'
import {
	AudioResource,
	type Call,
	type CallManager,
	createAudioPlayer,
	createCallManager,
	createVideoPlayer,
	createVideoResource,
	FRAME_SAMPLES,
	type IncomingCall,
	SAMPLE_RATE,
	VideoStreamType
} from '../src/index.js'
import {
	type AutoCheck,
	autoVerdict,
	type Measure,
	parseCounterpart,
	record,
	type Row,
	rowTitle,
	stepsFor,
	summarize
} from './checklist.js'

const here = dirname(fileURLToPath(import.meta.url))
const arg = (name: string) => {
	const i = process.argv.indexOf(`--${name}`)
	return i >= 0 ? process.argv[i + 1] : undefined
}

const PORT = Number(arg('port') ?? 7480)
const DATA = arg('data') ?? join(homedir(), '.baileys-voip-tester')
const AUTH = join(DATA, 'auth')
const RESULTS = join(DATA, 'results.json')
mkdirSync(DATA, { recursive: true })

/** Binary message tags, first byte of each binary WebSocket frame. */
const TAG = { remoteAudio: 1, remoteVideo: 2, mic: 3, camera: 4 } as const

// Baileys' own pino, so the socket logs to a file instead of the terminal.
const requireFromBaileys = createRequire(join(realpathSync(join(here, '../node_modules/baileys')), 'package.json'))
const pino = requireFromBaileys('pino') as (options: object, destination: unknown) => unknown
const pinoDestination = (requireFromBaileys('pino') as { destination(o: object): unknown }).destination
const logger = pino(
	{ level: process.env.BAILEYS_LOG_LEVEL ?? 'warn' },
	pinoDestination({ dest: join(DATA, 'baileys.log'), sync: false })
)

// ---- Outgoing media ------------------------------------------------------------------------

type AudioSource = { kind: 'tone'; hz: number } | { kind: 'mic' } | { kind: 'silence' }
let audioSource: AudioSource = { kind: 'tone', hz: 440 }
const micQueue: Int16Array[] = []
let micPending = new Int16Array(0)

/** An endless audio resource whose frames come from the current source, so switching is instant. */
class LiveAudio extends AudioResource<undefined> {
	private phase = 0

	constructor() {
		super(new Readable({ read() {} }), { metadata: undefined })
	}

	override get ended(): boolean {
		return false
	}

	override get readable(): boolean {
		return true
	}

	override read(): Int16Array {
		const frame = new Int16Array(FRAME_SAMPLES)
		if (audioSource.kind === 'tone') {
			const step = (2 * Math.PI * audioSource.hz) / SAMPLE_RATE
			for (let i = 0; i < frame.length; i++) frame[i] = Math.round(Math.sin(this.phase + i * step) * 0.3 * 32767)
			this.phase = (this.phase + frame.length * step) % (2 * Math.PI)
		} else if (audioSource.kind === 'mic') {
			const queued = micQueue.shift()
			if (queued) frame.set(queued)
		}

		this.playbackDuration += (FRAME_SAMPLES * 1000) / SAMPLE_RATE
		return frame
	}
}

function pushMic(pcm: Int16Array): void {
	const joined = new Int16Array(micPending.length + pcm.length)
	joined.set(micPending)
	joined.set(pcm, micPending.length)
	let i = 0
	for (; i + FRAME_SAMPLES <= joined.length; i += FRAME_SAMPLES) micQueue.push(joined.slice(i, i + FRAME_SAMPLES))
	micPending = joined.slice(i)
	while (micQueue.length > 10) micQueue.shift()
}

const audioPlayer = createAudioPlayer({ behaviors: { noSubscriber: 'play' } })
audioPlayer.play(new LiveAudio())

/** Video always comes from the page (camera, screen or a drawn test pattern), as H.264. */
const videoPlayer = createVideoPlayer()
let videoFormat = { width: 640, height: 480 }
let videoInput: Readable | undefined

function startVideoInput(): void {
	videoInput?.destroy()
	const input = new Readable({ read() {} })
	videoInput = input
	videoPlayer.play(createVideoResource(input, { ...videoFormat, fps: 15, inputType: VideoStreamType.H264 }))
}

startVideoInput()

// ---- Session and calls ---------------------------------------------------------------------

let sock: WASocket | undefined
let manager: CallManager | undefined
let status: 'connecting' | 'qr' | 'open' | 'closed' | 'loggedOut' = 'connecting'
let qr: string | undefined
/** Bumped for every new QR so the page reloads the image. */
let qrVersion = 0
let me: string | undefined
let lastError: string | undefined
let incoming: IncomingCall | undefined
let call: Call | undefined
let upgradeRequested = false
const log: { t: number; text: string }[] = []

function note(text: string): void {
	log.push({ t: Date.now(), text })
	if (log.length > 200) log.shift()
	console.log(text)
	changed()
}

async function connect(): Promise<void> {
	status = 'connecting'
	const { state, saveCreds } = await useMultiFileAuthState(AUTH)
	const socket = makeWASocket({
		auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger as never) },
		logger: logger as never,
		markOnlineOnConnect: false
	})
	sock = socket
	socket.ev.on('creds.update', saveCreds)
	socket.ev.on('connection.update', update => {
		if (sock !== socket) return
		if (update.qr) {
			qr = update.qr
			qrVersion++
			status = 'qr'
			note('QR ready: scan it from WhatsApp > Linked devices > Link a device')
		}

		if (update.connection === 'open') {
			status = 'open'
			qr = undefined
			me = socket.user?.id.replace(/:\d+@/, '@')
			note(`linked as ${me}`)
			attachCalls(socket)
		}

		if (update.connection === 'close') {
			const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output
				?.statusCode
			void manager?.destroy()
			manager = undefined
			if (code === DisconnectReason.loggedOut) {
				status = 'loggedOut'
				note('logged out; press "Link again" for a new QR')
				return
			}

			status = 'closed'
			note(`connection closed (${code ?? update.lastDisconnect?.error?.message}); reconnecting`)
			setTimeout(() => void connect().catch(fail), code === DisconnectReason.restartRequired ? 0 : 2000)
		}

		changed()
	})
}

function fail(error: unknown): void {
	lastError = String((error as Error)?.message ?? error)
	note(`error: ${lastError}`)
}

function attachCalls(socket: WASocket): void {
	const calls = createCallManager(socket)
	manager = calls
	calls.on('incoming', (ringing: IncomingCall) => {
		incoming = ringing
		note(`incoming ${ringing.isVideo ? 'video' : 'voice'} call from ${ringing.callerPn ?? ringing.caller}`)
	})
	calls.on('missed', (callId: string, reason: string) => {
		if (incoming?.id === callId) incoming = undefined
		note(`missed call (${reason})`)
	})
	calls.on('endedElsewhere', (callId: string, outcome: string) => {
		if (incoming?.id === callId) incoming = undefined
		note(`call ${outcome} on another device`)
	})
	calls.on('error', (error: Error) => note(`call manager error: ${error.message}`))
}

// Inbound measurements for the automatic checks.
const loudAudio: { t: number; ms: number }[] = []
const videoFrames: number[] = []
let remoteVideoSize: { width: number; height: number } | undefined

function measure(): Measure {
	const now = Date.now()
	while (loudAudio.length && loudAudio[0]!.t < now - 2000) loudAudio.shift()
	while (videoFrames.length && videoFrames[0]! < now - 2000) videoFrames.shift()
	return {
		status: call?.status,
		ringing: !!incoming,
		audioInLoudMs: Math.round(loudAudio.reduce((sum, a) => sum + a.ms, 0)),
		videoInFps: Math.round(videoFrames.length / 2),
		upgradeRequested
	}
}

/** Subscribes to the other side's audio and video; again if `call.peer` changes mid-call. */
function receive(current: Call): void {
	let peer: string | undefined
	let streams: Readable[] = []
	const subscribe = () => {
		if (current.status === 'ended' || current.peer === peer) return
		peer = current.peer
		for (const stream of streams) stream.destroy()
		const audio = current.receiver.subscribe(peer)
		audio.on('data', (chunk: Buffer) => {
			const pcm = new Int16Array(chunk.buffer, chunk.byteOffset, Math.floor(chunk.byteLength / 2))
			let sum = 0
			for (const sample of pcm) sum += sample * sample
			if (Math.sqrt(sum / Math.max(1, pcm.length)) > 330)
				loudAudio.push({ t: Date.now(), ms: (pcm.length * 1000) / SAMPLE_RATE })
			sendBinary(TAG.remoteAudio, chunk)
		})
		const video = current.receiver.video(peer)
		video.on('data', (unit: Buffer) => {
			videoFrames.push(Date.now())
			sendBinary(TAG.remoteVideo, unit)
		})
		streams = [audio, video]
		current.requestKeyframe()
	}

	const timer = setInterval(subscribe, 1000)
	current.once('active', subscribe)
	if (current.status === 'active') subscribe()
	current.once('ended', () => {
		clearInterval(timer)
		for (const stream of streams) stream.destroy()
	})
}

function track(next: Call): Call {
	call = next
	upgradeRequested = false
	loudAudio.length = 0
	videoFrames.length = 0
	remoteVideoSize = undefined
	next.subscribe(audioPlayer)
	next.subscribe(videoPlayer)
	next.on('stateChange', (_old: unknown, state: { status: string; endReason?: unknown }) => {
		note(`call ${state.status}${state.endReason ? ` (${JSON.stringify(state.endReason)})` : ''}`)
	})
	next.on('videoUpgradeRequest', () => {
		upgradeRequested = true
		note('the other side asks to switch to video')
	})
	next.on('peerVideo', (state: string) => note(`other side's video: ${state}`))
	next.on('keyframeNeeded', () => broadcast({ type: 'keyframe' }))
	next.on('screenShare', (who: string, state: unknown) => note(`screen share by ${who}: ${JSON.stringify(state)}`))
	next.on('error', (error: Error) => note(`call error: ${error.message}`))
	receive(next)
	return next
}

function live(): Call {
	if (!call || call.status === 'ended') throw new Error('no call in progress')
	return call
}

function needManager(): CallManager {
	if (!manager) throw new Error('not linked yet')
	return manager
}

// ---- Results -------------------------------------------------------------------------------

let rows: Row[] = []
try {
	rows = (JSON.parse(readFileSync(RESULTS, 'utf8')) as { rows: Row[] }).rows
} catch {
	rows = []
}

function saveResults(): void {
	writeFileSync(RESULTS, JSON.stringify({ savedAt: new Date().toISOString(), account: me, rows }, null, 2))
}

function row(id: unknown): Row {
	const found = rows.find(r => r.id === id)
	if (!found) throw new Error('no such row')
	return found
}

// ---- Commands ------------------------------------------------------------------------------

type Command = Record<string, unknown> & { cmd: string }

async function run(c: Command): Promise<unknown> {
	switch (c.cmd) {
		case 'place': {
			const number = String(c.number ?? '').replace(/\D/g, '')
			if (!number) throw new Error('enter a number')
			return { callId: track(await needManager().place(`${number}@s.whatsapp.net`, { video: !!c.video })).id }
		}

		case 'answer': {
			if (!incoming) throw new Error('nothing is ringing')
			const ringing = incoming
			incoming = undefined
			const video = c.video === undefined ? ringing.isVideo : !!c.video
			return { callId: track(await ringing.accept({ video })).id }
		}

		case 'reject': {
			if (!incoming) throw new Error('nothing is ringing')
			const ringing = incoming
			incoming = undefined
			await ringing.reject()
			return {}
		}

		case 'hangup':
			await live().hangup()
			return {}
		case 'mute':
			await live().setMuted(true)
			return {}
		case 'unmute':
			await live().setMuted(false)
			return {}
		case 'upgrade':
			await live().startVideo()
			return {}
		case 'acceptUpgrade':
			await live().acceptVideo()
			upgradeRequested = false
			return {}
		case 'cameraOn': {
			const current = live()
			// Back on after stopVideo() in a video call; in a voice call that is an upgrade request.
			await current.resumeVideo().catch(() => current.startVideo())
			return {}
		}

		case 'cameraOff':
		case 'downgrade':
			await live().stopVideo()
			return {}
		case 'screenShareOn':
			await live().startScreenShare()
			return {}
		case 'screenShareOff':
			await live().stopScreenShare()
			return {}
		case 'setAudio': {
			const kind = String(c.kind)
			audioSource =
				kind === 'mic'
					? { kind: 'mic' }
					: kind === 'silence'
						? { kind: 'silence' }
						: { kind: 'tone', hz: Number(c.hz) || 440 }
			micQueue.length = 0
			return {}
		}

		case 'videoFormat': {
			const width = Number(c.width) & ~1
			const height = Number(c.height) & ~1
			if (width > 0 && height > 0 && (width !== videoFormat.width || height !== videoFormat.height)) {
				videoFormat = { width, height }
				startVideoInput()
			}

			return {}
		}

		case 'remoteVideoSize':
			remoteVideoSize = { width: Number(c.width), height: Number(c.height) }
			return {}
		case 'keyframe':
			call?.requestKeyframe()
			return {}
		case 'pairCode': {
			if (!sock || status === 'open') throw new Error('already linked')
			return { code: await sock.requestPairingCode(String(c.number ?? '').replace(/\D/g, '')) }
		}

		case 'relink':
			await sock?.logout().catch(() => {})
			sock?.end(undefined)
			rmSync(AUTH, { recursive: true, force: true })
			await connect()
			return {}
		case 'addRow': {
			const fields = { number: c.number, platform: c.platform, direction: c.direction, media: c.media }
			const added = { ...parseCounterpart(fields, `r${Date.now().toString(36)}`), results: {} }
			rows.push(added)
			saveResults()
			return { id: added.id }
		}

		case 'removeRow':
			rows = rows.filter(r => r.id !== c.rowId)
			saveResults()
			return {}
		case 'record': {
			const target = row(c.rowId)
			const check = stepsFor(target).find(s => s.id === c.stepId)?.auto
			const auto = check ? autoVerdict(check, measure()) : undefined
			record(
				target,
				String(c.stepId),
				c.verdict as 'pass',
				c.note ? String(c.note) : undefined,
				auto && `${auto.verdict}: ${auto.detail}`
			)
			saveResults()
			return {}
		}

		case 'clearRow':
			row(c.rowId).results = {}
			saveResults()
			return {}
	}

	throw new Error(`unknown command ${c.cmd}`)
}

// ---- State for the page --------------------------------------------------------------------

const CHECKS: AutoCheck[] = [
	'ringingIn',
	'ringingOut',
	'active',
	'ended',
	'audioIn',
	'audioSilent',
	'videoIn',
	'videoStopped',
	'upgradeRequested'
]

function state() {
	const m = measure()
	return {
		type: 'state',
		session: { status, qr: status === 'qr' && qr ? qrVersion : 0, me, lastError },
		incoming: incoming && {
			from: incoming.callerPn ?? incoming.caller,
			name: incoming.name,
			video: incoming.isVideo,
			group: incoming.isGroup
		},
		call: call && {
			id: call.id,
			status: call.status,
			direction: call.direction,
			peer: call.peer,
			muted: call.status === 'ended' ? undefined : call.muted,
			video: call.status === 'ended' ? undefined : call.videoEnabled,
			endReason: call.state.endReason
		},
		upgradeRequested,
		audioSource,
		measure: m,
		remoteVideoSize,
		auto: Object.fromEntries(CHECKS.map(check => [check, autoVerdict(check, m)])),
		rows: rows.map(r => ({ ...r, title: rowTitle(r), steps: stepsFor(r), summary: summarize(r) })),
		log: log.slice(-30)
	}
}

// ---- HTTP and WebSocket --------------------------------------------------------------------

const sockets = new Set<WebSocket>()
let pushTimer: ReturnType<typeof setTimeout> | undefined

function broadcast(message: unknown): void {
	const text = JSON.stringify(message)
	for (const socket of sockets) if (socket.readyState === socket.OPEN) socket.send(text)
}

function changed(): void {
	pushTimer ??= setTimeout(() => {
		pushTimer = undefined
		broadcast(state())
	}, 100)
}

function sendBinary(tag: number, payload: Uint8Array): void {
	if (!sockets.size) return
	const frame = new Uint8Array(payload.length + 1)
	frame[0] = tag
	frame.set(payload, 1)
	for (const socket of sockets)
		if (socket.readyState === socket.OPEN && socket.bufferedAmount < 4_000_000) socket.send(frame)
}

function qrSvg(text: string): string {
	const require = createRequire(import.meta.url)
	const QRCode = require('qrcode-terminal/vendor/QRCode') as new (
		type: number,
		level: number
	) => {
		addData(s: string): void
		make(): void
		getModuleCount(): number
		isDark(r: number, c: number): boolean
	}
	const level = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel') as { L: number }
	const code = new QRCode(-1, level.L)
	code.addData(text)
	code.make()
	const n = code.getModuleCount()
	let path = ''
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (code.isDark(r, c)) path += `M${c + 4} ${r + 4}h1v1h-1z`
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 8} ${n + 8}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${path}"/></svg>`
}

const server = createServer((req, res) => {
	const path = new URL(req.url ?? '/', 'http://localhost').pathname
	const send = (type: string, body: string | Buffer, extra: Record<string, string> = {}) => {
		res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', ...extra })
		res.end(body)
	}

	if (req.method !== 'GET') {
		res.writeHead(405)
		return res.end()
	}

	if (path === '/') return send('text/html; charset=utf-8', readFileSync(join(here, 'page.html')))
	if (path === '/page.js') return send('text/javascript; charset=utf-8', readFileSync(join(here, 'page.js')))
	if (path === '/qr.svg' && qr) return send('image/svg+xml', qrSvg(qr))
	if (path === '/results.json') {
		return send(
			'application/json',
			JSON.stringify({ exportedAt: new Date().toISOString(), account: me, rows }, null, 2),
			{
				'content-disposition': 'attachment; filename="call-test-results.json"'
			}
		)
	}

	res.writeHead(404)
	res.end()
})

const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 })
server.on('upgrade', (req, socket, head) => {
	// Only this page may connect: refuse other origins (a site in another tab, for example).
	const origin = req.headers.origin
	if (!origin || new URL(origin).host !== req.headers.host) return socket.destroy()
	wss.handleUpgrade(req, socket, head, ws => {
		sockets.add(ws)
		ws.send(JSON.stringify(state()))
		ws.on('close', () => sockets.delete(ws))
		ws.on('message', (data, binary) => {
			if (binary) {
				const bytes = data as Buffer
				const payload = bytes.subarray(1)
				if (bytes[0] === TAG.mic && audioSource.kind === 'mic') {
					pushMic(
						new Int16Array(payload.buffer.slice(payload.byteOffset, payload.byteOffset + (payload.byteLength & ~1)))
					)
				}

				if (bytes[0] === TAG.camera) videoInput?.push(Buffer.from(payload))
				return
			}

			const message = JSON.parse(String(data)) as Command & { id?: number }
			run(message).then(
				result => ws.send(JSON.stringify({ type: 'reply', id: message.id, result })),
				(error: Error) => ws.send(JSON.stringify({ type: 'reply', id: message.id, error: error.message }))
			)
			changed()
		})
	})
})

setInterval(() => broadcast(state()), 1000)
server.listen(PORT, '127.0.0.1', () => {
	console.log(`call tester: http://127.0.0.1:${PORT}`)
	console.log(`data (auth, results.json, baileys.log): ${DATA}`)
})
void connect().catch(fail)
