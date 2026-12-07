import init, { initSync, type VoipCall as WasmCall, VoipEngine } from '../pkg/baileys_voip.js'

export type { WasmCall }
export { VoipEngine }

let ready: Promise<void> | undefined

/** Loads the calling engine once. Node reads the file; browsers and bundlers fetch it. */
export function loadEngine(): Promise<void> {
	ready ??= (async () => {
		const url = new URL('../pkg/baileys_voip_bg.wasm', import.meta.url)
		if (url.protocol === 'file:') {
			const { readFile } = await import('node:fs/promises')
			initSync({ module: await readFile(url) })
		} else {
			await init({ module_or_path: url })
		}
	})()
	return ready
}
