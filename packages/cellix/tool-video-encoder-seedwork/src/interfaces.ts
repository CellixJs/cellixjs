import type { BlobAddress } from '@cellix/service-blob-storage';

/**
 * Supplies the input and takes the output of one encoding job.
 *
 * Encoding itself only reads a file and writes a directory. Where the
 * original comes from and where the output goes are the caller's concern,
 * so a job can read a local file and keep the output on disk, or download
 * from and upload to blob storage with {@link blobEncodeJob}.
 *
 * @example
 * ```ts
 * // Encode a local file into ./out, with no storage involved.
 * await encoder.encode({
 *   getSourceFile: async () => '/videos/raw.mov',
 *   onEncoded: (outputDir) => cp(outputDir, './out', { recursive: true }),
 * });
 * ```
 */
export interface EncodeVideoJob {
	/**
	 * Makes the original video available on disk and returns its path.
	 *
	 * @param context.workDir - Directory private to this job, removed when the
	 * job finishes. Write a downloaded original here.
	 * @param context.signal - Aborted when the job is aborted.
	 */
	getSourceFile(context: { workDir: string; signal: AbortSignal }): Promise<string>;
	/**
	 * Receives the encoded output: `manifest.mpd`, `master.m3u8`, and the
	 * segments they reference by relative path. The directory is removed once
	 * this resolves, so copy or upload what you need to keep.
	 *
	 * @param context.signal - Aborted when the job is aborted.
	 * @param context.onPercent - Reports progress of the `uploading` stage.
	 */
	onEncoded(outputDir: string, context: { signal: AbortSignal; onPercent: (percent: number) => void }): Promise<void>;
}

/**
 * Describes one blob-to-blob encoding job, for {@link blobEncodeJob}.
 *
 * The request is plain, JSON-serializable data so that it can be stored as-is
 * in a queue message and turned into a job by a worker.
 *
 * @example
 * ```ts
 * const request: EncodeVideoRequest = {
 *   source: { containerName: 'uploads', blobName: 'raw/abc123.mov' },
 *   destination: { containerName: 'videos', prefix: 'abc123/' },
 * };
 * ```
 *
 * @property source - Blob containing the original video file. Any container
 * format and codec that ffmpeg can decode is accepted.
 * @property destination - Container and blob-name prefix that receives the
 * manifests and segments. A trailing `/` is added to a non-empty prefix when
 * missing. Existing blobs with the same names are overwritten.
 */
export interface EncodeVideoRequest {
	source: BlobAddress;
	destination: {
		containerName: string;
		prefix: string;
	};
}

/**
 * Stage of an encoding job, reported through {@link VideoEncodingProgress}.
 *
 * Stages always run in this order: `downloading` (the job's
 * `getSourceFile`), `probing`, `encoding`, `packaging`, `uploading` (the
 * job's `onEncoded`).
 */
export type VideoEncodingStage = 'downloading' | 'probing' | 'encoding' | 'packaging' | 'uploading';

/**
 * Progress update emitted while an encoding job runs.
 *
 * Every stage reports `percent: 0` when it starts and `percent: 100` when it
 * finishes. The `encoding` stage additionally reports intermediate values based
 * on how much of the source ffmpeg has processed, and `uploading` reports
 * whatever the job's `onEncoded` passes to `onPercent`.
 *
 * @property stage - The stage currently running.
 * @property percent - Whole-number completion of the current stage, from 0 to 100.
 */
export interface VideoEncodingProgress {
	stage: VideoEncodingStage;
	percent: number;
}

/**
 * Runtime options for a single `encode()` call.
 *
 * These are kept separate from {@link EncodeVideoRequest} because they cannot
 * belong to one call rather than to the job.
 *
 * @property signal - Aborts the job. Running ffmpeg or packager processes are
 * killed and the promise rejects with a `VideoEncodingError` whose code is
 * `aborted`.
 * @property onProgress - Called synchronously with stage and percent updates.
 * Exceptions thrown by the callback are ignored.
 */
