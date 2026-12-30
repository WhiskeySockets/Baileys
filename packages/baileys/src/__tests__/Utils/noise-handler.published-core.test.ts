import { jest } from '@jest/globals'

// TypeScript must not see this name: it is the same package and version as the core in this repository,
// and ts-jest then fails to compile any test on its own
const PUBLISHED_CORE = 'baileys-core-0.6.1' as string
const publishedCore = (await import(PUBLISHED_CORE)) as typeof import('baileys-core')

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
