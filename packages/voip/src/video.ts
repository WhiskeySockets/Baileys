import { type ChildProcessByStdio, spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import { type AccessUnit, AnnexBSplitter, joinNalUnits, NalUnitType, nalType } from './annexb.js'

/** RTP clock of video timestamps. */
export const VIDEO_CLOCK_RATE = 90_000
/** What the engine sends: H.264 Constrained Baseline, level 3.1. */
export const VIDEO_CODEC = 'avc1.42E01F'

const PROFILE_BASELINE = 66
const CONSTRAINT_SET2 = 0x20

/** An access unit ready for the engine. */
export interface VideoFrame {
	/** Annex-B access unit (4-byte start codes); an IDR carries its SPS and PPS. */
	data: Buffer
	keyframe: boolean
	/** 90 kHz timestamp. Resources count from 0; a VideoPlayer rewrites it onto its own clock. */
	timestamp: number
	/** Frame duration in 90 kHz ticks. */
	duration: number
}

export enum VideoStreamType {
	/** Anything FFmpeg can read; scaled, padded and re-timed to the resource's size and rate. */
	Arbitrary = 'arbitrary',
	/** Raw yuv420p frames of exactly `width` x `height`. Encoded with FFmpeg, nothing decoded. */
	Raw = 'raw',
	/**
	 * An H.264 Annex-B elementary stream that is already Constrained Baseline. Passed through as is,
	 * so `requestKeyframe()` cannot force an IDR.
	 */
	H264 = 'h264'
}

export interface CreateVideoResourceOptions<T> {
	width: number
	height: number
	/** Frames per second. Defaults to 15. */
	fps?: number
	/** Defaults to `Arbitrary`. */
	inputType?: VideoStreamType
	/** Target bitrate in bits per second. Defaults to 600 kbit/s. */
	bitrate?: number
	/** Frames between periodic IDRs. Defaults to 2 seconds' worth. */
	keyframeInterval?: number
	/**
	 * Extra FFmpeg arguments placed before `-i` for `Arbitrary` input, for example `['-f', 'lavfi']`
	 * for a filter source, `['-re']` to read a file in real time or `['-stream_loop', '-1']` to loop.
	 */
	inputArgs?: string[]
	metadata?: T
}

function ffmpegPath(): string {
	return process.env.FFMPEG_PATH ?? 'ffmpeg'
}

/** Marks a Baseline SPS as Constrained Baseline with constraint_set2 too, as `avc1.42E01F` says. */
function toCodecProfile(au: AccessUnit): AccessUnit {
	let changed = false
	const nals = au.nals.map(nal => {
		if (nalType(nal) !== NalUnitType.Sps || nal[1] !== PROFILE_BASELINE || nal[2]! & CONSTRAINT_SET2) return nal
		// A copy: the splitter shares a cached SPS between access units it already serialized.
		// Setting a bit in a non-zero byte cannot create a start code, so no emulation bytes change.
		const sps = Buffer.from(nal)
		sps[2] = sps[2]! | CONSTRAINT_SET2
		changed = true
		return sps
	})

	return changed ? { ...au, nals, data: joinNalUnits(nals) } : au
}

/**
 * FFmpeg's stdout, ending only when FFmpeg exits successfully. A failed decode closes stdout just
 * like a finished one, so its exit code turns that into an error instead.
 */
function ffmpegOutput(ffmpeg: Pipes): Readable {
	const output = new PassThrough()
	ffmpeg.stdout.pipe(output, { end: false })
	ffmpeg.once('close', (code, signal) => {
		if (code === 0) output.end()
		else output.destroy(new Error(`FFmpeg exited with ${code ?? signal}`))
	})
	return output
}

type Pipes = ChildProcessByStdio<Writable, Readable, null>

/** One FFmpeg process, or a passthrough stream, producing access units. */
class AccessUnitSource {
	readonly units: AccessUnit[] = []
	/** No more units will be added. */
	done = false
	/** Raw frames written to this encoder. */
	written = 0
	/** Access units it produced. */
	produced = 0
	private readonly splitter = new AnnexBSplitter()
	private killed = false

	constructor(
		readonly output: Readable,
		readonly process: Pipes | undefined,
		onUnit: () => void,
		onError: (error: Error) => void
	) {
		output.on('data', (chunk: Buffer) => {
			for (const unit of this.splitter.push(chunk)) this.add(unit)
			onUnit()
		})
		output.once('end', () => {
			for (const unit of this.splitter.flush()) this.add(unit)
			this.done = true
			onUnit()
		})
		output.once('error', error => {
			this.done = true
			onError(error)
		})
		output.once('close', () => {
			this.done = true
			onUnit()
		})
		if (process) {
			process.once('error', error => output.destroy(error))
			process.stdin.on('error', () => {})
			// An encoder that fails exits nonzero after closing its stdout like a finished one.
			process.once('close', (code, signal) => {
				if (code !== 0 && !this.killed) onError(new Error(`FFmpeg encoder exited with ${code ?? signal}`))
			})
		}
	}

	write(frame: Buffer): void {
		this.written++
		this.process!.stdin.write(frame)
	}

	private add(unit: AccessUnit): void {
		this.produced++
		this.units.push(toCodecProfile(unit))
	}

	end(): void {
		this.process?.stdin.end()
	}

	kill(): void {
		this.killed = true
		this.output.destroy()
		if (this.process && this.process.exitCode === null) this.process.kill('SIGKILL')
	}
}

/** Queued access units at which encoding pauses. Small, so a forced IDR goes out quickly. */
const MAX_QUEUED_UNITS = 4
/**
 * Raw frames written to an encoder and not yet out of it. x264 with `-tune zerolatency` has no
 * frame delay, so this only covers the pipe.
 */
const MAX_IN_FLIGHT = 2

/**
 * Video that a VideoPlayer can play: H.264 Constrained Baseline access units pulled one per frame.
 *
 * `Arbitrary` input is decoded by one FFmpeg process to raw frames of the resource's size and rate,
 * and those are encoded by a second FFmpeg (libx264). `requestKeyframe()` ends that encoder and
 * starts a fresh one at the next frame, whose first picture is an IDR with SPS and PPS. The old
 * encoder finishes the frames it holds (`-tune zerolatency`, at most 2 in flight), so no frame is
 * lost, and with at most 4 units queued the IDR is out within 6 frames of the request.
 */
export class VideoResource<T = unknown> {
	readonly metadata: T
	readonly width: number
	readonly height: number
	readonly fps: number
	/** Milliseconds played so far. */
	playbackDuration = 0
	/** Why the input stopped early, when it did (for example FFmpeg missing or a bad file). */
	error: Error | undefined
	/** Encoders in output order; the head is drained before moving on. */
	private readonly sources: AccessUnitSource[] = []
	private readonly input: Readable
	private readonly frameBytes: number
	private readonly encoderArgs: string[] | undefined
	private pendingRaw: Buffer = Buffer.alloc(0)
	private inputEnded = false
	private keyframeWanted = false
	private frames = 0
	private destroyed = false

	/** @internal Use `createVideoResource`. */
	constructor(
		input: Readable,
		options: { width: number; height: number; fps: number; metadata: T; encoderArgs?: string[] }
	) {
		this.metadata = options.metadata
		this.width = options.width
		this.height = options.height
		this.fps = options.fps
		this.frameBytes = (options.width * options.height * 3) / 2
		this.encoderArgs = options.encoderArgs
		this.input = input

		input.once('error', error => this.fail(error))
		if (!this.encoderArgs) {
			// Annex-B passthrough: the input is the only source.
			this.sources.push(new AccessUnitSource(input, undefined, this.flow, this.fail))
			return
		}

		input.on('data', (chunk: Buffer) => this.raw(chunk))
		input.once('end', () => {
			this.inputEnded = true
			this.flow()
		})
		// Destroyed without an error, the input closes without `end`: encode what arrived and finish.
		input.once('close', () => {
			if (this.inputEnded) return
			this.inputEnded = true
			this.flow()
		})
		this.spawnEncoder()
	}

	/** True once every frame was read. */
	get ended(): boolean {
		return this.destroyed || this.sources.every(source => source.done && !source.units.length)
	}

	/** True when at least one frame is ready. */
	get readable(): boolean {
		return this.sources.some(source => source.units.length > 0)
	}

	/**
	 * Asks for an IDR as soon as possible (the engine's `VideoKeyframeNeeded`). Returns false when
	 * the resource cannot produce one on demand (`H264` input) or has ended.
	 */
	requestKeyframe(): boolean {
		if (!this.encoderArgs || this.destroyed || this.inputEnded) return false
		// Nothing was read yet, and the first unit of an encoder is an IDR.
		if (this.frames === 0) return true
		this.keyframeWanted = true
		return true
	}

	/** @internal The next access unit, or undefined when none is buffered yet. */
	read(): VideoFrame | undefined {
		while (this.sources.length) {
			const head = this.sources[0]!
			const unit = head.units.shift()
			if (unit) {
				const duration = VIDEO_CLOCK_RATE / this.fps
				const frame: VideoFrame = {
					data: unit.data,
					keyframe: unit.keyframe,
					timestamp: Math.round(this.frames * duration),
					duration
				}
				this.frames++
				this.playbackDuration = (this.frames * 1000) / this.fps
				this.flow()
				return frame
			}

			if (!head.done || this.sources.length === 1) break
			this.sources.shift()
		}

		return undefined
	}

	/** @internal */
	destroy(): void {
		this.destroyed = true
		this.input.destroy()
		for (const source of this.sources) source.kill()
	}

	private readonly fail = (error: Error): void => {
		this.error ??= error
		this.destroy()
	}

	private spawnEncoder(): AccessUnitSource {
		const encoder = spawn(ffmpegPath(), this.encoderArgs!, { stdio: ['pipe', 'pipe', 'inherit'] })
		const source = new AccessUnitSource(encoder.stdout, encoder, this.flow, this.fail)
		this.sources.push(source)
		return source
	}

	private raw(chunk: Buffer): void {
		this.pendingRaw = this.pendingRaw.length ? Buffer.concat([this.pendingRaw, chunk]) : chunk
		this.flow()
	}

	/** Units queued for reading, across encoders. */
	private get queued(): number {
		return this.sources.reduce((sum, source) => sum + source.units.length, 0)
	}

	/**
	 * Feeds raw frames to the encoder while little is queued or in flight, and pauses the input
	 * otherwise. FFmpeg reads its input ahead, so frames are held back here rather than in the
	 * encoder: a frame still here can go to a fresh encoder when an IDR is wanted.
	 */
	private readonly flow = (): void => {
		if (this.destroyed) return
		if (!this.encoderArgs) {
			const source = this.sources[0]!
			if (source.units.length > MAX_QUEUED_UNITS) source.output.pause()
			else source.output.resume()
			return
		}

		while (this.pendingRaw.length >= this.frameBytes) {
			let encoder = this.sources.at(-1)!
			if (encoder.written - encoder.produced >= MAX_IN_FLIGHT || this.queued >= MAX_QUEUED_UNITS) break
			const frame = this.pendingRaw.subarray(0, this.frameBytes)
			this.pendingRaw = this.pendingRaw.subarray(this.frameBytes)
			if (this.keyframeWanted) {
				this.keyframeWanted = false
				// A fresh encoder's first frame is an IDR anyway.
				if (encoder.written) {
					encoder.end()
					encoder = this.spawnEncoder()
				}
			}

			encoder.write(frame)
		}

		if (this.pendingRaw.length >= this.frameBytes) this.input.pause()
		else if (this.inputEnded) this.sources.at(-1)!.end()
		else if (this.input.isPaused()) this.input.resume()
	}
}

function encoderArgs(width: number, height: number, fps: number, bitrate: number, gop: number): string[] {
	return [
		'-hide_banner',
		'-loglevel',
		'error',
		'-f',
		'rawvideo',
		'-pix_fmt',
		'yuv420p',
		'-s',
		`${width}x${height}`,
		'-r',
		String(fps),
		'-i',
		'pipe:0',
		'-an',
		'-c:v',
		'libx264',
		'-profile:v',
		'baseline',
		'-level:v',
		'3.1',
		'-preset',
		'veryfast',
		'-tune',
		'zerolatency',
		'-pix_fmt',
		'yuv420p',
		'-g',
		String(gop),
		'-keyint_min',
		String(gop),
		'-sc_threshold',
		'0',
		'-bf',
		'0',
		'-b:v',
		String(bitrate),
		'-maxrate',
		String(bitrate),
		'-bufsize',
		String(Math.round(bitrate / 2)),
		// SPS and PPS before every IDR, and an AUD in front of each picture.
		'-x264-params',
		'repeat-headers=1',
		'-bsf:v',
		'h264_metadata=aud=insert',
		'-fps_mode',
		'passthrough',
		'-f',
		'h264',
		'pipe:1'
	]
}

/** Decodes any input FFmpeg understands to raw yuv420p frames at the given size and rate. */
function decodeToRaw(
	input: string | Readable,
	width: number,
	height: number,
	fps: number,
	inputArgs: string[]
): Readable {
	const ffmpeg = spawn(
		ffmpegPath(),
		[
			'-hide_banner',
			'-loglevel',
			'error',
			...inputArgs,
			'-i',
			typeof input === 'string' ? input : 'pipe:0',
			'-an',
			'-vf',
			`scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${fps},format=yuv420p`,
			'-f',
			'rawvideo',
			'-pix_fmt',
			'yuv420p',
			'pipe:1'
		],
		{ stdio: ['pipe', 'pipe', 'inherit'] }
	)
	const output = ffmpegOutput(ffmpeg)
	ffmpeg.once('error', error => output.destroy(error))
	ffmpeg.stdin.on('error', () => {})
	if (typeof input === 'string') {
		ffmpeg.stdin.end()
	} else {
		input.on('error', error => output.destroy(error))
		input.pipe(ffmpeg.stdin)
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
 * Creates something a VideoPlayer can play.
 *
 * `input` is a file path, a URL or a readable stream. Everything except `H264` input is encoded to
 * H.264 Constrained Baseline (`avc1.42E01F`) Annex-B at `width` x `height` and `fps`, with an IDR
 * (SPS and PPS included) every `keyframeInterval` frames and on `requestKeyframe()`. Needs FFmpeg
 * with libx264 on PATH, or at `FFMPEG_PATH`.
 */
export function createVideoResource<T = undefined>(
	input: string | Readable,
	options: CreateVideoResourceOptions<T>
): VideoResource<T> {
	const { width, height } = options
	const fps = options.fps ?? 15
	if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width % 2 || height % 2) {
		throw new Error('Video width and height must be positive even integers')
	}

	if (!Number.isFinite(fps) || fps <= 0) throw new Error('Video fps must be a positive finite number')
	const type = options.inputType ?? VideoStreamType.Arbitrary
	const common = { width, height, fps, metadata: options.metadata as T }
	if (type === VideoStreamType.H264) {
		return new VideoResource(typeof input === 'string' ? createReadStream(input) : input, common)
	}

	const gop = options.keyframeInterval ?? Math.max(1, Math.round(fps * 2))
	const args = encoderArgs(width, height, fps, options.bitrate ?? 600_000, gop)
	const raw =
		type === VideoStreamType.Raw
			? typeof input === 'string'
				? createReadStream(input)
				: input
			: decodeToRaw(input, width, height, fps, options.inputArgs ?? [])
	return new VideoResource(raw, { ...common, encoderArgs: args })
}

export interface VideoFileWriterOptions {
	/** Rate FFmpeg assumes for the incoming Annex-B stream. Defaults to 15. */
	fps?: number
	/**
	 * Re-encode instead of copying the H.264 stream into the container. Needed for containers or
	 * codecs other than H.264 in MP4/MKV, or to apply `outputArgs` filters. Defaults to false.
	 */
	transcode?: boolean
	/** Extra FFmpeg output arguments, placed before the path. */
	outputArgs?: string[]
}

/** A writable for Annex-B video; `finished` settles once FFmpeg wrote the file. */
export type VideoFileWriter = Writable & { finished: Promise<void> }

/**
 * Writes an Annex-B H.264 stream (for example `receiver.subscribe(jid)` of a VideoReceiver) to a
 * file with FFmpeg. End the stream to finalise the file.
 */
export function createVideoFileWriter(path: string, options: VideoFileWriterOptions = {}): VideoFileWriter {
	const ffmpeg = spawn(
		ffmpegPath(),
		[
			'-hide_banner',
			'-loglevel',
			'error',
			'-f',
			'h264',
			'-framerate',
			String(options.fps ?? 15),
			'-i',
			'pipe:0',
			...(options.transcode ? [] : ['-c:v', 'copy']),
			...(options.outputArgs ?? []),
			'-y',
			path
		],
		{ stdio: ['pipe', 'ignore', 'pipe'] }
	)
	let stderr = ''
	ffmpeg.stderr.on('data', (chunk: Buffer) => {
		stderr = (stderr + chunk.toString()).slice(-4096)
	})
	// Writing after FFmpeg exited fails with EPIPE; `finished` reports the exit, so the write error
	// must not crash the process as an unhandled 'error' event.
	ffmpeg.stdin.on('error', () => {})
	const finished = new Promise<void>((resolve, reject) => {
		ffmpeg.once('error', reject)
		ffmpeg.once('close', code => {
			if (code === 0) resolve()
			else reject(new Error(`FFmpeg exited with ${code}: ${stderr.trim()}`))
		})
	})
	void finished.catch(() => {})
	return Object.assign(ffmpeg.stdin, { finished })
}
