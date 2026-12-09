/**
 * The test matrix: rows the user lists and, for each, a checklist of steps. A row is a 1:1
 * counterpart (a number, a platform, who calls, voice or video) or a group call (several
 * participants, how it starts). Baileys-side steps run with a button; steps on other devices are
 * instructions. Steps Baileys can measure get an automatic verdict.
 */

export const PLATFORMS = {
	android: 'Android',
	iphone: 'iPhone',
	waweb: 'WhatsApp Web',
	'desktop-windows': 'WhatsApp Desktop (Windows)',
	'desktop-mac': 'WhatsApp Desktop (Mac)'
} as const

export type Platform = keyof typeof PLATFORMS
export type Media = 'voice' | 'video'

export interface Participant {
	/** Digits only, with country code. */
	number: string
	platform: Platform
}

export interface DirectRow {
	kind: 'direct'
	id: string
	number: string
	platform: Platform
	direction: 'baileys-calls' | 'they-call'
	media: Media
}

export interface GroupRow {
	kind: 'group'
	id: string
	/** The other people in the call (two or more). The first one starts it in `they-call`. */
	participants: Participant[]
	/** Optional WhatsApp group the call belongs to (`...@g.us`). */
	groupJid?: string
	/** Baileys rings everyone, Baileys makes a call link everyone joins, or someone else calls. */
	start: 'baileys-calls' | 'link' | 'they-call'
	media: Media
}

export type Counterpart = DirectRow | GroupRow

/** Things the page can do on the Baileys side. */
export type Action =
	| 'place'
	| 'placeGroup'
	| 'linkCall'
	| 'answer'
	| 'hangup'
	| 'mute'
	| 'unmute'
	| 'cameraOn'
	| 'cameraOff'
	| 'upgrade'
	| 'downgrade'
	| 'acceptUpgrade'
	| 'screenShareOn'
	| 'screenShareOff'
	| 'rotate90'
	| 'rotate0'

/** What Baileys can check by itself. */
export type AutoCheck =
	| 'ringingIn'
	| 'ringingOut'
	| 'active'
	| 'ended'
	| 'audioIn'
	| 'audioSilent'
	| 'videoIn'
	| 'videoStopped'
	| 'voiceOnly'
	| 'upgradeRequested'
	| 'videoAfterAccept'
	| 'peerRotated'
	| 'rosterConnected'
	| 'participantLeft'

export interface Step {
	id: string
	/** Who acts: Baileys (a button on the page) or the people on the other devices. */
	who: 'baileys' | 'other'
	instruction: string
	action?: Action
	auto?: AutoCheck
	/** What to confirm by looking or listening. */
	question?: string
	/** A step that must have passed first; until then this step cannot pass or run. */
	after?: string
	/** Which of the row's calls the step is about (the 1:1 checklist calls twice). Defaults to 1. */
	attempt?: 2
}

/** The row and attempt whose Baileys-side step started the current call. */
export interface CallOrigin {
	rowId: string
	attempt: number
}

/** Video states that mean "no video in this direction", as WhatsApp decides whether a call is video. */
export const INACTIVE_VIDEO = [
	'disabled',
	'stopped',
	'upgradeReject',
	'upgradeRejectByTimeout',
	'upgradeCancel',
	'upgradeCancelByTimeout',
	'error'
]

/** What the Baileys side measures, refreshed every second. */
export interface Measure {
	/** Status of the current call, or undefined when there is none. */
	status?: string
	/** An incoming call is ringing. */
	ringing: boolean
	/** Milliseconds of loud inbound audio in the last 2 s. */
	audioInLoudMs: number
	audioInRmsDb: number
	audioInPeakDb: number
	/** Inbound video frames per second over the last 2 s. */
	videoInFps: number
	/** WhatsApp's video state of each direction (1:1 calls). */
	localVideo?: string
	peerVideo?: string
	/** The other side asked to switch to video (a real upgrade request) and was not answered yet. */
	upgradeRequested: boolean
	/** Since Baileys accepted a video request: inbound frames, and the frame rate at the moment it accepted. */
	acceptedAt?: number
	framesSinceAccept: number
	fpsAtAccept: number
	/** Rotation the other side reports, quarter turns (from its video state or its frames). */
	peerOrientation: number
	/** Group calls: other participants whose state is `connected`, and how many left so far. */
	connected: number
	left: number
}

