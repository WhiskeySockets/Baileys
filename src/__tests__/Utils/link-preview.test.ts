import { jest } from '@jest/globals'

const getLinkPreview = jest.fn<(...args: any[]) => Promise<any>>()
jest.unstable_mockModule('link-preview-js', () => ({ getLinkPreview }))

const { getUrlInfo } = await import('../../Utils/link-preview')

describe('getUrlInfo', () => {
	beforeEach(() => {
		getLinkPreview.mockReset()
	})

	it('returns a title-only preview when the page has no image and uploadImage is set', async () => {
		getLinkPreview.mockResolvedValue({
			url: 'https://example.com/cart',
			title: 'Cart',
			description: 'Your cart',
			images: []
		})
		const uploadImage = jest.fn<any>()

		const info = await getUrlInfo('https://example.com/cart', {
			thumbnailWidth: 192,
			fetchOpts: { timeout: 3000 },
			uploadImage
		})

		expect(uploadImage).not.toHaveBeenCalled()
		expect(info).toMatchObject({
			'canonical-url': 'https://example.com/cart',
			'matched-text': 'https://example.com/cart',
			title: 'Cart',
			description: 'Your cart'
		})
		expect(info?.originalThumbnailUrl).toBeUndefined()
		expect(info?.jpegThumbnail).toBeUndefined()
		expect(info?.highQualityThumbnail).toBeUndefined()
	})

	it('returns a title-only preview when the page has no image and uploadImage is not set', async () => {
		getLinkPreview.mockResolvedValue({
			url: 'https://example.com/cart',
			title: 'Cart',
			description: 'Your cart',
			images: []
		})

		const info = await getUrlInfo('https://example.com/cart', {
			thumbnailWidth: 192,
			fetchOpts: { timeout: 3000 }
		})

		expect(info).toMatchObject({ title: 'Cart', description: 'Your cart' })
		expect(info?.jpegThumbnail).toBeUndefined()
	})
})
