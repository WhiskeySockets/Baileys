import { execFileSync, spawnSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { generateThumbnail } from '../../Utils/messages-media'

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0

;(hasFfmpeg ? describe : describe.skip)('video thumbnails with the installed ffmpeg', () => {
	let folder: string
	const makeVideo = (name: string, ...codec: string[]) => {
		const path = join(folder, name)
		execFileSync('ffmpeg', ['-f', 'lavfi', '-i', 'color=red:size=64x64:rate=5:duration=1', ...codec, '-y', path], {
			stdio: 'ignore'
		})
		return path
	}

	beforeEach(() => {
		folder = mkdtempSync(join(tmpdir(), 'baileys-thumb-'))
	})

	afterEach(() => rmSync(folder, { recursive: true, force: true }))

	it.each([
		['mp4', 'clip.mp4'],
		['mov', 'clip.mov'],
		['mkv', 'clip.mkv'],
		['avi', 'clip.avi'],
		['gif', 'clip.gif'],
		['ts', 'clip.ts'],
		['mpg', 'clip.mpg']
	])('makes a thumbnail of a %s file', async (type, name) => {
		const codec = type === 'gif' ? [] : type === 'mpg' ? ['-r', '25'] : ['-c:v', 'mpeg4']
		const { thumbnail } = await generateThumbnail(makeVideo(name, ...codec), 'video', {})
		expect(Buffer.from(thumbnail!, 'base64').subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
	})

	it('does not open the files a playlist names', async () => {
		makeVideo('private.mp4', '-c:v', 'mpeg4')
		const playlist = join(folder, 'upload')
		writeFileSync(playlist, "ffconcat version 1.0\nfile 'private.mp4'\n")

		const { thumbnail } = await generateThumbnail(playlist, 'video', {})
		expect(thumbnail).toBeUndefined()
	})
})
