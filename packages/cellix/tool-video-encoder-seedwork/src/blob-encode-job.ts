import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { BlobStorage } from '@cellix/service-blob-storage';
import { DASH_MANIFEST, HLS_MANIFEST } from './encoding-plan.ts';
import type { EncodeVideoJob, EncodeVideoRequest } from './interfaces.ts';
import { VideoEncodingError } from './video-encoding-error.ts';

const UPLOAD_CONCURRENCY = 8;

/**
 * Builds a job that downloads the source blob and uploads the output under
 * the destination prefix. Manifests are uploaded after every segment, so a
 * manifest never references missing files: a failed or aborted job may leave
 * segments, but no manifests, under the prefix.
 *
 * @param blobStorage - A started `ServiceBlobStorage` or
 * `ServiceClientBlobStorage` from `@cellix/service-blob-storage`, or anything
 * with the same `downloadToFile` and `uploadFile`.
 */
export function blobEncodeJob(blobStorage: Pick<BlobStorage, 'downloadToFile' | 'uploadFile'>, request: EncodeVideoRequest): EncodeVideoJob {
	const { containerName } = request.destination;
	const prefix = normalizePrefix(request.destination.prefix);
	return {
		async getSourceFile({ workDir, signal }) {
			const { containerName: sourceContainer, blobName } = request.source;
			const filePath = join(workDir, 'source');
			try {
				await blobStorage.downloadToFile({ containerName: sourceContainer, blobName, filePath, abortSignal: signal });
			} catch (error) {
				const notFound = (error as { statusCode?: unknown } | null)?.statusCode === 404;
				throw new VideoEncodingError(notFound ? 'source-not-found' : 'storage-failed', `Could not download source ${sourceContainer}/${blobName}`, { cause: error });
			}
			return filePath;
		},

		async onEncoded(outputDir, { signal, onPercent }) {
			const files = (await listFiles(outputDir)).map((path) => relative(outputDir, path).split(sep).join('/'));
			const manifests = [DASH_MANIFEST, HLS_MANIFEST].filter((name) => files.includes(name));
			const media = files.filter((name) => !manifests.includes(name));
			let uploaded = 0;

			const uploadOne = async (name: string) => {
				try {
					await blobStorage.uploadFile({
						containerName,
						blobName: `${prefix}${name}`,
						filePath: join(outputDir, name),
						httpHeaders: { blobContentType: contentTypeOf(name) },
						abortSignal: signal,
					});
				} catch (error) {
					throw new VideoEncodingError('storage-failed', `Could not upload ${containerName}/${prefix}${name}`, { cause: error });
				}
				uploaded += 1;
				onPercent(Math.floor((uploaded / files.length) * 100));
			};

			await runWithConcurrency(media, UPLOAD_CONCURRENCY, uploadOne);
			for (const name of manifests) {
				await uploadOne(name);
			}
		},
	};
}

function normalizePrefix(prefix: string): string {
	return prefix === '' || prefix.endsWith('/') ? prefix : `${prefix}/`;
}

function contentTypeOf(name: string): string {
	if (name.endsWith('.mpd')) {
		return 'application/dash+xml';
	}
	if (name.endsWith('.m3u8')) {
		return 'application/vnd.apple.mpegurl';
	}
	if (name.endsWith('.vtt')) {
		return 'text/vtt';
	}
	return name.startsWith('audio/') ? 'audio/mp4' : 'video/mp4';
}

async function listFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true, recursive: true });
	return entries
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.sort();
}

/** Runs `task` over `items` with bounded concurrency, stopping new work after the first failure. */
async function runWithConcurrency<T>(items: T[], concurrency: number, task: (item: T) => Promise<void>): Promise<void> {
	const queue = [...items];
	let failure: { error: unknown } | undefined;

	const worker = async () => {
		while (!failure && queue.length > 0) {
			const item = queue.shift() as T;
			try {
				await task(item);
			} catch (error) {
				failure ??= { error };
			}
		}
	};

	await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
	if (failure) {
		throw failure.error;
	}
}
