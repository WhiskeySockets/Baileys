// The call tester page. Plain browser JavaScript: one WebSocket to the server for commands and
// state (JSON) and media (binary frames whose first byte says what they are).
const TAG = { remoteAudio: 1, remoteVideo: 2, mic: 3, camera: 4 }
const $ = id => document.getElementById(id)

let state = {}
let ws
let nextId = 1
const waiting = new Map()

function connect() {
	ws = new WebSocket(`ws://${location.host}/ws`)
	ws.binaryType = 'arraybuffer'
	ws.onmessage = event => {
		if (typeof event.data !== 'string') return onBinary(new Uint8Array(event.data))
		const message = JSON.parse(event.data)
		if (message.type === 'state') render(message)
		if (message.type === 'keyframe') wantKeyframe = true
		if (message.type === 'reply') {
			const done = waiting.get(message.id)
			waiting.delete(message.id)
			done?.(message)
		}
	}
	ws.onclose = () => setTimeout(connect, 1500)
}

/** Sends a command and resolves with its result; errors are shown and rethrown. */
function send(cmd, args = {}) {
	return new Promise((resolve, reject) => {
		const id = nextId++
		waiting.set(id, reply => {
			if (reply.error) {
				alert(reply.error)
				reject(new Error(reply.error))
			} else resolve(reply.result)
		})
		ws.send(JSON.stringify({ id, cmd, ...args }))
	})
}

function sendBinary(tag, bytes) {
	if (ws?.readyState !== WebSocket.OPEN || ws.bufferedAmount > 2_000_000) return
	const frame = new Uint8Array(bytes.byteLength + 1)
	frame[0] = tag
	frame.set(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), 1)
	ws.send(frame)
}

// ---- Call controls -------------------------------------------------------------------------

const actions = {
	placeVoice: () => send('place', { number: $('number').value, video: false }),
	placeVideo: () => send('place', { number: $('number').value, video: true }),
	hangup: () => send('hangup'),
	mute: () => send('mute'),
	unmute: () => send('unmute'),
	cameraOn: () => send('cameraOn'),
	cameraOff: () => send('cameraOff'),
	upgrade: () => send('upgrade'),
	downgrade: () => send('downgrade'),
	acceptUpgrade: () => send('acceptUpgrade'),
	screenShareOn: async () => {
		await startScreen()
		await send('screenShareOn')
	},
	screenShareOff: async () => {
		stopScreen()
		await send('screenShareOff')
	}
}

for (const button of document.querySelectorAll('[data-cmd]')) {
	button.addEventListener('click', () => void actions[button.dataset.cmd]().catch(() => {}))
}

$('audio-source').onchange = $('tone-hz').onchange = () => void applyAudio()
$('video-source').onchange = $('video-size').onchange = () => void applyVideo()
$('pair').onclick = async () => {
	const result = await send('pairCode', { number: $('pair-number').value })
	$('pair-code').textContent = result.code
}

function button(label, onclick, className) {
	const b = document.createElement('button')
	b.textContent = label
	if (className) b.className = className
	b.onclick = onclick
	return b
}

// ---- Rendering -----------------------------------------------------------------------------

let qrShown = 0
let rowsKey = ''
let openRow

function render(next) {
	state = next
	const { session, call, incoming, measure } = state

	const s = $('session')
	s.replaceChildren()
	const label = document.createElement('span')
	label.textContent =
		session.status === 'open'
			? `Linked as +${(session.me ?? '').split('@')[0]}`
			: session.status === 'qr'
				? 'Not linked: scan the QR below'
				: `Session ${session.status}${session.lastError ? `: ${session.lastError}` : ''}`
	s.append(label)
	if (session.status === 'open' || session.status === 'loggedOut') {
		s.append(
			button(session.status === 'open' ? 'Log out and link again' : 'Link again', () => {
				if (session.status !== 'open' || confirm('Log Baileys out and show a new QR?')) void send('relink')
			})
		)
	}

	$('qr').hidden = !session.qr
	if (session.qr && qrShown !== session.qr) {
		qrShown = session.qr
		$('qr').querySelector('img').src = `/qr.svg?v=${session.qr}`
	}

	const box = $('incoming')
	box.hidden = !incoming
	if (incoming) {
		box.replaceChildren()
		const text = document.createElement('div')
		text.innerHTML = `<b>Incoming ${incoming.video ? 'video' : 'voice'}${incoming.group ? ' group' : ''} call</b> from ${escapeHtml(incoming.name ?? '')} +${escapeHtml(incoming.from.split('@')[0])}`
		box.append(
			text,
			button('Answer (voice)', () => void send('answer', { video: false }), 'primary'),
			button('Answer (video)', () => void send('answer', { video: true }), 'primary'),
			button('Reject', () => void send('reject'), 'danger')
		)
	}

	$('status').textContent = call
		? `Call ${call.status}, ${call.direction}, with ${call.peer}` +
			(call.status === 'ended'
				? call.endReason
					? ` (${JSON.stringify(call.endReason)})`
					: ''
				: `; mic ${call.muted ? 'muted' : 'on'}, video ${call.video ? 'on' : 'off'}`)
		: 'No call.'
	$('accept-upgrade').disabled = !state.upgradeRequested
	$('accept-upgrade').textContent = state.upgradeRequested ? 'Accept video request (pending)' : 'Accept video request'
	const size = state.remoteVideoSize ? `, ${state.remoteVideoSize.width}x${state.remoteVideoSize.height}` : ''
	$('measure').textContent =
		`incoming sound ${measure.audioInLoudMs} ms in the last 2 s, video ${measure.videoInFps} fps${size}`
	$('log').textContent = state.log
		.slice()
		.reverse()
		.map(l => `${new Date(l.t).toLocaleTimeString()} ${l.text}`)
		.join('\n')

	renderRows()
	updateAuto()
}

