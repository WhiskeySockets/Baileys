import { Boom } from '@hapi/boom'
import { promises as fs } from 'fs'
import { proto } from 'protococktail'
import type {
	ChatTheme,
	ChatThemeChange,
	ChatThemeColorPair,
	ChatThemeOptions,
	MessageContentGenerationOptions,
	WAMessage
} from '../Types'
import { isJidGroup, isJidNewsletter, isJidStatusBroadcast, isLidUser, isPnUser, jidNormalizedUser } from '../WABinary'
import { toNumber } from './generics'
import { normalizeMessageContent } from './messages'
import { encryptedStream, isUsableUploadDirectPath, safeUploadLoggerFrom, uploadErrorLogFields } from './messages-media'

const CHAT_THEME_SETTING = proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING

/** Android ignores a theme dated further ahead of its clock than this */
const MAX_FUTURE_MS = 5 * 60 * 1000

const invalidTheme = (message: string, data?: unknown) => new Boom(message, { statusCode: 400, data })

/** `#RRGGBB` or `#RRGGBBAA` to the ARGB number of the protobuf */
const toArgb = (color: unknown, opaque: boolean) => {
	const hex = typeof color === 'string' ? /^#([\da-f]{6})([\da-f]{2})?$/i.exec(color) : null
	if (!hex) {
		throw invalidTheme('Chat theme colors must look like #RRGGBB or #RRGGBBAA')
	}

	return parseInt((opaque ? 'ff' : (hex[2] ?? 'ff')) + hex[1], 16)
}

const toHex = (argb: number) => {
	const hex = (argb >>> 0).toString(16).padStart(8, '0')
	const alpha = hex.slice(0, 2)
	return `#${hex.slice(2)}${alpha === 'ff' ? '' : alpha}`
}

const toPair = (color: string | ChatThemeColorPair): ChatThemeColorPair =>
	typeof color === 'object' && color ? { light: color.light, dark: color.dark } : { light: color, dark: color }

const checkDim = (dim: number | undefined) => {
	if (dim === undefined) {
		return {}
	}

	if (typeof dim !== 'number' || !(dim >= 0 && dim <= 1)) {
		throw invalidTheme('The dim level of a chat theme must be between 0 and 1')
	}

	return { dimLevel: dim }
}

const checkDoodle = (doodle: unknown) => {
	if (doodle === undefined) {
		return {}
	}

	if (typeof doodle !== 'boolean') {
		throw invalidTheme('The doodle setting of a chat theme wallpaper must be a boolean')
	}

	return { isDoodleEnabled: doodle }
}

const checkId = (id: unknown) => {
	if (typeof id !== 'string' || !id) {
		throw invalidTheme('A stock or animated wallpaper needs an id')
	}

	return id
}

const uploadWallpaper = async (
	image: Extract<ChatThemeOptions['wallpaper'], { type: 'custom' }>['image'],
	givenOptions: MessageContentGenerationOptions
) => {
	const logger = safeUploadLoggerFrom(givenOptions)
	let options: MessageContentGenerationOptions
	try {
		options = {
			upload: givenOptions.upload,
			options: givenOptions.options,
			mediaUploadTimeoutMs: givenOptions.mediaUploadTimeoutMs,
			logger
		}
	} catch {
		throw new Boom('Invalid message options', { statusCode: 400 })
	}

	const { mediaKey, encFilePath, fileEncSha256, fileSha256 } = await encryptedStream(image, 'chat-wallpaper-image', {
		logger,
		opts: options.options
	})
	try {
		const upload = await options.upload(encFilePath, {
			fileEncSha256B64: fileEncSha256.toString('base64'),
			mediaType: 'chat-wallpaper-image',
			timeoutMs: options.mediaUploadTimeoutMs
		})
		// unlike other media, the message has no field for a URL
		let directPath: unknown
		try {
			directPath = upload?.directPath
		} catch {}

		if (!isUsableUploadDirectPath(directPath)) {
			throw new Boom('the wallpaper upload returned no directPath', { statusCode: 500 })
		}

		return { directPath, mediaKey, fileEncSha256, fileSha256 }
	} finally {
		await fs.unlink(encFilePath).catch(err => logger?.warn(uploadErrorLogFields(err), 'failed to remove tmp file'))
	}
}

