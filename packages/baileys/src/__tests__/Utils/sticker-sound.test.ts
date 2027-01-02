import { jest } from '@jest/globals'
import { mp3Frame, mp3XingFrame, oggFile, opusHead } from '../TestUtils/audio'

type FfmpegCallback = (error: (Error & { code?: string | number }) | null, stdout: Buffer, stderr: Buffer) => void
let runFfmpeg: (args: string[], callback: FfmpegCallback) => void
const execFile = jest.fn((_file: string, args: string[], _options: object, callback: FfmpegCallback) => {
	// like the real one, it calls back later
	setImmediate(() => runFfmpeg(args, callback))
	return { kill: jest.fn() }
})

const childProcess = await import('child_process')
jest.unstable_mockModule('child_process', () => ({ ...childProcess, execFile }))

const { readStickerPackSound } = await import('../../Utils/sticker-sound')

const opus = oggFile(opusHead(0), 48000 * 2)
const mp3 = Buffer.concat([mp3XingFrame(40), mp3Frame(), mp3Frame()])

beforeEach(() => {
	execFile.mockClear()
	runFfmpeg = (_args, callback) => callback(null, opus, Buffer.alloc(0))
})

describe('readStickerPackSound', () => {
	it('converts an MP3 Buffer to Ogg Opus with ffmpeg', async () => {
		const sound = await readStickerPackSound(mp3)

		expect(sound.audio.equals(opus)).toBe(true)
		expect(sound.mimetype).toBe('audio/ogg; codecs=opus')
		expect(sound.seconds).toBe(2)
		const args = execFile.mock.calls[0]![1]
		expect(args).toEqual(expect.arrayContaining(['libopus', '-ac', '2', '-ar', '48000', '-b:a', '64k']))
		expect(args[args.indexOf('-format_whitelist') + 1]).toContain('mp3')
	})

	it('sends Ogg Opus as it is, without ffmpeg', async () => {
		const sound = await readStickerPackSound(opus)

		expect(sound.audio.equals(opus)).toBe(true)
		expect(execFile).not.toHaveBeenCalled()
	})

	it('converts an MP3 whose frame count reads just over 10 seconds, as gapless padding does', async () => {
		// 384 frames at 44.1 kHz read as 10.03 seconds, but with encoder delay and padding
		// trimmed the gapless sound is exactly 10 seconds, so it must reach ffmpeg
		const sound = await readStickerPackSound(Buffer.concat([mp3XingFrame(384), mp3Frame()]))

		expect(execFile).toHaveBeenCalled()
		expect(sound.mimetype).toBe('audio/ogg; codecs=opus')
	})

	it('rejects an MP3 over 10 seconds before converting it', async () => {
		await expect(readStickerPackSound(Buffer.concat([mp3XingFrame(500), mp3Frame()]))).rejects.toThrow(
			/at most 10 seconds/
		)
		expect(execFile).not.toHaveBeenCalled()
	})

	it.each<[string, Error & { code?: string | number }, number, RegExp]>([
		[
			'ffmpeg is missing',
			Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }),
			500,
			/Converting a sticker sound needs ffmpeg/
		],
		[
			'the audio cannot be converted',
			Object.assign(new Error('Command failed'), { code: 1 }),
			400,
			/ffmpeg could not convert the sticker sound/
		]
	])('rejects when %s', async (_, error, statusCode, message) => {
		runFfmpeg = (_args, callback) => callback(error, Buffer.alloc(0), Buffer.from('Invalid data'))

		await expect(readStickerPackSound(mp3)).rejects.toMatchObject({ message: expect.stringMatching(message) })
		await expect(readStickerPackSound(mp3)).rejects.toMatchObject({ output: { statusCode } })
	})
})
