const NO_TEXT = 'an error without a text'
const text = (value: unknown) => (typeof value === 'string' ? value : undefined)

/**
 * What is logged of an error that can come from a save of keys. A store can add the command that failed to its error, with
 * all that it was told to save, so no other field is logged, and none that holds an object.
 */
export const describeError = (error: unknown) => {
	try {
		const { name, message, code, stack } = Object(error) as { [field: string]: unknown }
		return {
			name: text(name),
			message: text(message) ?? (Object(error) === error ? NO_TEXT : String(error)),
			code: typeof code === 'number' ? code : text(code),
			stack: text(stack)
		}
	} catch {
		// anything can be thrown, and this must not hide it with an error of its own
		return { message: NO_TEXT }
	}
}
