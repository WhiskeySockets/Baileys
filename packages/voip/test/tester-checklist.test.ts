import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	autoVerdict,
	blockedBy,
	type DirectRow,
	type GroupRow,
	type Measure,
	normalizeRow,
	parseCounterpart,
	record,
	type Row,
	stepsFor,
	stepVerdict,
	summarize
} from '../src/tester/checklist.js'

const quiet: Measure = {
	status: 'active',
	ringing: false,
	audioInLoudMs: 0,
	videoInFps: 0,
	upgradeRequested: false,
	framesSinceAccept: 0,
	fpsAtAccept: 0,
	peerOrientation: 0,
	connected: 0,
	left: 0
}

const row = (over: Partial<DirectRow> = {}): Row => ({
	kind: 'direct',
	id: 'r1',
	number: '5511999990000',
	platform: 'android',
	direction: 'baileys-calls',
	media: 'voice',
	results: {},
	...over
})

const group = (over: Partial<GroupRow> = {}): Row => ({
	kind: 'group',
	id: 'g1',
	participants: [
		{ number: '5511999990001', platform: 'android' },
		{ number: '5511999990002', platform: 'iphone' }
	],
	start: 'baileys-calls',
	media: 'voice',
	results: {},
	...over
})

const ids = (r: Row) => stepsFor(r).map(s => s.id)

test('parses a counterpart and rejects bad input', () => {
	assert.deepEqual(
		parseCounterpart(
			{ number: '+55 (11) 99999-0000', platform: 'iphone', direction: 'they-call', media: 'video' },
			'x'
		),
		{ kind: 'direct', id: 'x', number: '5511999990000', platform: 'iphone', direction: 'they-call', media: 'video' }
	)
	assert.throws(() => parseCounterpart({ number: '123', platform: 'android' }, 'x'), /country code/)
	assert.throws(() => parseCounterpart({ number: '5511999990000', platform: 'blackberry' }, 'x'), /platform/)
})

test('parses a group row', () => {
	const parsed = parseCounterpart(
		{
			kind: 'group',
			participants: [
				{ number: '+55 11 99999-0001', platform: 'android' },
				{ number: '5511999990002', platform: 'waweb' },
				{ number: '', platform: 'android' }
			],
			groupJid: '1203630@g.us',
			start: 'link',
			media: 'video'
		},
		'g'
	)
	assert.deepEqual(parsed, {
		kind: 'group',
		id: 'g',
		participants: [
			{ number: '5511999990001', platform: 'android' },
			{ number: '5511999990002', platform: 'waweb' }
		],
		groupJid: '1203630@g.us',
		start: 'link',
		media: 'video'
	})
	const one = [{ number: '5511999990001', platform: 'android' }]
	assert.throws(() => parseCounterpart({ kind: 'group', participants: one }, 'g'), /at least two/)
	const two = [...one, { number: '5511999990002', platform: 'android' }]
	assert.throws(() => parseCounterpart({ kind: 'group', participants: two, groupJid: 'abc' }, 'g'), /@g.us/)
	const twice = [...one, { number: '+55 11 99999-0001', platform: 'iphone' }]
	assert.throws(() => parseCounterpart({ kind: 'group', participants: twice }, 'g'), /different number/)
})

test('rows saved before group rows existed load as direct rows', () => {
	const old = {
		id: 'r',
		number: '5511999990000',
		platform: 'android',
		direction: 'baileys-calls',
		media: 'voice',
		results: {}
	}
	assert.equal(normalizeRow(old as unknown as Row).kind, 'direct')
})

test('who connects the call follows the direction, and both hang-ups are covered', () => {
	assert.deepEqual(ids(row()).slice(0, 2), ['place', 'answer-other'])
	const incoming = stepsFor(row({ direction: 'they-call' }))
	assert.deepEqual(
		incoming.slice(0, 2).map(s => [s.id, s.who, s.action, s.auto]),
		[
			['call-in', 'other', undefined, 'ringingIn'],
			['answer', 'baileys', 'answer', 'active']
		]
	)
	for (const steps of [ids(row()), incoming.map(s => s.id)]) {
		assert.ok(steps.includes('hangup-baileys'))
		assert.ok(steps.includes('hangup-other'))
	}
})

test('step ids are unique in every kind of row', () => {
	const rows = [
		row(),
		row({ media: 'video', direction: 'they-call' }),
		group(),
		group({ start: 'link', media: 'video' }),
		group({ start: 'they-call' })
	]
	for (const r of rows) assert.equal(new Set(ids(r)).size, ids(r).length)
})

test('voice rows ask for an upgrade, video rows start with video', () => {
	const voice = ids(row())
	const video = ids(row({ media: 'video' }))
	assert.ok(voice.includes('upgrade') && !voice.includes('video-out'))
	assert.ok(video.includes('video-out') && !video.includes('upgrade'))
	for (const steps of [voice, video])
		for (const id of [
			'mute',
			'other-mute',
			'camera-off',
			'other-camera-off',
			'rotate-baileys',
			'rotate-other',
			'screen-on'
		])
			assert.ok(steps.includes(id), id)
})

