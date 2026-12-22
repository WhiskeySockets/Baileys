import type { USyncQueryProtocol } from '../../Types/USync'
import { assertNodeErrorFree, type BinaryNode } from '../../WABinary'
import { USyncUser } from '../USyncUser'

export type USyncAddressingMode = 'pn' | 'lid'

export class USyncContactProtocol implements USyncQueryProtocol {
	name = 'contact'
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
