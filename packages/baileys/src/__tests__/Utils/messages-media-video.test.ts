import { jest } from '@jest/globals'
import { writeFileSync } from 'fs'

const execFile = jest.fn((_file: string, args: string[], _options: object, callback: (error: Error | null) => void) => {
	const outputPath = args.at(-1)
	if (!outputPath) throw new Error('Missing FFmpeg output path')
	writeFileSync(outputPath, 'thumbnail bytes')
	callback(null)
})

const childProcess = await import('child_process')
jest.unstable_mockModule('child_process', () => ({
	...childProcess,
	exec: (_command: string, callback: (error: Error) => void) => callback(new Error('Shell invocation is unexpected')),
	execFile
}))

const { generateThumbnail } = await import('../../Utils/messages-media')

describe('generateThumbnail for video', () => {
	it('passes a filename with spaces and a semicolon as a single FFmpeg argument', async () => {
		const inputPath = 'video clip; final.mp4'
		const result = await generateThumbnail(inputPath, 'video', {})

		expect(execFile).toHaveBeenCalledWith(
			'ffmpeg',
			[
				'-nostdin',
				'-protocol_whitelist',
				'file',
				'-format_whitelist',
				expect.not.stringMatching(/concat|hls|image2/),
				'-ss',
				'00:00:00',
				'-i',
				`file:${inputPath}`,
				'-y',
				'-vf',
				'scale=32:-1',
				'-vframes',
				'1',
				'-f',
				'image2',
				expect.stringMatching(/\.jpg$/)
			],
			{ timeout: 60_000, killSignal: 'SIGKILL' },
			expect.any(Function)
		)
		expect(result.thumbnail).toBe(Buffer.from('thumbnail bytes').toString('base64'))
	})

	it('still lets an app pass a link', async () => {
		await generateThumbnail('https://example.com/video.mp4', 'video', {})

		const args = execFile.mock.lastCall![1]
		expect(args[args.indexOf('-i') + 1]).toBe('https://example.com/video.mp4')
		expect(args[args.indexOf('-protocol_whitelist') + 1]).toBe('http,https,tcp,tls')
	})
})
