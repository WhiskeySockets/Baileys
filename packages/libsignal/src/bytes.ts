/** A plain Uint8Array over the same memory, so no Buffer leaks out of the API. */
export const view = (bytes: Uint8Array): Uint8Array =>
	bytes.constructor === Uint8Array ? bytes : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)

export const equalBytes = (a: Uint8Array | null | undefined, b: Uint8Array | null | undefined): boolean => {
	if (!a || !b || a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false
	}

	return true
}

export const isUint8Bytes = (value: unknown): value is Uint8Array =>
	value instanceof Uint8Array ||
	(ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]')