test('switching to voice comes first, then their video request, then accepting it', () => {
	const steps = stepsFor(row())
	const at = (id: string) => steps.findIndex(s => s.id === id)
	assert.ok(at('downgrade') < at('other-upgrade') && at('other-upgrade') < at('accept-upgrade'))
	const downgrade = steps[at('downgrade')]!
	assert.equal(downgrade.auto, 'voiceOnly')
	assert.match(downgrade.instruction, /camera off on Android/)
	assert.equal(steps[at('other-upgrade')]!.after, 'downgrade')
	assert.equal(steps[at('accept-upgrade')]!.after, 'other-upgrade')
	assert.equal(steps[at('accept-upgrade')]!.auto, 'videoAfterAccept')
})

test('group rows cover joining, everyone hearing everyone, mute, video, leaving', () => {
	const steps = ids(group())
	assert.deepEqual(steps.slice(0, 2), ['start', 'join'])
	for (const id of [
		'hears-baileys-1',
		'baileys-hears-1',
		'hears-baileys-2',
		'baileys-hears-2',
		'mute',
		'others-mute',
		'camera-on',
		'video-in',
		'someone-leaves',
		'baileys-leaves'
	])
		assert.ok(steps.includes(id), id)
	assert.equal(stepsFor(group({ start: 'link' }))[0]!.action, 'linkCall')
	assert.equal(stepsFor(group({ start: 'they-call' }))[0]!.auto, 'ringingIn')
	// Group calls never reach "active" in the engine, so no group step depends on it.
	for (const r of [group(), group({ start: 'link' }), group({ start: 'they-call' })])
		assert.ok(stepsFor(r).every(s => s.auto !== 'active'))
})

test('every step either runs an action, asks something or checks something; other devices run no actions', () => {
	for (const r of [row(), group()])
		for (const step of stepsFor(r)) {
			assert.ok(step.action || step.question || step.auto, step.id)
			if (step.who === 'other') assert.equal(step.action, undefined, `${step.id} is done on the other device`)
		}
})

test('automatic checks', () => {
	assert.equal(autoVerdict('audioIn', { ...quiet, audioInLoudMs: 600 }).verdict, 'pass')
	assert.equal(autoVerdict('audioIn', { ...quiet, audioInLoudMs: 100 }).verdict, 'waiting')
	assert.equal(autoVerdict('audioSilent', quiet).verdict, 'pass')
	assert.equal(autoVerdict('audioSilent', { ...quiet, status: 'connecting' }).verdict, 'waiting')
	assert.equal(
		autoVerdict('audioSilent', { ...quiet, status: 'connecting', connected: 2 }).verdict,
		'pass',
		'group call'
	)
	assert.equal(autoVerdict('videoIn', { ...quiet, videoInFps: 12 }).verdict, 'pass')
	assert.equal(autoVerdict('videoStopped', { ...quiet, videoInFps: 1 }).verdict, 'waiting')
	assert.equal(autoVerdict('ringingOut', { ...quiet, status: 'offering' }).verdict, 'waiting')
	assert.equal(autoVerdict('ringingOut', { ...quiet, status: 'ringing' }).verdict, 'pass')
	assert.equal(autoVerdict('ended', { ...quiet, status: 'ended' }).verdict, 'pass')
	assert.equal(autoVerdict('ringingIn', { ...quiet, ringing: true }).verdict, 'pass')
	assert.equal(autoVerdict('upgradeRequested', { ...quiet, upgradeRequested: true }).verdict, 'pass')
	assert.match(autoVerdict('videoIn', { ...quiet, videoInFps: 12 }).detail, /12 video frames/)
	assert.equal(autoVerdict('peerRotated', { ...quiet, peerOrientation: 1 }).verdict, 'pass')
	assert.equal(autoVerdict('rosterConnected', { ...quiet, connected: 2 }).verdict, 'pass')
	assert.equal(autoVerdict('participantLeft', { ...quiet, left: 1 }).verdict, 'pass')
})

test('voice only needs no incoming frames and both directions inactive', () => {
	const voice = { ...quiet, localVideo: 'stopped', peerVideo: 'stopped' }
	assert.equal(autoVerdict('voiceOnly', voice).verdict, 'pass')
	// The run that exposed this: Baileys stopped, the Android kept sending 15 fps.
	assert.equal(autoVerdict('voiceOnly', { ...voice, peerVideo: 'enabled', videoInFps: 15 }).verdict, 'waiting')
	assert.equal(autoVerdict('voiceOnly', { ...voice, peerVideo: 'enabled' }).verdict, 'waiting')
	assert.equal(autoVerdict('voiceOnly', { ...voice, localVideo: 'enabled' }).verdict, 'waiting')
	assert.equal(autoVerdict('voiceOnly', { ...quiet }).verdict, 'waiting', 'unknown states are not voice')
})

