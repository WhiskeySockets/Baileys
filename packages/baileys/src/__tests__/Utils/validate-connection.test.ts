import { proto } from 'protococktail'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import { initAuthCreds } from '../../Utils/auth-utils'
import { generateRegistrationNode } from '../../Utils/validate-connection'

describe('generateRegistrationNode', () => {
	it('advertises group history support in the companion history sync config, as WA Web does', () => {
		const payload = generateRegistrationNode(initAuthCreds(), DEFAULT_CONNECTION_CONFIG)
		const props = proto.DeviceProps.decode(payload.devicePairingData!.deviceProps!)
		expect(props.historySyncConfig?.supportGroupHistory).toBe(true)
		expect(props.historySyncConfig?.supportMessageAssociation).toBe(true)
	})
})