export type Verdict = 'pass' | 'fail' | 'skip'

export interface StepResult {
	verdict: Verdict
	note?: string
	/** What the automatic check saw when the verdict was recorded. */
	auto?: string
	at: number
}

export type Row = Counterpart & { results: Record<string, StepResult> }

export const LOUD_MS = 500
export const MIN_FPS = 3
export const MIN_NEW_FRAMES = 10

const digits = (value: unknown) => String(value ?? '').replace(/\D/g, '')

function parseNumber(value: unknown): string {
	const number = digits(value)
	if (number.length < 8 || number.length > 15) throw new Error('enter the full number with country code')
	return number
}

function parsePlatform(value: unknown): Platform {
	if (!(String(value) in PLATFORMS)) throw new Error(`unknown platform ${String(value)}`)
	return String(value) as Platform
}

/** Parses what the user typed into a row, or throws with the reason. */
export function parseCounterpart(input: Record<string, unknown>, id: string): Counterpart {
	const media = input.media === 'video' ? 'video' : 'voice'
	if (input.kind === 'group') {
		const list = Array.isArray(input.participants) ? (input.participants as Record<string, unknown>[]) : []
		const participants = list
			.filter(p => digits(p.number))
			.map(p => ({ number: parseNumber(p.number), platform: parsePlatform(p.platform) }))
		if (participants.length < 2) throw new Error('a group call row needs at least two other participants')
		const unique = new Set(participants.map(p => p.number))
		if (unique.size !== participants.length)
			throw new Error('each participant of a group call row needs a different number')
		const groupJid = String(input.groupJid ?? '').trim()
		if (groupJid && !groupJid.endsWith('@g.us')) throw new Error('a group JID ends with @g.us')
		const start = input.start === 'link' || input.start === 'they-call' ? input.start : 'baileys-calls'
		return { kind: 'group', id, participants, ...(groupJid ? { groupJid } : {}), start, media }
	}

	return {
		kind: 'direct',
		id,
		number: parseNumber(input.number),
		platform: parsePlatform(input.platform),
		direction: input.direction === 'they-call' ? 'they-call' : 'baileys-calls',
		media
	}
}

/** Rows saved before group rows existed have no `kind`. */
export function normalizeRow(row: Row): Row {
	return (row as { kind?: string }).kind ? row : ({ ...row, kind: 'direct' } as Row)
}

const who = (p: Participant) => `${PLATFORMS[p.platform]} (+${p.number})`

export function rowTitle(c: Counterpart): string {
	if (c.kind === 'group') {
		const start =
			c.start === 'baileys-calls'
				? 'Baileys rings'
				: c.start === 'link'
					? 'call link with'
					: `${who(c.participants[0]!)} calls Baileys and`
		return `Group ${c.media} call: ${start} ${c.participants.map(who).join(', ')}`
	}

	const people =
		c.direction === 'baileys-calls'
			? `Baileys calls ${PLATFORMS[c.platform]}`
			: `${PLATFORMS[c.platform]} calls Baileys`
	return `${people} (+${c.number}), ${c.media}`
}