function escapeHtml(text) {
	return String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
}

function renderRows() {
	const key = JSON.stringify(state.rows)
	if (key === rowsKey) return
	if ($('checklist').contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return
	rowsKey = key

	const table = $('rows')
	table.replaceChildren()
	if (!state.rows.length) {
		table.innerHTML = '<tr><td class="muted">No rows yet.</td></tr>'
	} else {
		table.innerHTML = '<tr><th>Counterpart</th><th>Pass</th><th>Fail</th><th>Skip</th><th>To do</th><th></th></tr>'
		for (const row of state.rows) {
			const tr = document.createElement('tr')
			const { pass, fail, skip, pending } = row.summary
			tr.innerHTML = `<td>${escapeHtml(row.title)}</td><td class="pass">${pass}</td><td class="fail">${fail}</td><td>${skip}</td><td>${pending}</td>`
			const td = document.createElement('td')
			td.append(
				button(openRow === row.id ? 'Close' : 'Open checklist', () => {
					openRow = openRow === row.id ? undefined : row.id
					rowsKey = ''
					renderRows()
				}),
				button('Clear results', () => confirm("Clear this row's results?") && void send('clearRow', { rowId: row.id })),
				button('Remove', () => confirm('Remove this row?') && void send('removeRow', { rowId: row.id }), 'danger')
			)
			tr.append(td)
			table.append(tr)
		}
	}

	renderChecklist()
}

function renderChecklist() {
	const box = $('checklist')
	box.replaceChildren()
	const row = state.rows.find(r => r.id === openRow)
	if (!row) return
	const title = document.createElement('h2')
	title.textContent = `Checklist: ${row.title}`
	const table = document.createElement('table')
	table.innerHTML = '<tr><th>#</th><th>Who</th><th>Step</th><th>Automatic check</th><th>Result</th></tr>'
	const firstOpen = row.steps.findIndex(step => !row.results[step.id])
	row.steps.forEach((step, index) => {
		const result = row.results[step.id]
		const tr = document.createElement('tr')
		if (index === firstOpen) tr.className = 'current'
		const cells = [
			document.createElement('td'),
			document.createElement('td'),
			document.createElement('td'),
			document.createElement('td'),
			document.createElement('td')
		]
		cells[0].textContent = String(index + 1)
		cells[1].textContent = step.who === 'baileys' ? 'Baileys' : 'Other device'
		cells[2].innerHTML = `${escapeHtml(step.instruction)}${step.question ? `<br><b>${escapeHtml(step.question)}</b>` : ''}`
		if (step.action)
			cells[2].append(
				document.createElement('br'),
				button(actionLabel(step.action), () => void runAction(row, step.action).catch(() => {}), 'primary')
			)
		if (step.auto) {
			cells[3].dataset.auto = step.auto
			cells[3].className = 'small'
		} else cells[3].innerHTML = '<span class="muted small">you decide</span>'
		const note = document.createElement('input')
		note.placeholder = 'note'
		note.value = result?.note ?? ''
		note.size = 14
		const verdict = document.createElement('div')
		if (result)
			verdict.innerHTML = `<span class="${result.verdict}">${result.verdict}</span>${result.auto ? ` <span class="muted small">(auto ${escapeHtml(result.auto)})</span>` : ''}`
		const record = v => () => void send('record', { rowId: row.id, stepId: step.id, verdict: v, note: note.value })
		cells[4].append(
			verdict,
			button('Pass', record('pass')),
			button('Fail', record('fail')),
			button('Skip', record('skip')),
			note
		)
		tr.append(...cells)
		table.append(tr)
	})
	box.append(title, table)
	updateAuto()
}

function updateAuto() {
	for (const cell of document.querySelectorAll('[data-auto]')) {
		const check = state.auto?.[cell.dataset.auto]
		if (!check) continue
		cell.innerHTML = `<span class="${check.verdict === 'pass' ? 'pass' : 'muted'}">${check.verdict === 'pass' ? 'seen' : 'waiting'}</span> <span class="muted">${escapeHtml(check.detail)}</span>`
	}
}

const ACTION_LABELS = {
	place: 'Place the call',
	answer: 'Answer',
	hangup: 'Hang up',
	mute: 'Mute',
	unmute: 'Unmute',
	cameraOn: 'Camera on',
	cameraOff: 'Camera off',
	upgrade: 'Ask for video',
	downgrade: 'Switch to voice',
	acceptUpgrade: 'Accept video',
	screenShareOn: 'Share screen',
	screenShareOff: 'Stop sharing'
}

const actionLabel = action => ACTION_LABELS[action] ?? action

function runAction(row, action) {
	if (action === 'place') return send('place', { number: row.number, video: row.media === 'video' })
	if (action === 'answer') return send('answer', { video: row.media === 'video' })
	return actions[action]()
}

$('add-row').onclick = async () => {
	const result = await send('addRow', {
		number: $('row-number').value,
		platform: $('row-platform').value,
		direction: $('row-direction').value,
		media: $('row-media').value
	})
	openRow = result.id
	$('row-number').value = ''
}

// ---- The other side's audio and video ------------------------------------------------------

let speaker
let playAt = 0

$('sound').onclick = () => {
	speaker ??= new AudioContext({ sampleRate: 16000 })
	void speaker.resume()
	$('sound').textContent = 'Sound on'
	$('sound').disabled = true
}

let decoder
let decoderCodec
let timestamp = 0

function onBinary(frame) {
	const payload = frame.subarray(1)
	if (frame[0] === TAG.remoteAudio) playPcm(payload)
	if (frame[0] === TAG.remoteVideo) decodeVideo(payload)
}

function playPcm(bytes) {
	if (!speaker || speaker.state !== 'running') return
	const samples = new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + (bytes.byteLength & ~1)))
	const buffer = speaker.createBuffer(1, samples.length, 16000)
	const channel = buffer.getChannelData(0)
	for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768
	const source = speaker.createBufferSource()
	source.buffer = buffer
	source.connect(speaker.destination)
	const now = speaker.currentTime
	if (playAt < now + 0.03 || playAt > now + 0.5) playAt = now + 0.08
	source.start(playAt)
	playAt += buffer.duration
}