test('accepting video passes only on frames that arrive after accepting', () => {
	assert.equal(autoVerdict('videoAfterAccept', { ...quiet, videoInFps: 15 }).verdict, 'waiting')
	const accepted = { ...quiet, acceptedAt: 1 }
	assert.equal(autoVerdict('videoAfterAccept', { ...accepted, framesSinceAccept: 3 }).verdict, 'waiting')
	assert.equal(autoVerdict('videoAfterAccept', { ...accepted, framesSinceAccept: 30 }).verdict, 'pass')
	const stale = autoVerdict('videoAfterAccept', { ...accepted, fpsAtAccept: 15, framesSinceAccept: 300 })
	assert.equal(stale.verdict, 'waiting')
	assert.match(stale.detail, /already arriving/)
})

test('recording results and the summary', () => {
	const r = row()
	const total = stepsFor(r).length
	assert.deepEqual(summarize(r), { pass: 0, fail: 0, skip: 0, pending: total, total })
	record(r, 'place', 'pass', undefined, 'pass: call is ringing', 1)
	record(r, 'mute', 'fail', 'still audible on the phone', undefined, 2)
	record(r, 'screen-on', 'skip', undefined, undefined, 3)
	assert.deepEqual(summarize(r), { pass: 1, fail: 1, skip: 1, pending: total - 3, total })
	assert.deepEqual(r.results.mute, { verdict: 'fail', note: 'still audible on the phone', at: 2 })
	assert.deepEqual(r.results.place, { verdict: 'pass', auto: 'pass: call is ringing', at: 1 })
	record(r, 'mute', 'pass', undefined, undefined, 4)
	assert.equal(summarize(r).fail, 0, 'a new verdict replaces the old one')
	assert.throws(() => record(r, 'nope', 'pass'), /no step/)
	assert.throws(() => record(r, 'place', 'maybe' as 'pass'), /bad verdict/)
})

test('a gated step cannot pass before its prerequisite', () => {
	const r = row()
	const accept = stepsFor(r).find(s => s.id === 'accept-upgrade')!
	assert.match(blockedBy(r, accept) ?? '', /other-upgrade/)
	assert.throws(() => record(r, 'accept-upgrade', 'pass'), /other-upgrade/)
	assert.throws(() => record(r, 'other-upgrade', 'pass'), /downgrade/)
	record(r, 'other-upgrade', 'fail', 'no request arrived')
	record(r, 'downgrade', 'pass')
	record(r, 'other-upgrade', 'pass')
	record(r, 'accept-upgrade', 'pass')
	assert.equal(blockedBy(r, accept), undefined)
})

test('automatic evidence only counts for the call the row and attempt started', () => {
	const direct = row()
	const step = (id: string) => stepsFor(direct).find(s => s.id === id)!
	const active = { ...quiet, status: 'active' }
	assert.equal(
		stepVerdict(direct, step('answer-other'), active, undefined),
		undefined,
		'a call from the plain controls'
	)
	assert.equal(stepVerdict(direct, step('answer-other'), active, { rowId: 'other', attempt: 1 }), undefined)
	assert.equal(stepVerdict(direct, step('answer-other'), active, { rowId: 'r1', attempt: 1 })?.verdict, 'pass')
	// The second call of the row: the first call's end says nothing about it.
	const ended = { ...quiet, status: 'ended' }
	assert.equal(stepVerdict(direct, step('hangup-other'), ended, { rowId: 'r1', attempt: 1 }), undefined)
	assert.equal(stepVerdict(direct, step('hangup-other'), ended, { rowId: 'r1', attempt: 2 })?.verdict, 'pass')
	assert.equal(stepVerdict(direct, step('place-2'), quiet, { rowId: 'r1', attempt: 2 })?.verdict, 'pass')
	assert.equal(stepVerdict(direct, step('audio-out'), quiet, { rowId: 'r1', attempt: 1 }), undefined, 'no check')
	const theyCall = row({ direction: 'they-call' })
	const ringing = stepsFor(theyCall).find(s => s.id === 'call-in')!
	assert.equal(stepVerdict(theyCall, ringing, { ...quiet, ringing: true }, undefined)?.verdict, 'pass')
})

test('a group row joins once every listed participant is connected', () => {
	const g = group()
	const join = stepsFor(g).find(s => s.id === 'join')!
	const origin = { rowId: 'g1', attempt: 1 }
	assert.equal(stepVerdict(g, join, { ...quiet, connected: 1 }, origin)?.verdict, 'waiting')
	assert.equal(stepVerdict(g, join, { ...quiet, connected: 2 }, origin)?.verdict, 'pass')
})