function connect(c: DirectRow, suffix: string, again: boolean): Step[] {
	const device = PLATFORMS[c.platform]
	const kind = c.media === 'video' ? 'video' : 'voice'
	const attempt = again ? { attempt: 2 as const } : {}
	if (c.direction === 'baileys-calls') {
		return [
			{
				...attempt,
				id: `place${suffix}`,
				who: 'baileys',
				action: 'place',
				auto: 'ringingOut',
				instruction: `${again ? 'Call again' : 'Place the call'}: Baileys starts a ${kind} call to +${c.number}.`,
				question: `Does ${device} ring?`
			},
			{ ...attempt, id: `answer-other${suffix}`, who: 'other', auto: 'active', instruction: `Answer on ${device}.` }
		]
	}

	return [
		{
			...attempt,
			id: `call-in${suffix}`,
			who: 'other',
			auto: 'ringingIn',
			instruction: `On ${device}, start a ${kind} call to Baileys' number${again ? ' again' : ''}.`
		},
		{
			...attempt,
			id: `answer${suffix}`,
			who: 'baileys',
			action: 'answer',
			auto: 'active',
			instruction: 'Baileys answers.'
		}
	]
}

function directSteps(c: DirectRow): Step[] {
	const device = PLATFORMS[c.platform]
	const steps: Step[] = [
		...connect(c, '', false),
		{
			id: 'audio-out',
			who: 'baileys',
			instruction: 'Baileys sends its audio source (the tone or your microphone).',
			question: `Do you hear Baileys on ${device}?`
		},
		{
			id: 'audio-in',
			who: 'other',
			auto: 'audioIn',
			instruction: `Speak, or play a sound, into ${device}.`,
			question: 'Do you hear it on this page?'
		},
		{
			id: 'mute',
			who: 'baileys',
			action: 'mute',
			instruction: 'Baileys mutes its microphone.',
			question: `Is Baileys silent on ${device}, and does it show Baileys as muted?`
		},
		{
			id: 'unmute',
			who: 'baileys',
			action: 'unmute',
			instruction: 'Baileys unmutes.',
			question: `Do you hear Baileys again on ${device}?`
		},
		{ id: 'other-mute', who: 'other', auto: 'audioSilent', instruction: `Mute the microphone on ${device}.` },
		{ id: 'other-unmute', who: 'other', auto: 'audioIn', instruction: `Unmute ${device} and speak.` }
	]

	if (c.media === 'voice') {
		steps.push({
			id: 'upgrade',
			who: 'baileys',
			action: 'upgrade',
			instruction: `Baileys asks to switch to video. Accept the request on ${device}.`,
			question: `Does ${device} now show Baileys' video?`
		})
	} else {
		steps.push({
			id: 'video-out',
			who: 'baileys',
			instruction: 'Baileys sends its video source (the test pattern or your camera).',
			question: `Does ${device} show Baileys' video?`
		})
	}

	steps.push(
		{
			id: 'video-in',
			who: 'other',
			auto: 'videoIn',
			instruction: `Turn the camera on on ${device} if it is off.`,
			question: `Do you see ${device}'s video on this page?`
		},
		{
			id: 'camera-off',
			who: 'baileys',
			action: 'cameraOff',
			instruction: 'Baileys turns its camera off.',
			question: `Did Baileys' video stop on ${device}?`
		},
		{
			id: 'camera-on',
			who: 'baileys',
			action: 'cameraOn',
			instruction: 'Baileys turns its camera back on.',
			question: `Is Baileys' video back on ${device}?`
		},
		{ id: 'other-camera-off', who: 'other', auto: 'videoStopped', instruction: `Turn the camera off on ${device}.` },
		{ id: 'other-camera-on', who: 'other', auto: 'videoIn', instruction: `Turn the camera on again on ${device}.` },
		{
			id: 'rotate-baileys',
			who: 'baileys',
			action: 'rotate90',
			instruction: 'Baileys reports its camera turned 90° (landscape).',
			question: `Does ${device} show Baileys' picture rotated by 90°?`
		},
		{
			id: 'rotate-baileys-back',
			who: 'baileys',
			action: 'rotate0',
			instruction: 'Baileys goes back to 0° (portrait).',
			question: `Is Baileys' picture upright again on ${device}?`
		},
		{
			id: 'rotate-other',
			who: 'other',
			auto: 'peerRotated',
			instruction: `Turn ${device} sideways (landscape) with its camera on.`,
			question: 'Does the page show the new orientation, and does the picture here turn with it?'
		},
		{
			id: 'screen-on',
			who: 'baileys',
			action: 'screenShareOn',
			instruction:
				"Baileys shares its screen (pick a window or screen in the browser prompt). In a 1:1 call the engine has no screen-share signal, so this sends the screen as Baileys' video.",
			question: `Does ${device} show Baileys' screen?`
		},
		{
			id: 'screen-off',
			who: 'baileys',
			action: 'screenShareOff',
			instruction: 'Baileys stops sharing and goes back to its video source.',
			question: `Is ${device} back to Baileys' video?`
		},
		{
			id: 'downgrade',
			who: 'baileys',
			action: 'downgrade',
			auto: 'voiceOnly',
			instruction: `Switch the call to voice: Baileys stops its video, then turn the camera off on ${device}. The call is voice only once neither side sends video.`,
			question: `Does ${device} show a voice call now?`
		},
		{
			id: 'other-upgrade',
			who: 'other',
			auto: 'upgradeRequested',
			after: 'downgrade',
			instruction: `On ${device}, switch the call to video (camera button). Baileys should get a video request.`
		},
		{
			id: 'accept-upgrade',
			who: 'baileys',
			action: 'acceptUpgrade',
			auto: 'videoAfterAccept',
			after: 'other-upgrade',
			instruction: 'Baileys accepts the video request.',
			question: `Do both sides show video (Baileys' on ${device}, ${device}'s here)?`
		},
		{
			id: 'hangup-baileys',
			who: 'baileys',
			action: 'hangup',
			auto: 'ended',
			instruction: 'Baileys hangs up.',
			question: `Did the call end on ${device}?`
		},
		...connect(c, '-2', true),
		{ id: 'hangup-other', who: 'other', auto: 'ended', attempt: 2, instruction: `Hang up on ${device}.` }
	)
	return steps
}

