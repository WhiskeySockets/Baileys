import { proto } from 'protococktail'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import { initAuthCreds } from '../../Utils/auth-utils'
import { Browsers } from '../../Utils/browser-utils'
import { generateRegistrationNode } from '../../Utils/validate-connection'

describe('generateRegistrationNode', () => {
	it('advertises group history support in the companion history sync config, as WA Web does', () => {
		const payload = generateRegistrationNode(initAuthCreds(), DEFAULT_CONNECTION_CONFIG)
		const props = proto.DeviceProps.decode(payload.devicePairingData!.deviceProps!)
		expect(props.historySyncConfig?.supportGroupHistory).toBe(true)
		expect(props.historySyncConfig?.supportMessageAssociation).toBe(true)
	})

	it.each([
		['macOS', Browsers.macOS('Desktop'), proto.ClientPayload.WebInfo.WebSubPlatform.WEB_BROWSER],
		['Windows', Browsers.windows('Desktop'), proto.ClientPayload.WebInfo.WebSubPlatform.WIN_HYBRID]
	])('asks for full history as %s Desktop with a sub-platform WhatsApp accepts', (_, browser, webSubPlatform) => {
		const payload = generateRegistrationNode(initAuthCreds(), {
			...DEFAULT_CONNECTION_CONFIG,
			browser,
			syncFullHistory: true
		})
		expect(payload.webInfo?.webSubPlatform).toBe(webSubPlatform)

		const props = proto.DeviceProps.decode(payload.devicePairingData!.deviceProps!)
		expect(props.platformType).toBe(proto.DeviceProps.PlatformType.DESKTOP)
		expect(props.requireFullSync).toBe(true)
	})
})
