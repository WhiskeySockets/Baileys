/**
 * What is logged of an error that can come from a save of keys. A store can add the command that failed to its error, with
 * all that it was told to save, so no other field is logged.
 */
export const describeError = (error: unknown) => {
	const { name, message = String(error), code, stack } = Object(error) as Partial<Error> & { code?: unknown }
	return { name, message, code, stack }
}
