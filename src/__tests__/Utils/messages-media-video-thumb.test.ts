import { jest } from '@jest/globals'
import { copyFile, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

// Stand-in for ffmpeg: record the arguments, then "extract" the thumbnail by copying the
// input file (the argument after -i) to the output path (the last argument).
const execFile = jest.fn((file: string, args: string[], callback: (err: Error | null) => void) => {
	copyFile(args[args.indexOf('-i') + 1]!, args[args.length - 1]!).then(() => callback(null), callback)
})

const childProcess = await import('child_process')
jest.unstable_mockModule('child_process', () => ({ ...childProcess, execFile }))

const { generateThumbnail } = await import('../../Utils/messages-media')

describe('generateThumbnail for video', () => {
	let dir: string

	beforeEach(async () => {
		// a space in the path, as in a Windows temp folder like "C:\Users\Jane Doe\AppData\Local\Temp"
		dir = await mkdtemp(join(tmpdir(), 'baileys video thumb '))
		execFile.mockClear()
	})

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	it('passes a path containing spaces to ffmpeg as a single argument', async () => {
		const video = join(dir, 'my video.mp4')
		await writeFile(video, 'fake thumbnail bytes')

		const { thumbnail } = await generateThumbnail(video, 'video', {})

		expect(execFile).toHaveBeenCalledTimes(1)
		expect(execFile.mock.calls[0]![0]).toBe('ffmpeg')
		expect(execFile.mock.calls[0]![1]).toEqual([
			'-ss',
			'00:00:00',
			'-i',
			video,
			'-y',
			'-vf',
			'scale=32:-1',
			'-vframes',
			'1',
			'-f',
			'image2',
			expect.stringMatching(/\.jpg$/)
		])
		expect(thumbnail).toBe(Buffer.from('fake thumbnail bytes').toString('base64'))
	})
})
