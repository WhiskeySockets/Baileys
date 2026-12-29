import type { USyncQueryProtocol } from '../../Types/USync'
import { assertNodeErrorFree, type BinaryNode } from '../../WABinary'
import { USyncUser } from '../USyncUser'

/** Whether to get phone numbers or LIDs. */
export type USyncAddressingMode = 'pn' | 'lid'

/** Asks whether users are on WhatsApp. Add it with `withContactProtocol()`. */
export class USyncContactProtocol implements USyncQueryProtocol {
	name = 'contact'
	/** Whether to get phone numbers or LIDs. */
	addressingMode?: USyncAddressingMode

	constructor(addressingMode?: USyncAddressingMode) {
		this.addressingMode = addressingMode
	}

	getQueryElement(): BinaryNode {
		return {
			tag: 'contact',
			attrs: this.addressingMode === 'lid' ? { addressing_mode: 'lid' } : {}
		}
	}

	getUserElement(user: USyncUser): BinaryNode {
		if (user.phone) {
			return {
				tag: 'contact',
				attrs: {},
				content: user.phone
			}
		}

		if (user.username) {
			return {
				tag: 'contact',
				attrs: {
					username: user.username,
					...(user.usernameKey ? { pin: user.usernameKey } : {}),
					...(user.lid ? { lid: user.lid } : {})
				}
			}
		}

		if (user.type) {
			return {
				tag: 'contact',
				attrs: {
					type: user.type
				}
			}
		}

		return {
			tag: 'contact',
			attrs: {}
		}
	}

	parser(node: BinaryNode): boolean {
		if (node.tag === 'contact') {
			assertNodeErrorFree(node)
			return node?.attrs?.type === 'in'
		}

		return false
	}
}
