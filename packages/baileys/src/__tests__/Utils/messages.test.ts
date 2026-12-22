import type { WAMediaUploadFunction } from '../../Types'
import { prepareWAMessageMedia } from '../../Utils/messages'
import { ftyp, mp4Box, mvhd, tkhd, trak } from '../TestUtils/mp4'

const upload: WAMediaUploadFunction = async () => ({
	mediaUrl: 'https://mmg.whatsapp.net/v/t62.7161-24/test.enc',
	directPath: '/v/t62.7161-24/test.enc'
})

const video = Buffer.concat([
	ftyp(),
	mp4Box('mdat', Buffer.alloc(2048)),
	mp4Box('moov', mvhd({ timescale: 1000, duration: 34_750 }), trak(tkhd({ width: 1920, height: 1080 }), 'vide'))
])

describe('prepareWAMessageMedia', () => {
	it('fills in the duration & size of a video from the file', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video }, { upload })

		expect(videoMessage).toMatchObject({ seconds: 35, width: 1920, height: 1080 })
	})

	it('fills in a video note the same way', async () => {
		const { ptvMessage } = await prepareWAMessageMedia({ video, ptv: true }, { upload })

		expect(ptvMessage).toMatchObject({ seconds: 35, width: 1920, height: 1080 })
	})

	it('fills in a video sent to a channel the same way', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video }, { upload, jid: '120363000000000000@newsletter' })

		expect(videoMessage).toMatchObject({ seconds: 35, width: 1920, height: 1080 })
	})

	it('keeps the duration & size the caller set', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video, seconds: 7, width: 480, height: 848 }, { upload })

		expect(videoMessage).toMatchObject({ seconds: 7, width: 480, height: 848 })
	})

	it('fills in only the duration when the caller set the size', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video, width: 480, height: 848 }, { upload })

		expect(videoMessage).toMatchObject({ seconds: 35, width: 480, height: 848 })
	})

	it('still sends a video it cannot read metadata from', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video: Buffer.from('not an mp4') }, { upload })

		expect(videoMessage?.directPath).toBe('/v/t62.7161-24/test.enc')
		expect(videoMessage?.seconds).toBeFalsy()
		expect(videoMessage?.width).toBeFalsy()
	})

	it('carries a streaming sidecar on the video message', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video }, { upload })

		expect(videoMessage?.streamingSidecar?.length).toBe(10)
	})

	it('carries a streaming sidecar on the audio message', async () => {
		const { audioMessage } = await prepareWAMessageMedia({ audio: Buffer.alloc(2048), seconds: 3 }, { upload })

		expect(audioMessage?.streamingSidecar?.length).toBe(10)
	})

	it('replaces a caller-supplied streaming sidecar with the fresh one', async () => {
		const stale = Buffer.alloc(10, 9)
		const { videoMessage } = await prepareWAMessageMedia({ video, streamingSidecar: stale } as any, { upload })

		expect(videoMessage?.streamingSidecar?.length).toBe(10)
		expect(Buffer.from(videoMessage!.streamingSidecar!)).not.toEqual(stale)
	})

	it('leaves the streaming sidecar unset for channel media', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video, streamingSidecar: Buffer.alloc(10, 9) } as any, {
			upload,
			jid: '120363000000000000@newsletter'
		})

		expect(videoMessage?.streamingSidecar).toBeFalsy()
	})
})

describe('prepareWAMessageMedia sidecars', () => {
	it('drops caller-supplied sidecar fields', async () => {
		const { imageMessage } = await prepareWAMessageMedia(
			{
				image: Buffer.from('not a jpeg'),
				scansSidecar: Buffer.alloc(10),
				scanLengths: [1, 2, 3],
				jpegThumbnail: ''
			} as never,
			{ upload }
		)
		expect(imageMessage?.scansSidecar).toBeFalsy()
		expect(imageMessage?.scanLengths?.length).toBeFalsy()
	})
})
