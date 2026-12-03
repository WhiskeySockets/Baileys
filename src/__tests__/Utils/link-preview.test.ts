import { jest } from '@jest/globals'
import type { getLinkPreview as GetLinkPreview } from 'link-preview-js'
import type { WAMediaUploadFunction } from '../../Types'

const getLinkPreview = jest.fn<typeof GetLinkPreview>()
jest.unstable_mockModule('link-preview-js', () => ({ getLinkPreview }))

const { getUrlInfo } = await import('../../Utils/link-preview')

/** Page metadata as returned by link-preview-js for an HTML page with no og:image */
const noImagePage = {
	charset: 'utf-8',
	url: 'https://example.com/cart',
	title: 'Cart',
	siteName: undefined,
	author: undefined,
	description: 'Your cart',
	mediaType: 'website',
	contentType: 'text/html',
	images: [],
	videos: [],
	favicons: []
}

describe('getUrlInfo', () => {
	beforeEach(() => {
		getLinkPreview.mockReset()
	})

	it('returns a title-only preview when the page has no image and uploadImage is set', async () => {
		getLinkPreview.mockResolvedValue(noImagePage)
		const uploadImage = jest.fn<WAMediaUploadFunction>()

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
		getLinkPreview.mockResolvedValue(noImagePage)

		const info = await getUrlInfo('https://example.com/cart', {
			thumbnailWidth: 192,
			fetchOpts: { timeout: 3000 }
		})

		expect(info).toMatchObject({ title: 'Cart', description: 'Your cart' })
		expect(info?.jpegThumbnail).toBeUndefined()
	})
})
