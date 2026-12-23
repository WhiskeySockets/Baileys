import type { USyncQueryProtocol } from '../../Types/USync'
import { assertNodeErrorFree, type BinaryNode } from '../../WABinary'

/** A user's About text. */
export type StatusData = {
	/** The text. `''` or `null` if there is none or they hide it from you. */
	status?: string | null
	/** When they set it. */
	setAt?: Date
	/** Only from `fetchStatus`, when the user picked one. */
	emoji?: string
	/** Seconds the About lasts after `setAt`, missing when it doesn't expire or WhatsApp didn't say. */
	duration?: number
}

/** Asks WhatsApp for users' About texts. Add it with `withStatusProtocol()`. */
export class USyncStatusProtocol implements USyncQueryProtocol {
	name = 'status'

	getQueryElement(): BinaryNode {
		return {
			tag: 'status',
			attrs: {}
		}
	}

	getUserElement(): null {
		return null
	}

	parser(node: BinaryNode): StatusData | undefined {
		if (node.tag === 'status') {
			assertNodeErrorFree(node)
			let status: string | null = node?.content?.toString() ?? null
			const setAt = new Date(+(node?.attrs.t || 0) * 1000)
			if (!status) {
				if (node.attrs?.code && +node.attrs.code === 401) {
					status = ''
				} else {
					status = null
				}
			} else if (typeof status === 'string' && status.length === 0) {
				status = null
			}

			return {
				status,
				setAt
			}
		}
	}
}
