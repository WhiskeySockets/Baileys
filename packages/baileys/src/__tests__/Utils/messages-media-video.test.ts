import { jest } from '@jest/globals'
import type { ChildProcess } from 'child_process'
import { EventEmitter } from 'events'

type FakeChild = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }

const spawn = jest.fn((_file: string, args: string[]) => {
	const child = new EventEmitter() as FakeChild
	child.stdout = new EventEmitter()
	child.stderr = new EventEmitter()
	queueMicrotask(() => {
		if (args.some(arg => arg.includes('broken'))) {
			child.stderr.emit('data', Buffer.from('Invalid data found when processing input'))
			child.emit('close', 1)
		} else {
			child.stdout.emit('data', Buffer.from('thumbnail bytes'))
			child.emit('close', 0)
		}
	})
	return child as unknown as ChildProcess
})

const childProcess = await import('child_process')
jest.unstable_mockModule('child_process', () => ({
	...childProcess,
	spawn
}))

const { generateThumbnail } = await import('../../Utils/messages-media')

describe('generateThumbnail for video', () => {
	it('passes a filename with spaces and a semicolon as a single FFmpeg argument and reads the pipe', async () => {
		const inputPath = 'video clip; final.mp4'
		const result = await generateThumbnail(inputPath, 'video', {})

		expect(spawn).toHaveBeenCalledWith('ffmpeg', [
			'-ss',
			'00:00:00',
			'-i',
			inputPath,
			'-an',
			'-sn',
			'-dn',
			'-map_metadata',
			'-1',
			'-vf',
			'scale=32:-1',
			'-vframes',
			'1',
			'-f',
			'image2pipe',
			'-vcodec',
			'mjpeg',
			'pipe:1'
		])
		expect(result.thumbnail).toBe(Buffer.from('thumbnail bytes').toString('base64'))
	})

	it('leaves the thumbnail empty when FFmpeg fails', async () => {
		const result = await generateThumbnail('broken.mp4', 'video', {})
		expect(result.thumbnail).toBeUndefined()
	})
})
