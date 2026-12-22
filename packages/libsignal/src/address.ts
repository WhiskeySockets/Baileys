import { SignalError } from './errors.js'

/** A peer device: the user part and the device number. */
export type SignalAddress = {
	readonly name: string
	readonly deviceId: number
}

export const createAddress = (name: string, deviceId: number): SignalAddress => {
	if (!name || name.includes('.')) {
		throw new SignalError('PROTOCOL_ERROR', `invalid address name: ${JSON.stringify(name)}`)
	}

	if (!Number.isInteger(deviceId) || deviceId < 0 || deviceId > 0xffff_ffff) {
		throw new SignalError('PROTOCOL_ERROR', `invalid device id: ${deviceId}`)
	}

	return { name, deviceId }
}

/** `name.deviceId`, the id stores key session and identity rows by. */
export const addressToString = ({ name, deviceId }: SignalAddress): string => `${name}.${deviceId}`

/** The inverse of {@link addressToString}. */
export const parseAddress = (encoded: string): SignalAddress => {
	const dot = encoded.lastIndexOf('.')
	const device = encoded.slice(dot + 1)
	if (dot <= 0 || !/^\d+$/.test(device)) {
		throw new SignalError('PROTOCOL_ERROR', `invalid address: ${JSON.stringify(encoded)}`)
	}

	return createAddress(encoded.slice(0, dot), Number(device))
}
