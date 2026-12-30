import { generateWAMessageContent } from '../../Utils/messages'

describe('generateWAMessageContent requestLocation', () => {
	it('builds a requestLocationMessage', async () => {
		const content = await generateWAMessageContent({ requestLocation: true }, {} as any)
		expect(content.requestLocationMessage).toBeDefined()
	})
})
