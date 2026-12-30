import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { PassThrough, Readable } from 'node:stream'
import { FRAME_MS, FrameSplitter, SAMPLE_RATE } from './audio.js'

export enum StreamType {
	/** s16le, mono, 16 kHz. */
	Raw = 'raw',
	/** Anything FFmpeg can read (files, URLs, other rates and channel counts). */
	Arbitrary = 'arbitrary'
}

export interface CreateAudioResourceOptions<T> {
	/** Defaults to `Arbitrary`, which needs FFmpeg on PATH or at `FFMPEG_PATH`. */
	inputType?: StreamType
	/** Allows `resource.volume.setVolume()`. */
	inlineVolume?: boolean
	metadata?: T
}

/** Audio that an AudioPlayer can play: 60 ms PCM frames pulled on demand. */
export class AudioResource<T = unknown> {
	readonly metadata: T
	/** Milliseconds played so far. */
	playbackDuration = 0
	readonly volume?: { volume: number; setVolume(volume: number): void }
	private frames: (Int16Array | undefined)[] = []
	private head = 0
	private readonly splitter = new FrameSplitter()
	private sourceEnded = false
	/** Why the input stopped early, when it did (for example FFmpeg missing or a bad file). */
	error: Error | undefined
	private readonly stream: Readable

	constructor(stream: Readable, options: { inlineVolume?: boolean; metadata: T }) {
		this.metadata = options.metadata
		this.stream = stream
		if (options.inlineVolume) {
			this.volume = {
				volume: 1,
				setVolume(volume: number) {
					this.volume = Math.max(0, volume)
				}
			}
		}

		stream.on('data', (chunk: Buffer) => {
			// One large chunk can hold more frames than a spread call takes arguments.
			for (const frame of this.splitter.push(chunk)) this.frames.push(frame)
			if (this.frames.length - this.head > 32) stream.pause()
		})
		stream.once('end', () => {
			const last = this.splitter.flush()
			if (last) this.frames.push(last)
			this.sourceEnded = true
		})
		stream.once('error', error => {
			this.sourceEnded = true
			this.error = error
		})
		// A stream destroyed without an error closes without `end`; what is queued still plays.
		stream.once('close', () => {
			this.sourceEnded = true
		})
	}

	/** True once every frame was read. */
	get ended(): boolean {
		return this.sourceEnded && this.head >= this.frames.length
	}

	/** True when at least one frame is ready. */
	get readable(): boolean {
		return this.head < this.frames.length
	}

	/** @internal The next frame, or undefined when none is buffered yet. */
	read(): Int16Array | undefined {
		const frame = this.frames[this.head]
		if (frame) this.frames[this.head++] = undefined
		if (this.head >= this.frames.length) {
			this.frames.length = 0
			this.head = 0
		} else if (this.head >= 32 && this.head * 2 >= this.frames.length) {
			this.frames = this.frames.slice(this.head)
			this.head = 0
		}
		if (this.frames.length - this.head < 8 && this.stream.isPaused()) this.stream.resume()
		if (!frame) return undefined
		this.playbackDuration += FRAME_MS
		const gain = this.volume?.volume ?? 1
		if (gain !== 1) {
			for (let i = 0; i < frame.length; i++) frame[i] = Math.max(-32768, Math.min(32767, Math.round(frame[i]! * gain)))
		}
		return frame
	}

	/** @internal */
	destroy(): void {
		this.stream.destroy()
	}
}

function ffmpegPath(): string {
	return process.env.FFMPEG_PATH ?? 'ffmpeg'
}

/** Decodes any input FFmpeg understands to the call's PCM format. */
function transcode(input: string | Readable): Readable {
	const ffmpeg = spawn(
		ffmpegPath(),
		[
			'-hide_banner',
			'-loglevel',
			'error',
			'-i',
			typeof input === 'string' ? input : 'pipe:0',
			'-f',
			's16le',
			'-ar',
			String(SAMPLE_RATE),
			'-ac',
			'1',
			'pipe:1'
		],
		{ stdio: ['pipe', 'pipe', 'inherit'] }
	)
	// FFmpeg closes stdout normally even when it failed to decode, so the output only ends once its
	// exit code says it succeeded.
	const output = new PassThrough()
	ffmpeg.stdout.pipe(output, { end: false })
	ffmpeg.once('close', (code, signal) => {
		if (code === 0) output.end()
		else output.destroy(new Error(`FFmpeg exited with ${code ?? signal}`))
	})
	// FFmpeg missing, a bad input or an early stop must end the resource, never crash the process.
	ffmpeg.once('error', error => output.destroy(error))
	ffmpeg.stdin.on('error', () => {})
	if (typeof input !== 'string') {
		input.on('error', error => output.destroy(error))
		input.pipe(ffmpeg.stdin)
	} else {
		ffmpeg.stdin.end()
	}

	output.once('close', () => {
		if (typeof input !== 'string') {
			input.unpipe(ffmpeg.stdin)
			input.destroy()
		}

		if (ffmpeg.exitCode === null) ffmpeg.kill('SIGKILL')
	})
	return output
}

/**
 * Creates something an AudioPlayer can play.
 *
 * `input` is a file path, a URL or a readable stream. Raw input must already be s16le, mono,
 * 16 kHz; anything else is decoded with FFmpeg.
 */
export function createAudioResource<T = undefined>(
	input: string | Readable,
	options: CreateAudioResourceOptions<T> = {}
): AudioResource<T> {
	const type = options.inputType ?? StreamType.Arbitrary
	let stream: Readable
	if (type === StreamType.Raw) {
		stream = typeof input === 'string' ? createReadStream(input) : input
	} else {
		stream = transcode(input)
	}

	return new AudioResource(stream, { inlineVolume: options.inlineVolume, metadata: options.metadata as T })
}