const buildWallpaper = async (
	wallpaper: NonNullable<ChatThemeOptions['wallpaper']>,
	options: MessageContentGenerationOptions
): Promise<proto.Message.IChatThemeSetting> => {
	switch (wallpaper.type) {
		case 'default':
			return { defaultWallpaper: checkDoodle(wallpaper.doodle) }
		case 'solid': {
			const color = toPair(wallpaper.color)
			// phones only use a doodle color when both are there
			const doodle = wallpaper.doodleColor === undefined ? undefined : toPair(wallpaper.doodleColor)
			return {
				solidColor: {
					backgroundLightArgb: toArgb(color.light, true),
					backgroundDarkArgb: toArgb(color.dark, true),
					...checkDoodle(wallpaper.doodle),
					...(doodle
						? { doodleLightArgb: toArgb(doodle.light, false), doodleDarkArgb: toArgb(doodle.dark, false) }
						: {})
				}
			}
		}

		case 'stock':
			return { stockImage: { stockImageId: checkId(wallpaper.id), ...checkDim(wallpaper.dim) } }
		case 'animated':
			return { animatedWallpaper: { animatedWallpaperId: checkId(wallpaper.id), ...checkDim(wallpaper.dim) } }
		case 'custom': {
			// before the upload, so a wrong value does not cost one
			const dim = checkDim(wallpaper.dim)
			return { customImage: { ...(await uploadWallpaper(wallpaper.image, options)), ...dim } }
		}

		default:
			throw invalidTheme('Unknown chat theme wallpaper type')
	}
}

/**
 * Builds the message that sets or removes the theme everyone in a chat sees. The rules come from WhatsApp for
 * Android: WhatsApp Web can neither send nor show these.
 */
export const prepareChatThemeMessage = async (
	theme: ChatThemeOptions | false,
	options: MessageContentGenerationOptions
): Promise<proto.Message.IProtocolMessage> => {
	let jid: MessageContentGenerationOptions['jid']
	try {
		jid = options.jid
	} catch {
		throw new Boom('Invalid message options', { statusCode: 400 })
	}

	if (jid && !isThemeableChat(jid)) {
		throw invalidTheme('A chat theme can only be set in a group or a private chat')
	}

	const chatThemeSetting: proto.Message.IChatThemeSetting = { settingTimestampMs: Date.now() }
	if (theme === false) {
		chatThemeSetting.clearTheme = true
	} else {
		// the theme is read once into a snapshot, in a guard: a
		// throwing or mutating getter on the theme, its wallpaper or
		// a color pair must not escape raw, or validate one value
		// and send another
		let themeSnapshot: ChatThemeOptions
		try {
			if (typeof theme !== 'object' || !theme) {
				throw new Error('invalid')
			}

			const wallpaper = theme.wallpaper
			themeSnapshot = {
				colorScheme: theme.colorScheme,
				wallpaper: wallpaper
					? ({
							type: wallpaper.type,
							doodle: (wallpaper as { doodle?: boolean }).doodle,
							color: (wallpaper as { color?: string | ChatThemeColorPair }).color,
							doodleColor: (wallpaper as { doodleColor?: string | ChatThemeColorPair }).doodleColor,
							id: (wallpaper as { id?: string }).id,
							dim: (wallpaper as { dim?: number }).dim,
							image: (wallpaper as { image?: unknown }).image
						} as ChatThemeOptions['wallpaper'])
					: wallpaper
			}
			// color pairs are snapshotted too, so their getters run here
			const snapshotWallpaper = themeSnapshot.wallpaper as
				| { color?: string | ChatThemeColorPair; doodleColor?: string | ChatThemeColorPair }
				| undefined
			if (snapshotWallpaper?.color !== undefined) {
				snapshotWallpaper.color = toPair(snapshotWallpaper.color)
			}

			if (snapshotWallpaper?.doodleColor !== undefined) {
				snapshotWallpaper.doodleColor = toPair(snapshotWallpaper.doodleColor)
			}
		} catch {
			throw invalidTheme('Invalid chat theme')
		}

		if (themeSnapshot.colorScheme !== undefined && typeof themeSnapshot.colorScheme !== 'string') {
			throw invalidTheme('A chat theme colorScheme must be a string')
		}

		if (!themeSnapshot.colorScheme && !themeSnapshot.wallpaper) {
			throw invalidTheme('A chat theme needs a colorScheme or a wallpaper. Pass false to remove the theme')
		}

		if (themeSnapshot.colorScheme) {
			chatThemeSetting.colorSchemeId = themeSnapshot.colorScheme
		}

		if (themeSnapshot.wallpaper) {
			Object.assign(chatThemeSetting, await buildWallpaper(themeSnapshot.wallpaper, options))
			// an upload can take a while, and the newest theme wins
			chatThemeSetting.settingTimestampMs = Date.now()
		}
	}

	return { type: CHAT_THEME_SETTING, chatThemeSetting }
}