function groupSteps(c: GroupRow): Step[] {
	const kind = c.media === 'video' ? 'video' : 'voice'
	const first = c.participants[0]!
	const last = c.participants.at(-1)!
	const start: Step[] =
		c.start === 'baileys-calls'
			? [
					{
						id: 'start',
						who: 'baileys',
						action: 'placeGroup',
						instruction: `Baileys starts a group ${kind} call to ${c.participants.map(who).join(', ')}${c.groupJid ? ` in ${c.groupJid}` : ''}.`,
						question: 'Does every device ring?'
					},
					{ id: 'join', who: 'other', auto: 'rosterConnected', instruction: 'Answer on every device.' }
				]
			: c.start === 'link'
				? [
						{
							id: 'start',
							who: 'baileys',
							action: 'linkCall',
							instruction: `Baileys creates a ${kind} call link and joins it. The link appears in the call panel.`
						},
						{
							id: 'join',
							who: 'other',
							auto: 'rosterConnected',
							instruction: 'Open the link on every device and join.'
						}
					]
				: [
						{
							id: 'call-in',
							who: 'other',
							auto: 'ringingIn',
							instruction: `On ${who(first)}, start a group ${kind} call with Baileys and ${c.participants.slice(1).map(who).join(', ')}.`
						},
						{
							id: 'answer',
							who: 'baileys',
							action: 'answer',
							auto: 'rosterConnected',
							instruction: 'Baileys answers. The others answer too.'
						}
					]

	const steps: Step[] = [...start]
	c.participants.forEach((p, i) => {
		steps.push(
			{
				id: `hears-baileys-${i + 1}`,
				who: 'baileys',
				instruction: 'Baileys sends its audio source.',
				question: `Does ${who(p)} hear Baileys?`
			},
			{
				id: `baileys-hears-${i + 1}`,
				who: 'other',
				auto: 'audioIn',
				instruction: `Only ${who(p)} speaks.`,
				question: `Do you hear ${who(p)} on this page?`
			}
		)
	})
	steps.push(
		{
			id: 'mute',
			who: 'baileys',
			action: 'mute',
			instruction: 'Baileys mutes.',
			question: 'Is Baileys silent for everyone, and shown as muted?'
		},
		{
			id: 'unmute',
			who: 'baileys',
			action: 'unmute',
			instruction: 'Baileys unmutes.',
			question: 'Does everyone hear Baileys again?'
		},
		{ id: 'others-mute', who: 'other', auto: 'audioSilent', instruction: 'Everyone else mutes.' },
		{ id: 'others-unmute', who: 'other', auto: 'audioIn', instruction: 'Everyone unmutes; someone speaks.' },
		{
			id: 'camera-on',
			who: 'baileys',
			action: 'cameraOn',
			instruction: 'Baileys turns its camera on.',
			question: "Do the others see Baileys' video?"
		},
		{
			id: 'video-in',
			who: 'other',
			auto: 'videoIn',
			instruction: `${who(first)} turns the camera on.`,
			question: `Does this page show ${who(first)}'s video (pick the sender under the video)?`
		},
		{
			id: 'camera-off',
			who: 'baileys',
			action: 'cameraOff',
			instruction: 'Baileys turns its camera off.',
			question: "Did Baileys' video stop for the others?"
		},
		{ id: 'others-camera-off', who: 'other', auto: 'videoStopped', instruction: 'Everyone turns the camera off.' },
		{
			id: 'someone-leaves',
			who: 'other',
			auto: 'participantLeft',
			instruction: `${who(last)} hangs up.`,
			question: `Does the roster show ${who(last)} as gone while the call goes on?`
		},
		{
			id: 'baileys-leaves',
			who: 'baileys',
			action: 'hangup',
			auto: 'ended',
			instruction: 'Baileys leaves.',
			question: 'Does the call go on for the others?'
		}
	)
	return steps
}

