import { jest } from '@jest/globals'
import { createDecipheriv } from 'crypto'
import { EventEmitter } from 'events'
import { promises as fs } from 'fs'
import P from 'pino'
import { proto } from 'protococktail'
import type {
	AnyMessageContent,
	AuthenticationCreds,
	BaileysEventEmitter,
	ChatThemeChange,
	ChatThemeOptions,
	MessageContentGenerationOptions,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	WAMessage
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { getChatThemeChange } from '../../Utils/chat-theme'
import { hkdf } from '../../Utils/crypto'
import { generateWAMessageContent } from '../../Utils/messages'
import processMessage from '../../Utils/process-message'

const GROUP = '120363000000000000@g.us'
const MEMBER = '100000000000001@lid'
const MEMBER_PN = '5550001111@s.whatsapp.net'
const ME = '5550009999@s.whatsapp.net'

const upload = jest.fn<MessageContentGenerationOptions['upload']>()
const options = (jid = GROUP) => ({ jid, upload }) as MessageContentGenerationOptions

/** Builds the message, puts it through the wire format and returns its theme */
const build = async (chatTheme: ChatThemeOptions | false, jid?: string) => {
	const content = await generateWAMessageContent({ chatTheme }, options(jid))
	const decoded = proto.Message.decode(proto.Message.encode(content).finish())
	expect(decoded.protocolMessage?.type).toBe(proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING)
	return decoded.protocolMessage!.chatThemeSetting!
}

const received = (setting: proto.Message.IChatThemeSetting | null, key: Partial<WAMessage['key']> = {}): WAMessage => ({
	key: { remoteJid: GROUP, participant: MEMBER, participantAlt: MEMBER_PN, fromMe: false, id: 'THEME_1', ...key },
	message: {
		protocolMessage: { type: proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING, chatThemeSetting: setting }
	},
	messageTimestamp: 1675888000
})

describe('sending a chat theme', () => {
	beforeEach(() => upload.mockReset())

	it('sends colors on their own', async () => {
		const before = Date.now()
		const setting = await build({ colorScheme: 'Royal-Blue@Tonal' })
		expect(setting.colorSchemeId).toBe('Royal-Blue@Tonal')
		expect(setting.defaultWallpaper).toBeFalsy()
		expect(setting.solidColor).toBeFalsy()
		expect(Number(setting.settingTimestampMs)).toBeGreaterThanOrEqual(before)
	})

	it('sends one color for both themes of the app', async () => {
		const { solidColor } = await build({ wallpaper: { type: 'solid', color: '#ff0000', doodle: false } })
		expect(solidColor).toMatchObject({
			backgroundLightArgb: 0xffff0000,
			backgroundDarkArgb: 0xffff0000,
			isDoodleEnabled: false
		})
	})

	it('keeps the alpha of the doodle color and drops it from the background', async () => {
		const { solidColor } = await build({
			wallpaper: { type: 'solid', color: { light: '#11223344', dark: '#445566' }, doodleColor: '#AABBCC80' }
		})
		expect(solidColor).toMatchObject({
			backgroundLightArgb: 0xff112233,
			backgroundDarkArgb: 0xff445566,
			doodleLightArgb: 0x80aabbcc,
			doodleDarkArgb: 0x80aabbcc
		})
	})

	it('sends the wallpapers that come with WhatsApp', async () => {
		expect((await build({ wallpaper: { type: 'default' } })).defaultWallpaper).toBeTruthy()
		expect(
			(await build({ wallpaper: { type: 'stock', id: 'wallpaper_sunset_001', dim: 0.5 } })).stockImage
		).toMatchObject({ stockImageId: 'wallpaper_sunset_001', dimLevel: 0.5 })
		expect((await build({ wallpaper: { type: 'animated', id: 'aurora' } })).animatedWallpaper).toMatchObject({
			animatedWallpaperId: 'aurora'
		})
	})

	it('uploads your own picture with the keys Android uses', async () => {
		let encrypted: Buffer | undefined
		let path: string | undefined
		upload.mockImplementation(async (file, { mediaType }) => {
			expect(mediaType).toBe('chat-wallpaper-image')
			path = file as string
			encrypted = await fs.readFile(path)
			return { mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' }
		})
		const picture = Buffer.from('a picture')
		const { customImage } = await build({ wallpaper: { type: 'custom', image: picture, dim: 0.25 } })
		expect(customImage).toMatchObject({ directPath: '/x', dimLevel: 0.25 })
		expect(customImage!.fileSha256).toHaveLength(32)
		expect(customImage!.fileEncSha256).toHaveLength(32)

		const keys = Buffer.from(hkdf(customImage!.mediaKey!, 112, { info: 'WhatsApp Chat Wallpaper Keys' }))
		const decipher = createDecipheriv('aes-256-cbc', keys.subarray(16, 48), keys.subarray(0, 16))
		const plain = Buffer.concat([decipher.update(encrypted!.subarray(0, -10)), decipher.final()])
		expect(plain).toEqual(picture)
		await expect(fs.access(path!)).rejects.toThrow()
	})

	it('fails when the upload gives no path to download from', async () => {
		upload.mockResolvedValue({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '' })
		await expect(build({ wallpaper: { type: 'custom', image: Buffer.from('x') } })).rejects.toThrow('directPath')
	})

	it('removes the theme with false', async () => {
		const setting = await build(false)
		expect(setting.clearTheme).toBe(true)
		expect(Number(setting.settingTimestampMs)).toBeGreaterThan(0)
	})

	it.each([MEMBER, MEMBER_PN])('works in the private chat %s', async jid => {
		expect((await build({ colorScheme: 'Red' }, jid)).colorSchemeId).toBe('Red')
	})

	it.each([
		['an empty theme', {}],
		['true', true],
		['a color name', { wallpaper: { type: 'solid', color: 'red' } }],
		['a color with one half missing', { wallpaper: { type: 'solid', color: { light: '#ffffff' } } }],
		['a dim level over 1', { wallpaper: { type: 'stock', id: 'x', dim: 50 } }],
		['a stock picture without an id', { wallpaper: { type: 'stock' } }],
		['an unknown wallpaper', { wallpaper: { type: 'video' } }],
		['a dim level over 1 on your own picture', { wallpaper: { type: 'custom', image: Buffer.from('x'), dim: 2 } }]
	])('refuses %s', async (_, chatTheme) => {
		await expect(generateWAMessageContent({ chatTheme } as AnyMessageContent, options())).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		expect(upload).not.toHaveBeenCalled()
	})

	it.each(['120363000000000001@newsletter', 'status@broadcast', '123@broadcast'])('refuses %s', async jid => {
		await expect(generateWAMessageContent({ chatTheme: false }, options(jid))).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
	})
})

describe('receiving a chat theme', () => {
	it('reads back what was sent', async () => {
		const wallpaper = {
			type: 'solid' as const,
			color: { light: '#112233', dark: '#445566' },
			doodle: true,
			doodleColor: { light: '#ffffff4d', dark: '#ffffff' }
		}
		const setting = await build({ colorScheme: 'Lime', wallpaper })
		expect(getChatThemeChange(received(setting))).toEqual({
			id: GROUP,
			theme: { colorScheme: 'Lime', wallpaper },
			timestamp: Number(setting.settingTimestampMs),
			author: MEMBER,
			authorAlt: MEMBER_PN
		})
	})

	it('gives a custom picture in a form that can be downloaded', () => {
		const mediaKey = new Uint8Array(32).fill(1)
		const fileSha256 = new Uint8Array(32).fill(2)
		const change = getChatThemeChange(
			received({ settingTimestampMs: 5, customImage: { directPath: '/x', mediaKey, fileSha256, dimLevel: 7 } })
		)
		expect(change?.theme?.wallpaper).toEqual({
			type: 'custom',
			media: { directPath: '/x', mediaKey, fileSha256 },
			dim: 1
		})
	})

	it('gives null for a removed theme, whatever else is in it', () => {
		const change = getChatThemeChange(received({ settingTimestampMs: 5, clearTheme: true, colorSchemeId: 'Red' }))
		expect(change).toMatchObject({ theme: null, timestamp: 5 })
	})

	it('names the author in a private chat', () => {
		const setting = { settingTimestampMs: 5, colorSchemeId: 'Red' }
		const key = { remoteJid: MEMBER, remoteJidAlt: MEMBER_PN, participant: undefined, participantAlt: undefined }
		expect(getChatThemeChange(received(setting, key), ME)).toMatchObject({ author: MEMBER, authorAlt: MEMBER_PN })
		const mine = getChatThemeChange(received(setting, { ...key, fromMe: true }), ME)
		expect(mine?.author).toBe(ME)
		expect(mine?.authorAlt).toBeUndefined()
	})

	it.each<[string, proto.Message.IChatThemeSetting | null, Partial<WAMessage['key']>]>([
		['without a setting', null, {}],
		['without a time', { colorSchemeId: 'Red' }, {}],
		['dated too far ahead', { settingTimestampMs: Date.now() + 3_600_000, colorSchemeId: 'Red' }, {}],
		['with nothing in it', { settingTimestampMs: 5 }, {}],
		['in a channel', { settingTimestampMs: 5, colorSchemeId: 'Red' }, { remoteJid: '1@newsletter' }]
	])('ignores one %s', (_, setting, key) => {
		expect(getChatThemeChange(received(setting, key))).toBeUndefined()
	})

	const process = async (message: WAMessage) => {
		const ev = new EventEmitter()
		const updates: ChatThemeChange[] = []
		ev.on('chat-theme.update', (update: ChatThemeChange) => updates.push(update))
		await processMessage(message, {
			shouldProcessHistoryMsg: false,
			ev: ev as unknown as BaileysEventEmitter,
			creds: { ...initAuthCreds(), me: { id: ME } } as AuthenticationCreds,
			keyStore: {} as unknown as SignalKeyStoreWithTransaction,
			signalRepository: {} as unknown as SignalRepositoryWithLIDStore,
			logger: P({ level: 'silent' }),
			options: {},
			getMessage: async () => undefined
		})
		return updates
	}

	it('emits chat-theme.update', async () => {
		const change: ChatThemeChange = {
			id: GROUP,
			theme: { colorScheme: 'Red' },
			timestamp: 5,
			author: MEMBER,
			authorAlt: MEMBER_PN
		}
		expect(await process(received({ settingTimestampMs: 5, colorSchemeId: 'Red' }))).toEqual([change])
	})

	it('emits nothing for a theme phones would not apply', async () => {
		expect(await process(received({ colorSchemeId: 'Red' }))).toEqual([])
	})
})
