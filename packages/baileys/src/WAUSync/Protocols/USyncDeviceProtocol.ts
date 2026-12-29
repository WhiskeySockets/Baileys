import type { USyncQueryProtocol } from '../../Types/USync'
import { assertNodeErrorFree, type BinaryNode, getBinaryNodeChild } from '../../WABinary'
//import { USyncUser } from '../USyncUser'

/** The signed list of a user's devices. */
export type KeyIndexData = {
	/** When it was made, in Unix seconds. */
	timestamp: number
	/** The list, signed by their phone. */
	signedKeyIndex?: Uint8Array
	/** When a newer list is expected, in Unix seconds. */
	expectedTimestamp?: number
}

/** One device. */
export type DeviceListData = {
	/** Its number. The phone is `0`. */
	id: number
	/** The number of its key in the signed list. */
	keyIndex?: number
	/** Whether it runs on Meta's servers. */
	isHosted?: boolean
}

/** A user's devices. */
export type ParsedDeviceInfo = {
	/** The devices. */
	deviceList?: DeviceListData[]
	/** The signed list. */
	keyIndex?: KeyIndexData
}

/** Asks WhatsApp for users' devices. Add it with `withDeviceProtocol()`. */
export class USyncDeviceProtocol implements USyncQueryProtocol {
	name = 'devices'

	getQueryElement(): BinaryNode {
		return {
			tag: 'devices',
			attrs: {
				version: '2'
			}
		}
	}

	getUserElement(/* user: USyncUser */): BinaryNode | null {
		//TODO: Implement device phashing, ts and expectedTs
		//TODO: if all are not present, return null <- current behavior
		//TODO: otherwise return a node w tag 'devices' w those as attrs
		return null
	}

	parser(node: BinaryNode): ParsedDeviceInfo {
		const deviceList: DeviceListData[] = []
		let keyIndex: KeyIndexData | undefined = undefined

		if (node.tag === 'devices') {
			assertNodeErrorFree(node)
			const deviceListNode = getBinaryNodeChild(node, 'device-list')
			const keyIndexNode = getBinaryNodeChild(node, 'key-index-list')

			if (Array.isArray(deviceListNode?.content)) {
				for (const { tag, attrs } of deviceListNode.content) {
					const id = +attrs.id!
					const keyIndex = +attrs['key-index']!
					if (tag === 'device') {
						deviceList.push({
							id,
							keyIndex,
							isHosted: !!(attrs['is_hosted'] && attrs['is_hosted'] === 'true')
						})
					}
				}
			}

			if (keyIndexNode?.tag === 'key-index-list') {
				keyIndex = {
					timestamp: +keyIndexNode.attrs['ts']!,
					signedKeyIndex: keyIndexNode?.content as Uint8Array,
					expectedTimestamp: keyIndexNode.attrs['expected_ts'] ? +keyIndexNode.attrs['expected_ts'] : undefined
				}
			}
		}

		return {
			deviceList,
			keyIndex
		}
	}
}
