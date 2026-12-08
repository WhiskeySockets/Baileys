/**
 * The test matrix: counterparts the user lists (a phone number, a platform, who calls, voice or
 * video) and, for each, a checklist of steps. Baileys-side steps run with a button; steps on the
 * other device are instructions. Steps Baileys can measure get an automatic verdict.
 */

export const PLATFORMS = {
	android: 'Android',
	iphone: 'iPhone',
	waweb: 'WhatsApp Web',
	'desktop-windows': 'WhatsApp Desktop (Windows)',
	'desktop-mac': 'WhatsApp Desktop (Mac)'
} as const

export type Platform = keyof typeof PLATFORMS
export type Direction = 'baileys-calls' | 'they-call'
export type Media = 'voice' | 'video'

export interface Counterpart {
	id: string
	/** Digits only, with country code. */
	number: string
	platform: Platform
	direction: Direction
	media: Media
}

/** Things the page can do on the Baileys side. */
export type Action =
	| 'place'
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
	| 'upgradeRequested'

export interface Step {
	id: string
	/** Who acts: Baileys (a button on the page) or the person on the other device. */
	who: 'baileys' | 'other'
	instruction: string
	action?: Action
	auto?: AutoCheck
	/** What to confirm by looking or listening. */
	question?: string
}

/** What the Baileys side measures, refreshed every second. */
export interface Measure {
	/** Status of the current call, or undefined when there is none. */
	status?: string
	/** An incoming call is ringing. */
	ringing: boolean
	/** Milliseconds of loud inbound audio in the last 2 s. */
	audioInLoudMs: number
	/** Inbound video frames per second over the last 2 s. */
	videoInFps: number
	/** The other side asked to switch to video and has not been answered. */
	upgradeRequested: boolean
}

export type Verdict = 'pass' | 'fail' | 'skip'

export interface StepResult {
	verdict: Verdict
	note?: string
	/** What the automatic check saw when the verdict was recorded. */
	auto?: string
	at: number
}

export interface Row extends Counterpart {
	results: Record<string, StepResult>
}

const LOUD_MS = 500
const MIN_FPS = 3

/** Parses what the user typed into a counterpart, or throws with the reason. */
export function parseCounterpart(input: Partial<Record<keyof Counterpart, unknown>>, id: string): Counterpart {
	const number = String(input.number ?? '').replace(/\D/g, '')
	if (number.length < 8 || number.length > 15) throw new Error('enter the full number with country code')
	const platform = String(input.platform) as Platform
	if (!(platform in PLATFORMS)) throw new Error(`unknown platform ${String(input.platform)}`)
	const direction = input.direction === 'they-call' ? 'they-call' : 'baileys-calls'
	const media = input.media === 'video' ? 'video' : 'voice'
	return { id, number, platform, direction, media }
}

export function rowTitle(c: Counterpart): string {
	const who =
		c.direction === 'baileys-calls'
			? `Baileys calls ${PLATFORMS[c.platform]}`
			: `${PLATFORMS[c.platform]} calls Baileys`
	return `${who} (+${c.number}), ${c.media}`
}

function connect(c: Counterpart, suffix: string, again: boolean): Step[] {
	const device = PLATFORMS[c.platform]
	const kind = c.media === 'video' ? 'video' : 'voice'
	if (c.direction === 'baileys-calls') {
		return [
			{
				id: `place${suffix}`,
				who: 'baileys',
				action: 'place',
				auto: 'ringingOut',
				instruction: `${again ? 'Call again' : 'Place the call'}: Baileys starts a ${kind} call to +${c.number}.`,
				question: `Does ${device} ring?`
			},
			{
				id: `answer-other${suffix}`,
				who: 'other',
				auto: 'active',
				instruction: `Answer on ${device}.`
			}
		]
	}

	return [
		{
			id: `call-in${suffix}`,
			who: 'other',
			auto: 'ringingIn',
			instruction: `On ${device}, start a ${kind} call to Baileys' number${again ? ' again' : ''}.`
		},
		{ id: `answer${suffix}`, who: 'baileys', action: 'answer', auto: 'active', instruction: 'Baileys answers.' }
	]
}

/** The checklist for one counterpart, in order. */
export function stepsFor(c: Counterpart): Step[] {
	const device = PLATFORMS[c.platform]
	const steps: Step[] = [...connect(c, '', false)]
	steps.push(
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
	)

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
			id: 'screen-on',
			who: 'baileys',
			action: 'screenShareOn',
			instruction: 'Baileys shares its screen (pick a window or screen in the browser prompt).',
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
			instruction: `Baileys switches to voice (stops its video). Then turn the camera off on ${device} too.`,
			auto: 'videoStopped',
			question: `Is the call voice only on ${device}?`
		},
		{
			id: 'other-upgrade',
			who: 'other',
			auto: 'upgradeRequested',
			instruction: `On ${device}, switch the call to video (camera button).`
		},
		{
			id: 'accept-upgrade',
			who: 'baileys',
			action: 'acceptUpgrade',
			auto: 'videoIn',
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
		{ id: 'hangup-other', who: 'other', auto: 'ended', instruction: `Hang up on ${device}.` }
	)
	return steps
}

/**
 * The automatic verdict of a check against what Baileys measures now. `waiting` means "not seen
 * yet": checks are live, so the page keeps showing them until the user records a verdict.
 */
export function autoVerdict(check: AutoCheck, m: Measure): { verdict: 'pass' | 'waiting'; detail: string } {
	const pass = (ok: boolean, detail: string) => ({ verdict: ok ? ('pass' as const) : ('waiting' as const), detail })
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
			return pass(m.status === 'active' && m.audioInLoudMs === 0, `${m.audioInLoudMs} ms of sound in the last 2 s`)
		case 'videoIn':
			return pass(m.videoInFps >= MIN_FPS, `${m.videoInFps} video frames/s`)
		case 'videoStopped':
			return pass(m.status === 'active' && m.videoInFps === 0, `${m.videoInFps} video frames/s`)
		case 'upgradeRequested':
			return pass(m.upgradeRequested, m.upgradeRequested ? 'video request received' : 'no video request yet')
	}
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

/** Records a verdict, refusing step ids that are not in the row's checklist. */
export function record(
	row: Row,
	stepId: string,
	verdict: Verdict,
	note?: string,
	auto?: string,
	at = Date.now()
): void {
	if (!stepsFor(row).some(s => s.id === stepId)) throw new Error(`no step ${stepId}`)
	if (!['pass', 'fail', 'skip'].includes(verdict)) throw new Error(`bad verdict ${verdict}`)
	row.results[stepId] = { verdict, at, ...(note ? { note } : {}), ...(auto ? { auto } : {}) }
}
