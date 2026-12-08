import init, { initSync, setVoipLogger, type VoipCall as WasmCall, VoipEngine } from '../pkg/baileys_voip.js'

export type { WasmCall }
export { VoipEngine }

type EngineLogger = {
	level?: string
	child?: (bindings: Record<string, unknown>) => EngineLogger
} & Partial<Record<'trace' | 'debug' | 'info' | 'warn' | 'error', (obj: unknown, msg?: string) => void>>

/** Sends the engine's Rust log records to `logger` at its level, tagged `module: baileys-voip`. */
export function forwardEngineLogs(logger: EngineLogger | undefined): void {
	if (!logger) return setVoipLogger(undefined, 'silent')
	const target = logger.child?.({ module: 'baileys-voip' }) ?? logger
	setVoipLogger((level: string, origin: string, message: string) => {
		target[level as 'warn']?.({ target: origin }, message)
	}, logger.level ?? 'info')
}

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
