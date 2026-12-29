import type { DownloadableMessage, WAMediaUpload } from './Message'

type ChatThemeColorName =
	| 'Royal-Blue'
	| 'Pearl-Indigo'
	| 'Dark-Cerulean'
	| 'Tyrian-Purple'
	| 'Dune-Mono'
	| 'Sunset-Orange'
	| 'Charcoal-Green'
	| 'Merino-Teal'
	| 'Persian-Plum'
	| 'Brown'
	| 'Cream'
	| 'Emerald'
	| 'Lemon'
	| 'Lime'
	| 'Pink'
	| 'Red'
	| 'Sunrise-Orange'
	| 'Warm-Yellow'

type ChatThemeMinimalName = 'Default-Blue' | 'Sky-Blue' | 'Default-Mono'

/**
 * The colors of a chat theme, such as `'Royal-Blue'`. `@Tonal` and `@Minimal` pick a variant of the same color.
 * WhatsApp can add more, so any string is allowed. Phones show the default colors for a name they don't know.
 */
export type ChatThemeColorScheme =
	| 'Default'
	| 'Default@Minimal'
	| 'WhatsApp-Green'
	| 'WhatsApp-Green@Minimal'
	| `${ChatThemeMinimalName}${'@Minimal' | '@Tonal@Minimal'}`
	| `${ChatThemeColorName}${'' | '@Minimal' | '@Tonal' | '@Tonal@Minimal'}`
	| (string & {})

/** One color for the light theme of the app and one for its dark theme, as `'#RRGGBB'` or `'#RRGGBBAA'`. */
export type ChatThemeColorPair = {
	/** The color when the app uses its light theme. */
	light: string
	/** The color when the app uses its dark theme. */
	dark: string
}

/** The standard wallpaper. */
export type ChatThemeDefaultWallpaper = {
	/** The standard wallpaper. */
	type: 'default'
	/** Whether to draw the small WhatsApp pictures on it. Phones draw them if you leave this out. */
	doodle?: boolean
}

/** A wallpaper in one color. */
export type ChatThemeSolidWallpaper = {
	/** A wallpaper in one color. */
	type: 'solid'
	/** The background, always opaque. Give one color for both, or one for the light and one for the dark theme. */
	color: string | ChatThemeColorPair
	/** Whether to draw the small WhatsApp pictures on it. Phones draw them if you leave this out. */
	doodle?: boolean
	/** The color of the small pictures. Phones pick one that fits the background if you leave this out. */
	doodleColor?: string | ChatThemeColorPair
}

/** One of the pictures that come with WhatsApp. */
export type ChatThemeStockWallpaper = {
	/** One of the pictures that come with WhatsApp. */
	type: 'stock'
	/** The name of the picture without its file extension, such as `'wallpaper_sunset_001'`. */
	id: string
	/** How much to darken the picture, from 0 to 1. */
	dim?: number
}

/** One of the moving wallpapers that come with WhatsApp. */
export type ChatThemeAnimatedWallpaper = {
	/** One of the moving wallpapers that come with WhatsApp. */
	type: 'animated'
	/** Which one. Older phones don't show it. */
	id: 'gradient' | 'iridescent' | 'aurora' | 'lavaLamp' | (string & {})
	/** How much to darken the wallpaper, from 0 to 1. */
	dim?: number
}

/** Your own picture as the wallpaper. Baileys uploads it. */
export type ChatThemeCustomWallpaperUpload = {
	/** Your own picture. */
	type: 'custom'
	/** The picture, as a JPEG. */
	image: WAMediaUpload
	/** How much to darken the picture, from 0 to 1. */
	dim?: number
}

/** A picture someone uploaded as the wallpaper. */
export type ChatThemeCustomWallpaper = {
	/** A picture someone uploaded. */
	type: 'custom'
	/** Pass this to `downloadContentFromMessage(media, 'chat-wallpaper-image')` to download the picture. */
	media: DownloadableMessage
	/** How much the picture is darkened, from 0 to 1. */
	dim?: number
}

/**
 * The theme to set with `sendMessage(jid, { chatTheme })`. Give at least one of the two. The one you leave out stays
 * as it is in the chat.
 *
 * @see https://baileys.wiki/messaging/chat-themes
 */
export type ChatThemeOptions = {
	/** The colors of the message bubbles and buttons. */
	colorScheme?: ChatThemeColorScheme
	/** What to show behind the messages. */
	wallpaper?:
		| ChatThemeDefaultWallpaper
		| ChatThemeSolidWallpaper
		| ChatThemeStockWallpaper
		| ChatThemeAnimatedWallpaper
		| ChatThemeCustomWallpaperUpload
}

/** A theme someone set in a chat. Whichever of the two is missing was not changed. */
export type ChatTheme = {
	/** The colors of the message bubbles and buttons. */
	colorScheme?: ChatThemeColorScheme
	/** What to show behind the messages. */
	wallpaper?:
		| ChatThemeDefaultWallpaper
		| (Omit<ChatThemeSolidWallpaper, 'color' | 'doodleColor'> & {
				/** The background. */
				color: ChatThemeColorPair
				/** The color of the small pictures, if one was chosen. */
				doodleColor?: ChatThemeColorPair
		  })
		| ChatThemeStockWallpaper
		| ChatThemeAnimatedWallpaper
		| ChatThemeCustomWallpaper
}

/**
 * A change of the theme everyone in a chat sees. The `chat-theme.update` event carries it.
 *
 * @see https://baileys.wiki/messaging/chat-themes
 */
export type ChatThemeChange = {
	/** The chat. */
	id: string
	/** The new theme, or `null` if it was removed. */
	theme: ChatTheme | null
	/** When it was changed, in Unix milliseconds. Phones ignore a change older than the last one they applied. */
	timestamp: number
	/** Who changed it. */
	author?: string
	/** The other JID of the author: the phone number for a LID, or the LID for a phone number. */
	authorAlt?: string
}
