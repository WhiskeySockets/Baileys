import { strictEqual } from 'assert'
import { type ChildProcess, spawn, spawnSync } from 'child_process'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { createInterface } from 'readline'
import { fileURLToPath } from 'url'
import { jidDecode } from '../../WABinary'
import type { TestDatabase } from '../TestUtils/auth-database'
import { base64, type Bundle, bytes, type GroupMessage, type Message, type Side } from '../TestUtils/signal-side'
import type { Handoff } from './handoff'

/** An answer of the Go program. Bytes are base64. */
type Answer = {
	id: number
	error?: string
	/** The rest depends on what was asked. */
	data: string
	name: string
	type: Message['type']
	distribution: string
	version: number
	hash: string
	number: number
	sender: number
	ids: number[]
	jids: string[]
	bundle: Bundle
} & Device

/** The columns of a device. */
type Device = Record<
	| 'noise'
	| 'identity'
	| 'identityPublic'
	| 'signedPreKey'
	| 'signature'
	| 'advSecret'
	| 'details'
	| 'accountSig'
	| 'accountSigKey'
	| 'deviceSig'
	| 'lid'
	| 'platform'
	| 'pushName',
	string
> & { registrationId: number; signedPreKeyId: number }

/** The Go program next to this file, which runs whatsmeow's own store and encryption. */
export type Whatsmeow = {
	call(op: string, args?: Record<string, unknown>): Promise<Answer>
	kill(): Promise<void>
}

const buildDir = mkdtempSync(join(tmpdir(), 'whatsmeow-interop-'))
let binary: string | undefined

/** Builds the program, unless `INTEROP_WHATSMEOW` names one, for example of a fork or of another version. */
export const buildWhatsmeow = () => {
	if (binary) return binary
	if (process.env.INTEROP_WHATSMEOW) return (binary = process.env.INTEROP_WHATSMEOW)
	const output = join(buildDir, 'whatsmeow')
	const cwd = join(dirname(fileURLToPath(import.meta.url)), 'whatsmeow')
	const { status, stderr, error } = spawnSync('go', ['build', '-o', output, '.'], { cwd, encoding: 'utf8' })
	if (status !== 0) throw new Error(`could not build the Go program: ${error?.message ?? stderr}`)
	return (binary = output)
}

const running = new Set<ChildProcess>()

export const startWhatsmeow = (program = buildWhatsmeow()): Whatsmeow => {
	const child = spawn(program, [], { stdio: ['pipe', 'pipe', 'inherit'] })
	running.add(child)
	const waiting = new Map<number, { resolve(answer: Answer): void; reject(error: Error): void }>()
	const exited = new Promise<void>(resolve => {
		child.once('close', (code, signal) => {
			for (const { reject } of waiting.values()) reject(new Error(`whatsmeow stopped with ${signal ?? code}`))
			waiting.clear()
			running.delete(child)
			resolve()
		})
	})
	createInterface({ input: child.stdout }).on('line', line => {
		const answer = JSON.parse(line)
		const { resolve, reject } = waiting.get(answer.id)!
		waiting.delete(answer.id)
		if (answer.error) reject(new Error(answer.error))
		else resolve(answer)
	})
	let last = 0
	return {
		call: (op, args = {}) =>
			new Promise((resolve, reject) => {
				waiting.set(++last, { resolve, reject })
				child.stdin.write(`${JSON.stringify({ id: last, op, ...args })}\n`)
			}),
		kill: async () => {
			child.kill('SIGKILL')
			await exited
		}
	}
}

const startScript = (name: string, args: string[]) => {
	const script = join(dirname(fileURLToPath(import.meta.url)), name)
	const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], {
		stdio: ['ignore', 'pipe', 'inherit'],
		env: { ...process.env, NODE_OPTIONS: '' }
	})
	running.add(child)
	const output = createInterface({ input: child.stdout })
	const exited = new Promise<void>(resolve =>
		child.once('close', () => {
			running.delete(child)
			resolve()
		})
	)
	return { child, output, exited }
}

/**
 * Runs `receiver.ts`, which reads a message and dies after some statement.
 *
 * @returns the last statement, or undefined if it was done before
 */
export const runReceiver = async (
	{ dialect, address }: TestDatabase,
	id: string,
	contact: string,
	message: Message,
	statements: number
) => {
	const { output, exited } = startScript('receiver.ts', [
		dialect,
		address,
		id,
		contact,
		JSON.stringify(message),
		String(statements)
	])
	const lines: { statement?: string }[] = []
	output.on('line', line => lines.push(JSON.parse(line)))
	await exited
	strictEqual(lines.length, 1)
	return lines[0]!.statement
}

export const runHandoff = async ({ dialect, address }: TestDatabase, id: string, request: Handoff) => {
	const { child, output, exited } = startScript('handoff.ts', [dialect, address, id, JSON.stringify(request)])
	const replies: { direct: Message; group: GroupMessage }[] = []
	output.on('line', line => replies.push(JSON.parse(line)))
	await exited
	expect(child.signalCode).toBe('SIGKILL')
	expect(replies).toHaveLength('pn' in request ? 0 : 1)
	return replies[0]
}

/** Starts `sender.ts`. */
export const startSender = ({ dialect, address }: TestDatabase, id: string, contact: string) => {
	const { child, output, exited } = startScript('sender.ts', [dialect, address, id, contact])
	const lines: (Message & { isReplaced?: boolean })[] = []
	const waiting = new Set<() => void>()
	output.on('line', line => {
		lines.push(JSON.parse(line))
		for (const check of waiting) check()
	})
	return {
		lines,
		exited,
		/** Resolves once it has printed this many messages. */
		printed: (count: number) =>
			new Promise<void>((resolve, reject) => {
				const check = () => {
					if (lines.length < count) return
					waiting.delete(check)
					resolve()
				}

				waiting.add(check)
				check()
				void exited.then(() => reject(new Error('the sender has stopped')))
			}),
		kill: async () => {
			child.kill('SIGKILL')
			await exited
		}
	}
}

export const cleanUp = () => {
	for (const child of running) child.kill()
	running.clear()
	rmSync(buildDir, { recursive: true, force: true })
}

export const whatsmeowSide = ({ call }: Whatsmeow, device: string): Side => ({
	encrypt: async (to, text, bundle) => await call('encrypt', { device, to, data: base64(text), bundle }),
	decrypt: async (from, { type, data }) =>
		bytes((await call('decrypt', { device, to: from, type, data })).data).toString(),
	encryptGroup: async (chat, text) => await call('group-encrypt', { device, chat, data: base64(text) }),
	decryptGroup: async (chat, from, { distribution, data }) => {
		if (distribution) await call('group-process', { device, chat, to: from, data: distribution })
		return data ? bytes((await call('group-decrypt', { device, chat, to: from, data })).data).toString() : ''
	},
	bundle: async () => {
		const { ids } = await call('prekeys', { device, count: 1, uploaded: true })
		return (await call('bundle', { device, count: ids[0] })).bundle
	}
})

export const pairInWhatsmeow = ({ call }: Whatsmeow, device: string, lid: string) =>
	call('create', {
		device,
		lid,
		name: `Name of ${jidDecode(device)!.user}`,
		data: base64(randomBytes(20)),
		extra: base64(randomBytes(160))
	})
