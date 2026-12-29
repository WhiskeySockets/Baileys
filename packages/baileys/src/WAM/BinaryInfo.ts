import type { EventInputType } from './constants'

/** Usage statistics to send to WhatsApp, as WhatsApp Web does. Encode them with {@link encodeWAM}. */
export class BinaryInfo {
	/** The version of the format. */
	protocolVersion = 5
	/** The number of this batch. Count up by one each time. At most 65535. */
	sequence = 0
	/** What happened. */
	events = [] as EventInputType[]
	/** Used while encoding. */
	buffer: Buffer[] = []

	constructor(options: Partial<BinaryInfo> = {}) {
		Object.assign(this, options)
	}
}
