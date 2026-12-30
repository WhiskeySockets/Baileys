import type { USyncQueryProtocol } from '../../Types/USync'
import { assertNodeErrorFree, type BinaryNode } from '../../WABinary'
import { USyncUser } from '../USyncUser'

/** Asks WhatsApp for users' usernames. Add it with `withUsernameProtocol()`. */
export class USyncUsernameProtocol implements USyncQueryProtocol {
	name = 'username'

	getQueryElement(): BinaryNode {
		return {
			tag: 'username',
			attrs: {}
		}
	}

	getUserElement(user: USyncUser): BinaryNode | null {
		void user
		return null
	}

	parser(node: BinaryNode): string | null {
		if (node.tag === 'username') {
			assertNodeErrorFree(node)
			// the decoder returns raw text as a Buffer
			if (node.content instanceof Uint8Array) {
				return Buffer.from(node.content).toString('utf-8') || null
			}

			return typeof node.content === 'string' ? node.content || null : null
		}

		return null
	}
}