export interface EncodeVideoOptions {
	signal?: AbortSignal;
	onProgress?: (progress: VideoEncodingProgress) => void;
}

/**
 * One video quality level ("rung") produced by an encoding job.
 *
 * @property width - Output width in pixels.
 * @property height - Output height in pixels.
 * @property videoBitrateKbps - Target average H.264 video bitrate in kilobits per second.
 */
export interface EncodedRendition {
	width: number;
	height: number;
	videoBitrateKbps: number;
}

/**
 * A text track extracted from the source's embedded subtitles.
 *
 * @property language - Language tag reported by the source file, such as
 * `eng` or `en`, or `und` when the source does not declare one.
 */
export interface EncodedTextTrack {
	language: string;
}

/**
 * Outcome of a successful encoding job.
 *
 * Both manifests reference their segments with relative URLs, so the whole
 * output can be served from wherever `onEncoded` put the output directory,
 * for example a blob prefix with a single prefix-scoped read SAS.
 *
 * @example
 * ```ts
 * const result = await encoder.encode(job);
 * result.manifests.dash; // 'manifest.mpd'
 * result.manifests.hls;  // 'master.m3u8'
 * ```
 *
 * @property manifests - Paths of the DASH and HLS manifests, relative to the
 * output directory handed to `onEncoded`.
 * @property durationSeconds - Duration of the source video in seconds.
 * @property renditions - Video quality levels produced, from highest to lowest.
 * @property hasAudio - Whether an AAC audio track was produced. It is `false`
 * when the source has no audio stream.
 * @property textTracks - WebVTT text tracks produced from embedded text
 * subtitles, in source order. Image-based subtitles are skipped.
 */
export interface EncodeVideoResult {
	manifests: {
		dash: string;
		hls: string;
	};
	durationSeconds: number;
	renditions: EncodedRendition[];
	hasAudio: boolean;
	textTracks: EncodedTextTrack[];
}

/**
 * Framework-level contract for encoding a video into adaptive-bitrate output.
 *
 * Consumers depend on this interface and obtain an implementation by starting
 * a `ServiceVideoEncoding`.
 */
export interface VideoEncoding {
	/**
	 * Encodes the job's source file into H.264/AAC fMP4 segments with DASH and
	 * HLS manifests, and hands the output directory to the job's `onEncoded`.
	 *
	 * The job works in a private temporary directory, which is removed when
	 * the job finishes, whether it succeeds or fails.
	 *
	 * @param job - Where the source comes from and where the output goes.
	 * @param options - Optional abort signal and progress callback.
	 * @returns The manifest addresses and a summary of what was produced.
	 * @throws {VideoEncodingError} For every expected failure, with a `code`
	 * describing the cause.
	 */
	encode(job: EncodeVideoJob, options?: EncodeVideoOptions): Promise<EncodeVideoResult>;
}

/**
 * Options for constructing a `ServiceVideoEncoding`.
 *
 * The path options accept `undefined` so values can be passed straight from
 * environment variables; `undefined` selects the default.
 *
 * @property ffmpegPath - ffmpeg executable. Defaults to `ffmpeg` on `PATH`.
 * The build must include the `libx264` and `aac` encoders.
 * @property ffprobePath - ffprobe executable. Defaults to `ffprobe` on `PATH`.
 * @property packagerPath - shaka-packager executable. Defaults to `packager`
 * on `PATH`.
 * @property workingDirectory - Directory under which per-job temporary
 * directories are created. Defaults to the operating system temp directory.
 * It needs free space for the source plus roughly twice its encoded size.
 */
export interface ServiceVideoEncodingOptions {
	ffmpegPath?: string | undefined;
	ffprobePath?: string | undefined;
	packagerPath?: string | undefined;
	workingDirectory?: string | undefined;
}