/** NAL unit types in an Annex-B access unit, and the SPS if there is one. */
function nalUnits(data) {
	const units = []
	for (let i = 0; i + 3 < data.length; i++) {
		if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
			units.push({ type: data[i + 3] & 0x1f, at: i + 3 })
			i += 2
		}
	}
	return units
}

function decodeVideo(data) {
	const units = nalUnits(data)
	const key = units.some(u => u.type === 5)
	const sps = units.find(u => u.type === 7)
	if (sps) {
		const hex = b => b.toString(16).padStart(2, '0')
		const codec = `avc1.${hex(data[sps.at + 1])}${hex(data[sps.at + 2])}${hex(data[sps.at + 3])}`
		if (codec !== decoderCodec || !decoder || decoder.state === 'closed') {
			decoder?.state === 'configured' && decoder.close()
			decoder = new VideoDecoder({
				output: picture => {
					const canvas = $('remote')
					if (canvas.width !== picture.displayWidth || canvas.height !== picture.displayHeight) {
						canvas.width = picture.displayWidth
						canvas.height = picture.displayHeight
						void send('remoteVideoSize', { width: picture.displayWidth, height: picture.displayHeight })
					}
					canvas.getContext('2d').drawImage(picture, 0, 0)
					picture.close()
				},
				error: () => {
					decoder = undefined
					void send('keyframe')
				}
			})
			decoder.configure({ codec, optimizeForLatency: true })
			decoderCodec = codec
		}
	}

	if (!decoder || decoder.state !== 'configured') return
	if (decoder.decodeQueueSize > 10) return
	timestamp += 66_666
	try {
		decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data }))
	} catch {
		decoder = undefined
	}
}

