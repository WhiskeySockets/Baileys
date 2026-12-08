// The call tester page. Plain browser JavaScript: one WebSocket to the server for commands and
// state (JSON) and media (binary frames whose first byte says what they are).
const TAG = { remoteAudio: 1, remoteVideo: 2, mic: 3, camera: 4 }
const $ = id => document.getElementById(id)
/** Video states that mean "no video in this direction" (WhatsApp's call-mode rule). */
const INACTIVE = [
	'disabled',
	'stopped',
	'upgradeReject',
	'upgradeRejectByTimeout',
	'upgradeCancel',
	'upgradeCancelByTimeout',
	'error'
]

let state = { rows: [], log: [], measure: {}, session: {} }
let ws
let nextId = 1
const waiting = new Map()

function connect() {
	const socket = new WebSocket(`ws://${location.host}/ws`)
	ws = socket
	ws.binaryType = 'arraybuffer'
	ws.onopen = () => setServer(true)
	ws.onmessage = event => {
		if (typeof event.data !== 'string') return onBinary(new Uint8Array(event.data))
		const message = JSON.parse(event.data)
		if (message.type === 'state') render(message)
		if (message.type === 'keyframe') wantKeyframe = true
		if (message.type === 'reply') {
			const request = waiting.get(message.id)
			waiting.delete(message.id)
			request?.done(message)
		}
	}
	ws.onclose = () => {
		// Replies to this socket's commands can no longer come. Don't resend them: the server may
		// have run them already.
		for (const [id, request] of waiting) {
			if (request.socket !== socket) continue
			waiting.delete(id)
			request.reject(new Error('the tester connection closed before it replied'))
		}
		setServer(false)
		setTimeout(connect, 1500)
	}
}

function setServer(up) {
	$('server-dot').className = `dot ${up ? 'on' : 'off'}`
	$('server').textContent = up ? 'Tester connected' : 'Tester not reachable, retrying'
}

/** Sends a command and resolves with its result; errors are shown and rethrown. */
function send(cmd, args = {}) {
	return new Promise((resolve, reject) => {
		if (ws?.readyState !== WebSocket.OPEN) {
			alert('The tester is not reachable. Is it still running?')
			return reject(new Error('offline'))
		}
		const id = nextId++
		const done = reply => {
			if (reply.error) {
				alert(reply.error)
				reject(new Error(reply.error))
			} else resolve(reply.result)
		}
		waiting.set(id, { socket: ws, done, reject })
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

const lines = text =>
	text
		.split(/[\n,;]+/)
		.map(s => s.trim())
		.filter(Boolean)

async function makeLink(media) {
	const { url } = await send('createLink', { media })
	$('join-link').value = ''
	return url
}

async function setOrientation(quarterTurns) {
	await send('orientation', { quarterTurns })
	$('orientation').value = String(quarterTurns)
}

const actions = {
	placeVoice: () => send('place', { number: $('number').value, video: false }),
	placeVideo: () => send('place', { number: $('number').value, video: true }),
	placeGroupVoice: () =>
		send('placeGroup', { numbers: lines($('group-numbers').value), groupJid: $('group-jid').value, video: false }),
	placeGroupVideo: () =>
		send('placeGroup', { numbers: lines($('group-numbers').value), groupJid: $('group-jid').value, video: true }),
	createAudioLink: () => makeLink('audio'),
	createVideoLink: () => makeLink('video'),
	joinVoice: () => send('joinLink', { link: $('join-link').value, video: false }),
	joinVideo: () => send('joinLink', { link: $('join-link').value, video: true }),
	invite: () => send('invite', { number: $('add-number').value }),
	ring: () => send('ring', { number: $('add-number').value }),
	hangup: () => send('hangup'),
	mute: () => send('mute'),
	unmute: () => send('unmute'),
	cameraOn: () => send('cameraOn'),
	cameraOff: () => send('cameraOff'),
	upgrade: () => send('upgrade'),
	downgrade: () => send('downgrade'),
	acceptUpgrade: () => send('acceptUpgrade'),
	rotate90: () => setOrientation(1),
	rotate0: () => setOrientation(0),
	// Pick the screen first (the browser needs the click for that), then tell Baileys. Only once
	// Baileys agreed does the screen replace the video source; if it refused, the capture stops.
	// A Stop, or a different call, while this waits cancels it.
	screenShareOn: async () => {
		if (!navigator.mediaDevices?.getDisplayMedia) return alert('This browser cannot share the screen.')
		const generation = ++screenGeneration
		const callId = liveCallId()
		const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 } })
		try {
			if (generation !== screenGeneration || liveCallId() !== callId) throw new Error('screen share cancelled')
			const { mode } = await send('screenShareOn')
			if (generation !== screenGeneration || liveCallId() !== callId) {
				// A Stop already told the server; a call change did not.
				if (generation === screenGeneration) void send('screenShareOff').catch(() => {})
				throw new Error('screen share cancelled')
			}
			stopScreen()
			screen = stream
			screenMode = mode
			screenCallId = callId
			stream.getVideoTracks()[0].onended = () => {
				if (screen === stream) void actions.screenShareOff().catch(() => {})
			}
			wantKeyframe = true
			showSource()
		} catch (error) {
			for (const track of stream.getTracks()) track.stop()
			throw error
		}
	},
	screenShareOff: async () => {
		cancelScreen()
		await send('screenShareOff')
	}
}

