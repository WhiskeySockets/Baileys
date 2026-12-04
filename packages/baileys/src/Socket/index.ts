import { DEFAULT_CONNECTION_CONFIG } from '../Defaults'
import type { SocketStatus, UserFacingSocketConfig } from '../Types'
import { makeCommunitiesSocket } from './communities'

// export the last socket layer
const makeWASocket = (config: UserFacingSocketConfig) => {
	const newConfig = {
		...DEFAULT_CONNECTION_CONFIG,
		...config
	}

	const sock = makeCommunitiesSocket(newConfig)
	// the socket layers copy each other with `...sock`, which would freeze a getter;
	// define it on the final object instead
	return Object.defineProperty(sock, 'status', {
		get: sock.getStatus,
		enumerable: true
	}) as typeof sock & {
		/** Where the socket is in its life: see `SocketStatus`. */
		readonly status: SocketStatus
	}
}

export default makeWASocket