// ---- What Baileys sends: microphone, camera, screen, test pattern --------------------------

let mic

async function applyAudio() {
	const kind = $('audio-source').value
	mic?.stop()
	mic = undefined
	if (kind === 'mic') {
		const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true } })
		const context = new AudioContext({ sampleRate: 16000 })
		const input = context.createMediaStreamSource(stream)
		const processor = context.createScriptProcessor(1024, 1, 1)
		processor.onaudioprocess = event => {
			const samples = event.inputBuffer.getChannelData(0)
			const pcm = new Int16Array(samples.length)
			for (let i = 0; i < samples.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, samples[i] * 32767))
			sendBinary(TAG.mic, pcm)
		}
		input.connect(processor)
		processor.connect(context.destination)
		mic = {
			stop() {
				processor.disconnect()
				for (const track of stream.getTracks()) track.stop()
				void context.close()
			}
		}
	}
	await send('setAudio', { kind, hz: Number($('tone-hz').value) })
}

const local = $('local')
const localContext = local.getContext('2d')
const localVideo = document.createElement('video')
localVideo.muted = true
localVideo.playsInline = true
let camera
let screen
let encoder
let frames = 0
let wantKeyframe = true

async function applyVideo() {
	const [width, height] = $('video-size').value.split('x').map(Number)
	local.width = width
	local.height = height
	camera?.getTracks().forEach(t => t.stop())
	camera = undefined
	if ($('video-source').value === 'camera') {
		camera = await navigator.mediaDevices.getUserMedia({ video: { width, height, frameRate: 15 } })
	}
	showSource()
	encoder?.state === 'configured' && encoder.close()
	encoder = undefined
	await send('videoFormat', { width, height })
}

function showSource() {
	const stream = screen ?? camera
	if (localVideo.srcObject !== (stream ?? null)) {
		localVideo.srcObject = stream ?? null
		if (stream) void localVideo.play()
	}
}

async function startScreen() {
	screen = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 } })
	screen.getVideoTracks()[0].onended = () => {
		screen = undefined
		showSource()
	}
	wantKeyframe = true
	showSource()
}

function stopScreen() {
	screen?.getTracks().forEach(t => t.stop())
	screen = undefined
	wantKeyframe = true
	showSource()
}

function drawPattern(t) {
	const { width, height } = local
	localContext.fillStyle = `hsl(${(t * 40) % 360} 60% 40%)`
	localContext.fillRect(0, 0, width, height)
	localContext.fillStyle = '#fff'
	localContext.fillRect(((t * 80) % (width + 60)) - 60, height / 2 - 30, 60, 60)
	localContext.font = `${Math.round(height / 12)}px sans-serif`
	localContext.fillText(`Baileys test pattern ${new Date().toLocaleTimeString()}`, 12, Math.round(height / 8))
}

function makeEncoder() {
	const next = new VideoEncoder({
		output: chunk => {
			const data = new Uint8Array(chunk.byteLength)
			chunk.copyTo(data)
			sendBinary(TAG.camera, data)
		},
		error: () => {
			encoder = undefined
		}
	})
	next.configure({
		codec: 'avc1.42E01F',
		avc: { format: 'annexb' },
		width: local.width,
		height: local.height,
		bitrate: 600_000,
		framerate: 15,
		latencyMode: 'realtime'
	})
	wantKeyframe = true
	return next
}

// 15 frames per second: draw the source into the preview canvas, and while a call is up and video
// is on, encode it for Baileys to send.
setInterval(() => {
	const t = performance.now() / 1000
	const source = $('video-source').value
	if (screen || (source === 'camera' && camera)) {
		if (localVideo.readyState >= 2) localContext.drawImage(localVideo, 0, 0, local.width, local.height)
	} else if (source === 'pattern') drawPattern(t)
	else {
		localContext.fillStyle = '#000'
		localContext.fillRect(0, 0, local.width, local.height)
	}

	const up = state.call && state.call.status !== 'ended' && state.call.video && (source !== 'none' || screen)
	if (!up) return
	encoder ??= makeEncoder()
	if (encoder.encodeQueueSize > 2) return
	const frame = new VideoFrame(local, { timestamp: Math.round(t * 1e6) })
	encoder.encode(frame, { keyFrame: wantKeyframe || frames % 15 === 0 })
	wantKeyframe = false
	frames++
	frame.close()
}, 1000 / 15)

connect()