for (const button of document.querySelectorAll('[data-cmd]')) {
	button.addEventListener('click', () => void actions[button.dataset.cmd]().catch(() => {}))
}

$('orientation').onchange = () => void setOrientation(Number($('orientation').value)).catch(() => {})
$('audio-source').onchange = $('tone-hz').onchange = () => void applyAudio().catch(() => {})
$('video-source').onchange = $('video-size').onchange = () => void applyVideo().catch(() => {})
$('sender').onchange = () => {
	resetDecoder()
	clearRemote()
	void send('selectVideoSender', { jid: $('sender').value })
}
$('pair').onclick = async () => {
	const result = await send('pairCode', { number: $('pair-number').value })
	$('pair-code').textContent = result.code
}
$('relink').onclick = () => {
	if (state.session.status !== 'open' || confirm('Log Baileys out and show a new QR?')) void send('relink')
}

function button(label, onclick, className) {
	const b = document.createElement('button')
	b.textContent = label
	if (className) b.className = className
	b.onclick = onclick
	return b
}

function escapeHtml(text) {
	return String(text ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
}

const user = jid => (jid ?? '').split('@')[0].split(':')[0]

// ---- Rendering -----------------------------------------------------------------------------

let qrShown = 0
let rowsKey = ''
let openRow

function render(next) {
	state = next
	const { session, call, incoming, measure } = state
	const ended = !call || call.status === 'ended'

	$('session-dot').className = `dot ${session.status === 'open' ? 'on' : session.status === 'qr' ? '' : 'off'}`
	$('session').textContent =
		session.status === 'open'
			? `Linked as +${user(session.me)}`
			: session.status === 'qr'
				? 'Not linked'
				: `Session ${session.status}${session.lastError ? `: ${session.lastError}` : ''}`
	$('relink').hidden = !(session.status === 'open' || session.status === 'loggedOut')
	$('relink').textContent = session.status === 'open' ? 'Log out and link again' : 'Link again'

	$('qr-card').hidden = !session.qr
	if (session.qr && qrShown !== session.qr) {
		qrShown = session.qr
		$('qr-card').querySelector('img').src = `/qr.svg?v=${session.qr}`
	}

	const box = $('incoming')
	box.hidden = !incoming
	if (incoming) {
		box.replaceChildren()
		const text = document.createElement('p')
		text.innerHTML = `<b>Incoming ${incoming.video ? 'video' : 'voice'}${incoming.group ? ' group' : ''} call</b> from ${escapeHtml(incoming.name ?? '')} +${escapeHtml(user(incoming.from))}`
		const buttons = document.createElement('div')
		buttons.className = 'actions'
		buttons.append(
			button('Answer (voice)', () => void send('answer', { video: false }), 'primary'),
			button('Answer (video)', () => void send('answer', { video: true }), 'primary'),
			button('Reject', () => void send('reject'), 'danger')
		)
		box.append(text, buttons)
	}

	$('group-warning').hidden = !state.groupWarning
	$('group-warning').textContent = state.groupWarning ?? ''
	$('link-out').textContent = state.link ?? ''

	renderStatus()

	const pending = !ended && (measure.upgradeRequested || measure.peerVideo === 'upgradeRequest')
	$('accept-upgrade').disabled = !pending
	$('accept-upgrade').textContent = pending ? 'Accept video request (pending)' : 'Accept video request'
	for (const id of [
		'hangup',
		'mute',
		'unmute',
		'invite',
		'ring',
		'cameraOn',
		'cameraOff',
		'upgrade',
		'downgrade',
		'screenShareOn',
		'screenShareOff'
	])
		document.querySelector(`[data-cmd="${id}"]`).disabled = ended
	$('orientation').disabled = ended
	if (!ended && document.activeElement !== $('orientation')) $('orientation').value = String(call.localOrientation ?? 0)
	if (screen && (ended || call.id !== screenCallId)) cancelScreen()
	const callId = liveCallId()
	if (callId !== remoteCallId) {
		remoteCallId = callId
		resetDecoder()
		clearRemote()
	}

	renderVideoChoice()
	renderRoster()
	$('log').textContent = state.log
		.slice()
		.reverse()
		.map(l => `${new Date(l.t).toLocaleTimeString()}  ${l.text}`)
		.join('\n')

	renderRows()
	updateAuto()
}

function videoState(value) {
	if (!value) return 'unknown'
	return INACTIVE.includes(value) ? `${value} (off)` : value
}

function renderStatus() {
	const { call, measure } = state
	const items = []
	if (!call) items.push(['Call', 'none'])
	else {
		items.push(['Call', `${call.status}, ${call.direction}${call.group ? ', group' : ''}`])
		items.push(['With', call.peer])
		if (call.status === 'ended') {
			if (call.endReason) items.push(['Ended', JSON.stringify(call.endReason)])
		} else {
			items.push(['Mic', call.muted ? 'muted' : 'on'])
			if (!call.group) {
				const voice = INACTIVE.includes(measure.localVideo) && INACTIVE.includes(measure.peerVideo)
				items.push(['Mode', voice ? 'voice (no video either way)' : 'video'])
				items.push(['Baileys video', `${videoState(measure.localVideo)}${call.video ? ', sending' : ''}`])
				items.push(['Their video', videoState(measure.peerVideo)])
				items.push([
					'Video request',
					measure.upgradeRequested
						? 'pending: accept it'
						: measure.acceptedAt
							? `accepted, ${measure.framesSinceAccept} frames since`
							: 'none'
				])
			} else items.push(['Baileys video', call.video ? 'sending' : 'off'])
			items.push([
				'Orientation',
				`Baileys ${call.localOrientation * 90}°, they report ${state.reportedOrientation === undefined || state.reportedOrientation === null ? 'nothing' : `${state.reportedOrientation * 90}°`}`
			])
			if (call.screen)
				items.push([
					'Screen',
					call.screen === 'group' ? 'shared (WhatsApp screen share)' : 'sent as video (no 1:1 screen-share signal)'
				])
		}
	}
	items.push([
		'Incoming',
		`sound ${measure.audioInLoudMs ?? 0} ms in the last 2 s, video ${measure.videoInFps ?? 0} fps`
	])
	const dl = $('status')
	dl.replaceChildren()
	for (const [term, value] of items) {
		const dt = document.createElement('dt')
		dt.textContent = term
		const dd = document.createElement('dd')
		dd.textContent = value
		dl.append(dt, dd)
	}
}

function renderVideoChoice() {
	const senders = state.senders ?? []
	$('sender-box').hidden = senders.length < 2
	const select = $('sender')
	const key = senders.map(s => s.jid).join()
	if (select.dataset.key !== key) {
		select.dataset.key = key
		select.replaceChildren(...senders.map(s => new Option(`+${user(s.jid)}`, s.jid)))
	}
	if (state.selectedSender && document.activeElement !== select) select.value = state.selectedSender
	const shown = senders.find(s => s.jid === state.selectedSender)
	if (shown?.jid !== remoteSender) {
		remoteSender = shown?.jid
		clearRemote()
	}
	const degrees = shown?.orientation ?? 0
	const canvas = $('remote')
	const sideways = degrees % 180 !== 0
	const ratio = canvas.width / canvas.height
	canvas.style.transform = `rotate(${degrees}deg)${sideways ? ` scale(${Math.min(ratio, 1 / ratio).toFixed(3)})` : ''}`
	$('remote-label').textContent = shown
		? `+${user(shown.jid)}, ${shown.fps} fps, ${degrees}°${state.remoteVideoSize ? `, ${state.remoteVideoSize.width}x${state.remoteVideoSize.height}` : ''}`
		: 'no video'
	$('measure').textContent =
		`Sound arriving: ${state.measure.audioInLoudMs ?? 0} ms in the last 2 s. The picture is turned by the orientation the sender reports.`
	$('local-label').textContent = screen
		? screenMode === 'group'
			? 'screen (shared)'
			: 'screen (as video)'
		: state.call?.video && state.call.status !== 'ended'
			? 'sending'
			: 'preview, not sending'
}

function renderRoster() {
	const roster = state.roster ?? []
	$('roster-card').hidden = !state.call?.group
	const table = $('roster')
	if (!roster.length) {
		table.innerHTML = '<tr><td class="muted">Nobody else in the roster yet.</td></tr>'
		return
	}
	table.innerHTML =
		'<tr><th>Participant</th><th>State</th><th>Devices</th><th>Video</th><th>Orientation</th><th>Screen</th><th>Hand</th></tr>' +
		roster
			.map(
				p =>
					`<tr><td>${escapeHtml(p.jid)}</td><td>${escapeHtml(p.state)}</td><td>${escapeHtml(p.devices.join(', ') || '-')}</td><td>${p.fps ? `${p.fps} fps` : 'off'}</td><td>${p.orientation === undefined || p.orientation === null ? '-' : `${p.orientation}°`}</td><td>${p.screen ? 'sharing' : '-'}</td><td>${p.hand ? 'raised' : '-'}</td></tr>`
			)
			.join('')
}

function renderRows() {
	const key = JSON.stringify(state.rows) + openRow
	if (key === rowsKey) return
	if ($('checklist').contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return
	rowsKey = key

	const table = $('rows')
	table.replaceChildren()
	if (!state.rows.length) {
		table.innerHTML = '<tr><td class="muted">No rows yet.</td></tr>'
	} else {
		table.innerHTML = '<tr><th>Row</th><th>Pass</th><th>Fail</th><th>Skip</th><th>To do</th><th></th></tr>'
		for (const row of state.rows) {
			const tr = document.createElement('tr')
			if (openRow === row.id) tr.className = 'current'
			const { pass, fail, skip, pending } = row.summary
			tr.innerHTML = `<td>${escapeHtml(row.title)}</td><td class="pass">${pass}</td><td class="fail">${fail}</td><td>${skip}</td><td>${pending}</td>`
			const td = document.createElement('td')
			const buttons = document.createElement('div')
			buttons.className = 'actions'
			buttons.append(
				button(
					openRow === row.id ? 'Close' : 'Open checklist',
					() => {
						openRow = openRow === row.id ? undefined : row.id
						renderRows()
					},
					'small'
				),
				button(
					'Clear',
					() => confirm("Clear this row's results?") && void send('clearRow', { rowId: row.id }),
					'small'
				),
				button('Remove', () => confirm('Remove this row?') && void send('removeRow', { rowId: row.id }), 'small danger')
			)
			td.append(buttons)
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
	title.textContent = row.title
	const table = document.createElement('table')
	table.innerHTML = '<tr><th>#</th><th>Who</th><th>Step</th><th>Automatic check</th><th>Result</th></tr>'
	const firstOpen = row.steps.findIndex(step => !row.results[step.id])
	row.steps.forEach((step, index) => {
		const result = row.results[step.id]
		const tr = document.createElement('tr')
		if (index === firstOpen) tr.className = 'current'
		const cells = Array.from({ length: 5 }, () => document.createElement('td'))
		cells[0].textContent = String(index + 1)
		cells[1].textContent = step.who === 'baileys' ? 'Baileys' : 'Other device'
		cells[2].innerHTML = `${escapeHtml(step.instruction)}${step.question ? `<br><b>${escapeHtml(step.question)}</b>` : ''}${step.blocked ? `<br><span class="small muted">Locked: ${escapeHtml(step.blocked)}.</span>` : ''}`
		if (step.action) {
			const run = button(actionLabel(step.action), () => void runAction(row, step).catch(() => {}), 'primary small')
			run.disabled = !!step.blocked
			run.style.marginTop = '6px'
			cells[2].append(document.createElement('br'), run)
		}
		if (step.auto) {
			cells[3].dataset.row = row.id
			cells[3].dataset.step = step.id
			cells[3].className = 'small'
		} else cells[3].innerHTML = '<span class="muted small">you decide</span>'
		const note = document.createElement('input')
		note.placeholder = 'note'
		note.value = result?.note ?? ''
		note.size = 14
		note.className = 'small'
		const verdict = document.createElement('div')
		if (result)
			verdict.innerHTML = `<span class="${result.verdict}">${result.verdict}</span>${result.auto ? ` <span class="muted small">(auto ${escapeHtml(result.auto)})</span>` : ''}`
		const record = v => () =>
			void send('record', { rowId: row.id, stepId: step.id, verdict: v, note: note.value }).catch(() => {})
		const pass = button('Pass', record('pass'), 'small')
		pass.disabled = !!step.blocked
		const buttons = document.createElement('div')
		buttons.className = 'actions'
		buttons.append(pass, button('Fail', record('fail'), 'small'), button('Skip', record('skip'), 'small'), note)
		cells[4].append(verdict, buttons)
		tr.append(...cells)
		table.append(tr)
	})
	const wrap = document.createElement('div')
	wrap.className = 'overflow'
	wrap.append(table)
	box.append(title, wrap)
	updateAuto()
}

function updateAuto() {
	for (const cell of document.querySelectorAll('[data-step]')) {
		const check = state.auto?.[cell.dataset.row]?.[cell.dataset.step]
		if (!check) {
			cell.innerHTML = '<span class="muted">no call from this step yet</span>'
			continue
		}
		cell.innerHTML = `<span class="${check.verdict === 'pass' ? 'pass' : 'muted'}">${check.verdict === 'pass' ? 'seen' : 'waiting'}</span> <span class="muted">${escapeHtml(check.detail)}</span>`
	}
}

const ACTION_LABELS = {
	place: 'Place the call',
	placeGroup: 'Start the group call',
	linkCall: 'Create the link and join',
	answer: 'Answer',
	hangup: 'Hang up',
	mute: 'Mute',
	unmute: 'Unmute',
	cameraOn: 'Camera on',
	cameraOff: 'Camera off',
	upgrade: 'Ask for video',
	downgrade: 'Stop Baileys video',
	acceptUpgrade: 'Accept video',
	screenShareOn: 'Share screen',
	screenShareOff: 'Stop sharing',
	rotate90: 'Report 90°',
	rotate0: 'Report 0°'
}

const actionLabel = action => ACTION_LABELS[action] ?? action

/** Runs a step's Baileys action. A call it starts is tied to the row and step, for the automatic checks. */
async function runAction(row, step) {
	const { action } = step
	const video = row.media === 'video'
	const origin = { rowId: row.id, stepId: step.id }
	if (action === 'place') return send('place', { number: row.number, video, ...origin })
	if (action === 'placeGroup')
		return send('placeGroup', {
			numbers: row.participants.map(p => p.number),
			groupJid: row.groupJid,
			video,
			...origin
		})
	if (action === 'linkCall')
		return send('joinLink', { link: await makeLink(video ? 'video' : 'audio'), video, ...origin })
	if (action === 'answer') return send('answer', { video, ...origin })
	return actions[action]()
}

$('row-kind').onchange = () => {
	const group = $('row-kind').value === 'group'
	$('row-direct').hidden = group
	$('row-group').hidden = !group
}

$('add-row').onclick = async () => {
	const media = $('row-media').value
	const fields =
		$('row-kind').value === 'group'
			? {
					kind: 'group',
					media,
					participants: $('row-participants')
						.value.split('\n')
						.map(line => line.trim().split(/\s+/))
						.filter(([number]) => number)
						.map(([number, platform = 'android']) => ({ number, platform: platform.toLowerCase() })),
					groupJid: $('row-group-jid').value,
					start: $('row-start').value
				}
			: {
					kind: 'direct',
					media,
					number: $('row-number').value,
					platform: $('row-platform').value,
					direction: $('row-direction').value
				}
	const result = await send('addRow', fields)
	openRow = result.id
	$('row-number').value = ''
	$('row-participants').value = ''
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

/** NAL unit types in an Annex-B access unit. */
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

/** The call whose video the canvas shows, and whose picture it is. */
let remoteCallId
let remoteSender

const liveCallId = () => (state.call && state.call.status !== 'ended' ? state.call.id : undefined)

function clearRemote() {
	const canvas = $('remote')
	canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height)
}

function resetDecoder() {
	if (decoder?.state === 'configured') decoder.close()
	decoder = undefined
	decoderCodec = undefined
}

function decodeVideo(data) {
	const units = nalUnits(data)
	const key = units.some(u => u.type === 5)
	const sps = units.find(u => u.type === 7)
	if (sps) {
		const hex = b => b.toString(16).padStart(2, '0')
		const codec = `avc1.${hex(data[sps.at + 1])}${hex(data[sps.at + 2])}${hex(data[sps.at + 3])}`
		if (codec !== decoderCodec || !decoder || decoder.state === 'closed') {
			resetDecoder()
			decoder = new VideoDecoder({
				output: picture => {
					const canvas = $('remote')
					if (canvas.width !== picture.displayWidth || canvas.height !== picture.displayHeight) {
						canvas.width = picture.displayWidth
						canvas.height = picture.displayHeight
						void send('remoteVideoSize', { width: picture.displayWidth, height: picture.displayHeight }).catch(() => {})
					}
					canvas.getContext('2d').drawImage(picture, 0, 0)
					picture.close()
				},
				error: () => {
					decoder = undefined
					void send('keyframe').catch(() => {})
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
/** Bumped on every source change, so a permission prompt answered late cannot reopen an old source. */
let audioGeneration = 0
let videoGeneration = 0

async function applyAudio() {
	const kind = $('audio-source').value
	const generation = ++audioGeneration
	mic?.stop()
	mic = undefined
	if (kind === 'mic') {
		const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true } })
		if (generation !== audioGeneration) {
			for (const track of stream.getTracks()) track.stop()
			return
		}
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
let screenMode
/** The call the screen was shared into; sharing stops when that call does. */
let screenCallId
/** Bumped by every Stop, so a share still waiting for Baileys' answer is dropped. */
let screenGeneration = 0
let encoder
let frames = 0
let wantKeyframe = true

async function applyVideo() {
	const [width, height] = $('video-size').value.split('x').map(Number)
	const generation = ++videoGeneration
	local.width = width
	local.height = height
	camera?.getTracks().forEach(t => t.stop())
	camera = undefined
	if ($('video-source').value === 'camera') {
		const stream = await navigator.mediaDevices.getUserMedia({ video: { width, height, frameRate: 15 } })
		if (generation !== videoGeneration) {
			for (const track of stream.getTracks()) track.stop()
			return
		}
		camera = stream
	}
	showSource()
	if (encoder?.state === 'configured') encoder.close()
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

function stopScreen() {
	if (!screen) return
	for (const track of screen.getTracks()) track.stop()
	screen = undefined
	screenMode = undefined
	screenCallId = undefined
	wantKeyframe = true
	showSource()
}

function cancelScreen() {
	screenGeneration++
	stopScreen()
}

/** Draws a video into the canvas without stretching it: black bars where the shapes differ. */
function drawFitted(video) {
	const { width, height } = local
	localContext.fillStyle = '#000'
	localContext.fillRect(0, 0, width, height)
	const scale = Math.min(width / video.videoWidth, height / video.videoHeight)
	const w = video.videoWidth * scale
	const h = video.videoHeight * scale
	localContext.drawImage(video, (width - w) / 2, (height - h) / 2, w, h)
}

function drawPattern(t) {
	const { width, height } = local
	localContext.fillStyle = `hsl(${(t * 40) % 360} 60% 40%)`
	localContext.fillRect(0, 0, width, height)
	localContext.fillStyle = '#fff'
	localContext.fillRect(((t * 80) % (width + 60)) - 60, height / 2 - 30, 60, 60)
	// An arrow pointing up, so rotation shows on the other device.
	localContext.beginPath()
	localContext.moveTo(width - 50, 30)
	localContext.lineTo(width - 75, 80)
	localContext.lineTo(width - 25, 80)
	localContext.fill()
	localContext.font = `${Math.round(height / 12)}px sans-serif`
	localContext.fillText(`Baileys ${new Date().toLocaleTimeString()}`, 12, Math.round(height / 8))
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
		if (localVideo.readyState >= 2 && localVideo.videoWidth) drawFitted(localVideo)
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
