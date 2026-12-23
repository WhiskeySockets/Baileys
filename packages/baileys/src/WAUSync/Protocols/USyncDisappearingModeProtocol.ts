import type { USyncQueryProtocol } from '../../Types/USync'
import { assertNodeErrorFree, type BinaryNode } from '../../WABinary'

/** A user's default timer for new chats. */
export type DisappearingModeData = {
	/** How long messages last, in seconds. `0` means forever. */
	duration: number
	/** When they set it. */
	setAt?: Date
}

/** Asks WhatsApp for users' default timer for new chats. Add it with `withDisappearingModeProtocol()`. */
export class USyncDisappearingModeProtocol implements USyncQueryProtocol {
	name = 'disappearing_mode'

	getQueryElement(): BinaryNode {
		return {
			tag: 'disappearing_mode',
			attrs: {}
		}
	}

	getUserElement(): null {
		return null
	}

	parser(node: BinaryNode): DisappearingModeData | undefined {
		if (node.tag === 'disappearing_mode') {
			assertNodeErrorFree(node)
			const duration: number = +node?.attrs.duration!
			const setAt = new Date(+(node?.attrs.t || 0) * 1000)

			return {
				duration,
				setAt
			}
		}
	}
}