/** The checklist for one row, in order. */
export function stepsFor(c: Counterpart): Step[] {
	return c.kind === 'group' ? groupSteps(c) : directSteps(c)
}

/**
 * The automatic verdict of a check against what Baileys measures now. `waiting` means "not seen
 * yet": checks are live, so the page keeps showing them until the user records a verdict.
 */
export function autoVerdict(check: AutoCheck, m: Measure): { verdict: 'pass' | 'waiting'; detail: string } {
	const pass = (ok: boolean, detail: string) => ({ verdict: ok ? ('pass' as const) : ('waiting' as const), detail })
	const inactive = (state?: string) => state !== undefined && INACTIVE_VIDEO.includes(state)
	// Media can flow in a group call before Call reports it active (once the roster shows it up).
	const up = m.status === 'active' || (m.status !== 'ended' && m.connected > 0)
	switch (check) {
		case 'ringingIn':
			return pass(m.ringing, m.ringing ? 'incoming call ringing' : 'no incoming call yet')
		case 'ringingOut':
			return pass(m.status === 'ringing' || m.status === 'active', `call is ${m.status ?? 'not placed'}`)
		case 'active':
			return pass(m.status === 'active', `call is ${m.status ?? 'not started'}`)
		case 'ended':
			return pass(m.status === 'ended', `call is ${m.status ?? 'gone'}`)
		case 'audioIn':
			return pass(m.audioInLoudMs >= LOUD_MS, `${m.audioInLoudMs} ms of sound in the last 2 s`)
		case 'audioSilent':
			return pass(up && m.audioInLoudMs === 0, `${m.audioInLoudMs} ms of sound in the last 2 s`)
		case 'videoIn':
			return pass(m.videoInFps >= MIN_FPS, `${m.videoInFps} video frames/s`)
		case 'videoStopped':
			return pass(up && m.videoInFps === 0, `${m.videoInFps} video frames/s`)
		case 'voiceOnly': {
			const ok = m.videoInFps === 0 && inactive(m.peerVideo) && inactive(m.localVideo)
			return pass(
				ok,
				`incoming ${m.videoInFps} frames/s, their video ${m.peerVideo ?? '?'}, Baileys' video ${m.localVideo ?? '?'}`
			)
		}

		case 'upgradeRequested':
			return pass(
				m.upgradeRequested,
				m.upgradeRequested ? 'video request received' : `no video request yet (their video ${m.peerVideo ?? '?'})`
			)
		case 'videoAfterAccept': {
			if (m.acceptedAt === undefined) return pass(false, 'Baileys has not accepted a video request yet')
			if (m.fpsAtAccept > 0)
				return pass(
					false,
					`video was already arriving (${m.fpsAtAccept} frames/s) when Baileys accepted; downgrade first`
				)
			return pass(m.framesSinceAccept >= MIN_NEW_FRAMES, `${m.framesSinceAccept} frames since accepting`)
		}

		case 'peerRotated':
			return pass(m.peerOrientation !== 0, `they report ${m.peerOrientation * 90}°`)
		case 'rosterConnected':
			return pass(m.connected > 0, `${m.connected} other participant(s) connected`)
		case 'participantLeft':
			return pass(m.left > 0, `${m.left} participant(s) left`)
	}
}

