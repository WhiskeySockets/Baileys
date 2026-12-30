/** Media encryption constants from WhatsApp Web (WAMediaHkdfInfo). */

/** Media type -> HKDF info string used to expand a media key, such as `image` -> `WhatsApp Image Keys`. */
export declare const hkdfInfo: Readonly<Record<string, string>>

declare const data: { hkdfInfo: typeof hkdfInfo }
export default data
