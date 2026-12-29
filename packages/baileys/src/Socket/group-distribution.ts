import { sha256 } from '../Utils/crypto'
import { isHostedLidUser, isHostedPnUser, jidDecode } from '../WABinary'

// WAWebPhashUtils.phashV2 uses Wid.toString({legacy:true, formatFull:true}),
// including the zero agent and device, then encodes six bytes of the digest. Hosted devices get no group key and are left
// out (WAWebApiParticipantStore.getGroupSenderKeyList).
export function groupDistributionHash(devices: { jid: string }[], meLid: string) {
	const full = (jid: string) => {
		const { user, device = 0, server } = jidDecode(jid)!
		return `${user}.0:${device}@${server === 'c.us' ? 's.whatsapp.net' : server}`
	}

	const addresses = devices
		.filter(({ jid }) => !isHostedPnUser(jid) && !isHostedLidUser(jid) && jidDecode(jid)?.device !== 99)
		.map(({ jid }) => full(jid))
	addresses.push(full(meLid))
	return (
		'2:' +
		sha256(Buffer.from(addresses.sort().join('')))
			.subarray(0, 6)
			.toString('base64')
	)
}