/** Android drops a theme in any other kind of chat */
const isThemeableChat = (jid: string) =>
	!isJidNewsletter(jid) &&
	!isJidStatusBroadcast(jid) &&
	(isJidGroup(jid) || isLidUser(jid) || isPnUser(jidNormalizedUser(jid)))

const readWallpaper = (setting: proto.Message.IChatThemeSetting): ChatTheme['wallpaper'] => {
	const { defaultWallpaper, solidColor, stockImage, customImage, animatedWallpaper } = setting
	const doodle = (enabled: boolean | null | undefined) => (typeof enabled === 'boolean' ? { doodle: enabled } : {})
	const dim = (level: number | null | undefined) =>
		typeof level === 'number' && !Number.isNaN(level) ? { dim: Math.min(1, Math.max(0, level)) } : {}

	if (defaultWallpaper) {
		return { type: 'default', ...doodle(defaultWallpaper.isDoodleEnabled) }
	}

	if (typeof solidColor?.backgroundLightArgb === 'number' && typeof solidColor.backgroundDarkArgb === 'number') {
		const { doodleLightArgb, doodleDarkArgb } = solidColor
		return {
			type: 'solid',
			// phones always draw the background opaque
			color: {
				light: toHex(solidColor.backgroundLightArgb | 0xff000000),
				dark: toHex(solidColor.backgroundDarkArgb | 0xff000000)
			},
			...doodle(solidColor.isDoodleEnabled),
			...(typeof doodleLightArgb === 'number' && typeof doodleDarkArgb === 'number'
				? { doodleColor: { light: toHex(doodleLightArgb), dark: toHex(doodleDarkArgb) } }
				: {})
		}
	}

	if (stockImage?.stockImageId) {
		return { type: 'stock', id: stockImage.stockImageId, ...dim(stockImage.dimLevel) }
	}

	if (animatedWallpaper?.animatedWallpaperId) {
		return { type: 'animated', id: animatedWallpaper.animatedWallpaperId, ...dim(animatedWallpaper.dimLevel) }
	}

	if (customImage?.directPath && customImage.mediaKey?.length) {
		const { directPath, mediaKey, fileSha256 } = customImage
		return { type: 'custom', media: { directPath, mediaKey, fileSha256 }, ...dim(customImage.dimLevel) }
	}
}

/**
 * Reads the theme change in a message, with the checks Android makes before it applies one. Whether the author may
 * change the group's info is not checked, as that needs the group's metadata.
 *
 * @param message - the message
 * @param meId - your JID, the author of messages you sent
 * @returns the change, or `undefined` if the message has none that phones would apply
 */
export const getChatThemeChange = (
	{ key, message }: Pick<WAMessage, 'key' | 'message'>,
	meId?: string
): ChatThemeChange | undefined => {
	const protocolMsg = normalizeMessageContent(message)?.protocolMessage
	const setting = protocolMsg?.chatThemeSetting
	if (protocolMsg?.type !== CHAT_THEME_SETTING || !setting || !key.remoteJid || !isThemeableChat(key.remoteJid)) {
		return
	}

	const timestamp = toNumber(setting.settingTimestampMs)
	if (!timestamp || timestamp > Date.now() + MAX_FUTURE_MS) {
		return
	}

	let theme: ChatTheme | null = null
	if (!setting.clearTheme) {
		const wallpaper = readWallpaper(setting)
		if (!setting.colorSchemeId && !wallpaper) {
			return
		}

		theme = {
			...(setting.colorSchemeId ? { colorScheme: setting.colorSchemeId } : {}),
			...(wallpaper ? { wallpaper } : {})
		}
	}

	const author = key.participant || (key.fromMe ? meId : key.remoteJid)
	const authorAlt = key.participant ? key.participantAlt : key.fromMe ? undefined : key.remoteJidAlt
	return {
		id: jidNormalizedUser(key.remoteJid),
		theme,
		timestamp,
		...(author ? { author: jidNormalizedUser(author) } : {}),
		...(authorAlt ? { authorAlt: jidNormalizedUser(authorAlt) } : {})
	}
}
