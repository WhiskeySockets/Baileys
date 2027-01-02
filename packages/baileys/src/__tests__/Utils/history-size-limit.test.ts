import { jest } from '@jest/globals'
import { proto } from 'protococktail'
import { Readable } from 'stream'
import { deflateSync } from 'zlib'

const media = await import('../../Utils/messages-media')
const downloadContentFromMessage = jest.fn<() => Promise<Readable>>()
jest.unstable_mockModule('../../Utils/messages-media', () => ({ ...media, downloadContentFromMessage }))

const { downloadAndProcessHistorySyncNotification, downloadHistory, HISTORY_MAX_INFLATED_BYTES } =
	await import('../../Utils/history')

const encode = (pushname: string) =>
	proto.HistorySync.encode({
		syncType: proto.HistorySync.HistorySyncType.PUSH_NAME,
		pushnames: [{ id: '15550001111@s.whatsapp.net', pushname }]
	}).finish()

const LIMIT = 1024 * 1024
const small = deflateSync(encode('Alice'))
const bomb = deflateSync(encode('a'.repeat(8 * LIMIT)))

describe('history sync size limit', () => {
	it('leaves room for large accounts', () => {
		expect(HISTORY_MAX_INFLATED_BYTES).toBeGreaterThanOrEqual(256 * 1024 * 1024)
	})

	it('refuses a downloaded part that unpacks beyond the limit', async () => {
		expect(bomb.length).toBeLessThan(LIMIT / 10)
		const source = Readable.from([bomb])
		downloadContentFromMessage.mockResolvedValue(source)

		await expect(downloadHistory({}, {}, undefined, LIMIT)).rejects.toMatchObject({ output: { statusCode: 413 } })
		expect(source.destroyed).toBe(true)
	})

	it('refuses an inline part that unpacks beyond the limit', async () => {
		await expect(
			downloadAndProcessHistorySyncNotification(
				{ initialHistBootstrapInlinePayload: bomb },
				{},
				undefined,
				undefined,
				LIMIT
			)
		).rejects.toMatchObject({ output: { statusCode: 413 } })
	})

	it('reads normal parts, downloaded and inline', async () => {
		downloadContentFromMessage.mockResolvedValue(Readable.from([small]))
		const downloaded = await downloadAndProcessHistorySyncNotification({}, {}, undefined, undefined, LIMIT)
		const inline = await downloadAndProcessHistorySyncNotification(
			{ initialHistBootstrapInlinePayload: small },
			{},
			undefined,
			undefined,
			LIMIT
		)

		expect(downloaded.contacts).toEqual([{ id: '15550001111@s.whatsapp.net', notify: 'Alice' }])
		expect(inline.contacts).toEqual(downloaded.contacts)
	})

	it('still reports damaged data as such', async () => {
		await expect(
			downloadAndProcessHistorySyncNotification({ initialHistBootstrapInlinePayload: Buffer.from('no') }, {})
		).rejects.toMatchObject({ code: 'Z_DATA_ERROR' })
	})
})
