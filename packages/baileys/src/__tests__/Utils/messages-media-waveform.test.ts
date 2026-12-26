import { jest } from '@jest/globals'

const samples = new Float32Array(6400).map((_, i) => (i < 3200 ? 0.25 : 0.5))

let decoded: unknown
const decoder = jest.fn(async () => decoded)

jest.unstable_mockModule('audio-decode', () => ({ default: decoder }))

const { getAudioWaveform } = await import('../../Utils/messages-media')

const expectedWaveform = new Uint8Array(64).map((_, i) => (i < 32 ? 50 : 100))

describe('getAudioWaveform', () => {
	it('reads the first channel from an audio-decode 2.x AudioBuffer', async () => {
		decoded = { getChannelData: (channel: number) => (channel === 0 ? samples : new Float32Array(0)) }

		const waveform = await getAudioWaveform(Buffer.from('audio'))

		expect(waveform).toEqual(expectedWaveform)
	})

	it('reads the first channel from an audio-decode 3.x result', async () => {
		decoded = { channelData: [samples, new Float32Array(samples.length)], sampleRate: 48000 }

		const waveform = await getAudioWaveform(Buffer.from('audio'))

		expect(waveform).toEqual(expectedWaveform)
	})

	it('passes audio-decode only the audio, when the buffer is a slice of a larger one', async () => {
		decoded = { channelData: [samples], sampleRate: 48000 }
		const pool = Buffer.concat([Buffer.from('other data'), Buffer.from('RIFF....WAVE')])

		await getAudioWaveform(pool.subarray(10))

		// audio-decode reads the whole ArrayBuffer behind the view it gets
		const [view] = decoder.mock.calls.at(-1) as unknown as [Uint8Array]
		expect(Buffer.from(view.buffer).toString('latin1')).toBe('RIFF....WAVE')
	})

	it('keeps the shape of audio shorter than the 64 waveform bars', async () => {
		// fewer samples than bars: each bar used to average an empty block, so every bar came out 0
		decoded = {
			channelData: [new Float32Array(32).map((_, i) => (i < 16 ? 0.25 : 0.5))],
			sampleRate: 48000
		}

		const waveform = await getAudioWaveform(Buffer.from('audio'))

		expect(waveform).toEqual(expectedWaveform)
	})
})