/**
 * The automatic verdict of one step of a row, or undefined when the current call was not started
 * by this row's checklist for the step's attempt: then the call belongs to another row (or to the
 * plain call controls) and says nothing about this step. Ringing comes before any call to tie it to.
 */
export function stepVerdict(
	row: Row,
	step: Step,
	m: Measure,
	origin: CallOrigin | undefined
): { verdict: 'pass' | 'waiting'; detail: string } | undefined {
	if (!step.auto) return undefined
	if (step.auto !== 'ringingIn' && (origin?.rowId !== row.id || origin.attempt !== (step.attempt ?? 1))) {
		return undefined
	}

	if (step.auto === 'rosterConnected' && row.kind === 'group') {
		// Roster entries are often LIDs, so they cannot be matched to the row's numbers: count them.
		const want = row.participants.length
		return {
			verdict: m.connected >= want ? 'pass' : 'waiting',
			detail: `${m.connected} of ${want} other participants connected`
		}
	}

	return autoVerdict(step.auto, m)
}

export function summarize(row: Row): { pass: number; fail: number; skip: number; pending: number; total: number } {
	const steps = stepsFor(row)
	const counts = { pass: 0, fail: 0, skip: 0, pending: 0, total: steps.length }
	for (const step of steps) {
		const result = row.results[step.id]
		if (result) counts[result.verdict]++
		else counts.pending++
	}

	return counts
}

/** Why a step cannot pass or run yet, or undefined when it can. */
export function blockedBy(row: Row, step: Step): string | undefined {
	if (!step.after || row.results[step.after]?.verdict === 'pass') return undefined
	return `pass step "${step.after}" first`
}

/**
 * Records a verdict. Refuses step ids that are not in the row's checklist, and a pass for a step
 * whose prerequisite has not passed (fail and skip are always allowed).
 */
export function record(
	row: Row,
	stepId: string,
	verdict: Verdict,
	note?: string,
	auto?: string,
	at = Date.now()
): void {
	const step = stepsFor(row).find(s => s.id === stepId)
	if (!step) throw new Error(`no step ${stepId}`)
	if (!['pass', 'fail', 'skip'].includes(verdict)) throw new Error(`bad verdict ${verdict}`)
	const blocked = verdict === 'pass' ? blockedBy(row, step) : undefined
	if (blocked) throw new Error(blocked)
	row.results[stepId] = { verdict, at, ...(note ? { note } : {}), ...(auto ? { auto } : {}) }
}
