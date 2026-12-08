import assert from 'node:assert/strict'
import { test } from 'node:test'
import { autoVerdict, type Measure, parseCounterpart, record, type Row, stepsFor, summarize } from './checklist.js'

const quiet: Measure = { status: 'active', ringing: false, audioInLoudMs: 0, videoInFps: 0, upgradeRequested: false }

const row = (over: Partial<Row> = {}): Row => ({
	id: 'r1',
	number: '5511999990000',
	platform: 'android',
	direction: 'baileys-calls',
	media: 'voice',
	results: {},
	...over
})

test('parses a counterpart and rejects bad input', () => {
	assert.deepEqual(
		parseCounterpart(
			{ number: '+55 (11) 99999-0000', platform: 'iphone', direction: 'they-call', media: 'video' },
			'x'
		),
		{
			id: 'x',
			number: '5511999990000',
			platform: 'iphone',
			direction: 'they-call',
			media: 'video'
		}
	)
	assert.throws(() => parseCounterpart({ number: '123', platform: 'android' }, 'x'), /country code/)
	assert.throws(() => parseCounterpart({ number: '5511999990000', platform: 'blackberry' }, 'x'), /platform/)
})

test('who connects the call follows the direction, and both hang-ups are covered', () => {
	const outgoing = stepsFor(row()).map(s => s.id)
	assert.deepEqual(outgoing.slice(0, 2), ['place', 'answer-other'])
	const incoming = stepsFor(row({ direction: 'they-call' }))
	assert.deepEqual(
		incoming.slice(0, 2).map(s => [s.id, s.who, s.action, s.auto]),
		[
			['call-in', 'other', undefined, 'ringingIn'],
			['answer', 'baileys', 'answer', 'active']
		]
	)
	for (const steps of [outgoing, incoming.map(s => s.id)]) {
		assert.ok(steps.includes('hangup-baileys'))
		assert.ok(steps.includes('hangup-other'))
		assert.equal(new Set(steps).size, steps.length, 'step ids are unique')
	}
})

test('voice rows ask for an upgrade, video rows start with video', () => {
	const voice = stepsFor(row()).map(s => s.id)
	const video = stepsFor(row({ media: 'video' })).map(s => s.id)
	assert.ok(voice.includes('upgrade') && !voice.includes('video-out'))
	assert.ok(video.includes('video-out') && !video.includes('upgrade'))
	for (const steps of [voice, video])
		for (const id of [
			'mute',
			'other-mute',
			'camera-off',
			'other-camera-off',
			'downgrade',
			'other-upgrade',
			'screen-on'
		])
			assert.ok(steps.includes(id), id)
})

test('every Baileys-side step either runs an action or asks the user something', () => {
	for (const step of stepsFor(row())) {
		assert.ok(step.action || step.question || step.auto, step.id)
		if (step.who === 'other') assert.equal(step.action, undefined, `${step.id} is done on the other device`)
	}
})

test('automatic checks', () => {
	assert.equal(autoVerdict('audioIn', { ...quiet, audioInLoudMs: 600 }).verdict, 'pass')
	assert.equal(autoVerdict('audioIn', { ...quiet, audioInLoudMs: 100 }).verdict, 'waiting')
	assert.equal(autoVerdict('audioSilent', quiet).verdict, 'pass')
	assert.equal(autoVerdict('audioSilent', { ...quiet, status: 'connecting' }).verdict, 'waiting')
	assert.equal(autoVerdict('videoIn', { ...quiet, videoInFps: 12 }).verdict, 'pass')
	assert.equal(autoVerdict('videoStopped', { ...quiet, videoInFps: 1 }).verdict, 'waiting')
	assert.equal(autoVerdict('ringingOut', { ...quiet, status: 'offering' }).verdict, 'waiting')
	assert.equal(autoVerdict('ringingOut', { ...quiet, status: 'ringing' }).verdict, 'pass')
	assert.equal(autoVerdict('ended', { ...quiet, status: 'ended' }).verdict, 'pass')
	assert.equal(autoVerdict('ringingIn', { ...quiet, ringing: true }).verdict, 'pass')
	assert.equal(autoVerdict('upgradeRequested', { ...quiet, upgradeRequested: true }).verdict, 'pass')
	assert.match(autoVerdict('videoIn', { ...quiet, videoInFps: 12 }).detail, /12 video frames/)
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
