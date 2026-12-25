import { jest } from '@jest/globals'
import * as publishedCore from 'baileys-core-0.6.1'

jest.unstable_mockModule('baileys-core', () => publishedCore)

const { NodeNoiseTransport } = await import('../../Utils/noise-transport')
const { exchangeFramesAfterHandshake, readFramesFromReusedBuffer } = await import('../fixtures/noise-server')

it('connects and exchanges frames with baileys-core 0.6.1, which cannot hand over the keys', async () => {
	expect('finishInitWithKeys' in publishedCore.NoiseSession.prototype).toBe(false)
	const finishInit = jest.spyOn(publishedCore.NoiseSession.prototype, 'finishInit')
	const encodeFrame = jest.spyOn(NodeNoiseTransport.prototype, 'encodeFrame')
	await exchangeFramesAfterHandshake()
	expect(finishInit).toHaveBeenCalledTimes(1)
	expect(encodeFrame).not.toHaveBeenCalled()
})

it(
	'reads all frames with baileys-core 0.6.1 when the caller uses its buffer again too early',
	readFramesFromReusedBuffer
)
