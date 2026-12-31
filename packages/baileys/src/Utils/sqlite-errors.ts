/**
 * Whether SQLite gave one of these primary result codes, also as one of their extended codes such as
 * `SQLITE_BUSY_SNAPSHOT`. Only `node:sqlite` has the number, in `errcode`. The other drivers have the name in `code`.
 */
export const hasSqliteCode = (error: unknown, codes: Record<string, number>): boolean => {
	const { errcode, code } = (error ?? {}) as { errcode?: unknown; code?: unknown }
	return Object.entries(codes).some(([name, number]) =>
		typeof errcode === 'number' ? (errcode & 0xff) === number : String(code).startsWith(name)
	)
}
