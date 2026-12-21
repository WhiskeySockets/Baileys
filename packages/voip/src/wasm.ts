import type * as Glue from '../pkg/baileys_voip.js'

export type WasmCall = Glue.VoipCall
export type VoipEngine = Glue.VoipEngine
/** The generated bindings, once `loadEngine()` initialised them. */
export type WasmModule = typeof Glue

type EngineLogger = {
	level?: string
	child?: (bindings: Record<string, unknown>) => EngineLogger
} & Partial<Record<'trace' | 'debug' | 'info' | 'warn' | 'error', (obj: unknown, msg?: string) => void>>

/** Sends the engine's Rust log records to `logger` at its level, tagged `module: baileys-voip`. */
export function forwardEngineLogs(wasm: WasmModule, logger: EngineLogger | undefined): void {
	if (!logger) return wasm.setVoipLogger(undefined, 'silent')
	const target = logger.child?.({ module: 'baileys-voip' }) ?? logger
	wasm.setVoipLogger((level: string, origin: string, message: string) => {
		target[level as 'warn']?.({ target: origin }, message)
	}, logger.level ?? 'info')
}

let ready: Promise<WasmModule> | undefined

/**
 * Loads the calling engine once. Node reads the file; browsers and bundlers fetch it. The glue is
 * imported here rather than at module load, so code that injects a fake engine (the tests) never
 * needs the generated `pkg/`. A failed load is forgotten, so the next call retries it.
 */
export function loadEngine(): Promise<WasmModule> {
	if (ready) return ready
	const loading = (async () => {
		const wasm = await import('../pkg/baileys_voip.js')
		const url = new URL('../pkg/baileys_voip_bg.wasm', import.meta.url)
		if (url.protocol === 'file:') {
			const { readFile } = await import('node:fs/promises')
			wasm.initSync({ module: await readFile(url) })
		} else {
			await wasm.default({ module_or_path: url })
		}

		return wasm
	})()
	ready = loading
	loading.catch(() => {
		if (ready === loading) ready = undefined
	})
	return loading
}
