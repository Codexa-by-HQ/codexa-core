/**
 * @module Storage:Local
 *
 * Local filesystem storage provider for the Codexa unified storage layer.
 *
 * ## Overview
 * Writes files to a directory on the local filesystem.  This provider is
 * intended for **development and testing only** - it has no CDN, no
 * expiring URLs, and no cross-server file sharing.
 *
 * @example Configuration
 * ```ts
 * const storage = createStorageManager(buildStorageConfig({
 *   STORAGE_PROVIDER:  'local',
 *   LOCAL_STORAGE_DIR: './uploads',
 *   LOCAL_BASE_URL:    'http://localhost:3000/uploads',
 * }));
 * ```
 */

import * as path from '../../../providers/path.ts';
import { createLogger } from '../../../utils/logger.ts';
import { generateId } from '../../../utils/crypto.ts';
import type {
	SignedUploadOptions,
	SignedUploadResult,
	StorageConfig,
	StorageProvider,
	TransformationOptions,
	UploadOptions,
	UploadResult,
} from '../../../types/app.d.ts';
import { extensionFromContentType, toBytes } from '../helpers.ts';

const log = createLogger('Codexa:Storage:Local');

// Provider
/**
 * Local filesystem {@link StorageProvider}.
 *
 * Reads its configuration from `StorageConfig.local`.  Falls back to
 * `./uploads` and no base URL when nothing is set.
 *
 * **For development / testing only.**  Use Cloudinary, ImageKit, or S3 for
 * production workloads.
 */
export class LocalStorageProvider implements StorageProvider {
	private readonly dir: string;
	private readonly baseUrl: string;

	constructor(config: NonNullable<StorageConfig['local']>) {
		this.dir = config.dir ?? './uploads';
		this.baseUrl = config.baseUrl ?? '';
	}

	// Private helpers
	/**
	 * Recursively create all directories in `dirPath` if they do not exist.
	 * Swallows "already exists" errors silently.
	 */
	private async ensureDir(dirPath: string): Promise<void> {
		try {
			await Deno.mkdir(dirPath, { recursive: true });
		} catch {
			// Already exists - ignore
		}
	}

	/**
	 * Resolve the absolute filesystem path for a given storage key.
	 *
	 * Leading `/` and `\` are ignored, so `"//avatars/a.png"` lands in
	 * `dir/avatars`. Throws for `..` segments, drive letters, NUL bytes, empty
	 * keys, and anything else that resolves outside `dir`.
	 *
	 * @param key  Relative storage key (e.g. `"avatars/user_123.jpg"`).
	 * @throws {Error} When the key is not a safe relative path.
	 */
	private resolveFilePath(key: string): string {
		const refuse = (reason: string): never => {
			throw new Error(
				`LocalStorageProvider: invalid storage key ${
					JSON.stringify(key)
				} (${reason}).`,
			);
		};
		if (key.includes('\0')) refuse('contains a NUL byte');
		const relative = key.replace(/^[\\/]+/, '');
		if (/^[a-zA-Z]:/.test(relative) || path.isAbsolute(relative)) {
			refuse('absolute paths are not allowed');
		}
		if (relative.split(/[\\/]/).includes('..')) {
			refuse('".." segments are not allowed');
		}

		const root = path.resolve(this.dir);
		const fullPath = path.resolve(root, relative);
		const rel = path.relative(root, fullPath);
		if (
			rel === '' ||
			rel === '..' ||
			rel.startsWith(`..${path.SEPARATOR}`) ||
			path.isAbsolute(rel)
		) {
			refuse('resolves outside the storage directory');
		}
		return fullPath;
	}

	/**
	 * Build the public URL for a storage key.
	 *
	 * Returns `<baseUrl>/<key>` when `baseUrl` is configured, otherwise just
	 * the relative key - useful as a fallback for static file middleware.
	 */
	private resolveUrl(key: string): string {
		return this.baseUrl ? `${this.baseUrl}/${key}` : key;
	}

	// Single-file upload (internal)
	/**
	 * Write a single file to disk and return an {@link UploadResult}.
	 * Called internally by the public `upload()` method.
	 */
	private async uploadOne(
		file: Uint8Array | ReadableStream<Uint8Array>,
		options?: UploadOptions,
	): Promise<UploadResult> {
		const folder = options?.folder ?? '';
		const ext = `.${extensionFromContentType(options?.contentType)}`;
		const fileName = options?.fileName ?? `${generateId()}${ext}`;
		const key = folder ? `${folder}/${fileName}` : fileName;

		// Throws when folder / fileName would escape the storage directory
		const fullPath = this.resolveFilePath(key);
		await this.ensureDir(path.dirname(fullPath));

		const data = await toBytes(file);
		await Deno.writeFile(fullPath, data);

		log.info(`Uploaded: ${key} (${data.length} bytes)`);

		return {
			key,
			size: data.length,
			contentType: options?.contentType ?? 'application/octet-stream',
			url: this.resolveUrl(key),
			assetType: options?.assetType ?? 'raw',
		};
	}

	// StorageProvider interface
	/**
	 * Write one file **or** an array of files to the local filesystem.
	 *
	 * @example Single file
	 * ```ts
	 * const result = await provider.upload(bytes, {
	 *   folder: 'avatars', contentType: 'image/jpeg', assetType: 'image',
	 * });
	 * ```
	 *
	 * @example Multiple files
	 * ```ts
	 * const [img, doc] = await provider.upload([imgBytes, pdfBytes], [
	 *   { folder: 'images', contentType: 'image/png' },
	 *   { folder: 'docs',   contentType: 'application/pdf', assetType: 'document' },
	 * ]) as UploadResult[];
	 * ```
	 */
	async upload(
		file:
			| Uint8Array
			| ReadableStream<Uint8Array>
			| Array<Uint8Array | ReadableStream<Uint8Array>>,
		options?: UploadOptions | UploadOptions[],
	): Promise<UploadResult | UploadResult[]> {
		if (Array.isArray(file)) {
			const results = await Promise.all(
				file.map((f, i) => {
					const opt = Array.isArray(options)
						? (options[i] ?? options[options.length - 1])
						: options;
					return this.uploadOne(f, opt);
				}),
			);
			return results;
		}
		return this.uploadOne(
			file,
			Array.isArray(options) ? options[0] : options,
		);
	}

	/**
	 * Delete a file from the local filesystem by its storage key.
	 *
	 * `Deno.errors.NotFound` is handled gracefully - a warning is logged and the method resolves without throwing.  All other errors propagate.
	 *
	 * @throws {Error} When `key` is not a safe path inside the storage dir.
	 *
	 * @param key  Relative storage key returned from `upload()`.
	 */
	async delete(key: string): Promise<void> {
		const fullPath = this.resolveFilePath(key);
		try {
			await Deno.remove(fullPath);
			log.info(`Deleted: ${key}`);
		} catch (err) {
			if (!(err instanceof Deno.errors.NotFound)) throw err;
			log.warn(`Not found for deletion: ${key}`);
		}
	}

	/**
	 * Check whether a file exists on the local filesystem.
	 *
	 * Uses `Deno.stat` - returns `true` when the stat succeeds, `false` on any error (including `NotFound` and permission errors).
	 *
	 * @throws {Error} When `key` is not a safe path inside the storage dir.
	 *
	 * @param key  Relative storage key to check.
	 */
	async exists(key: string): Promise<boolean> {
		const fullPath = this.resolveFilePath(key);
		try {
			await Deno.stat(fullPath);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Return a plain URL for the file (no signing is applied).
	 *
	 * The local provider has no access-control layer, so "signed" URLs are
	 * identical to the regular `url` in {@link UploadResult}.  The `expiresIn`
	 * and `transformation` parameters are accepted for interface compatibility
	 * but ignored.
	 *
	 * @param key  Relative storage key.
	 */
	async getSignedUrl(
		key: string,
		_expiresIn?: number,
		_transformation?: TransformationOptions,
	): Promise<string> {
		this.resolveFilePath(key); // throws for an unsafe key
		return Promise.resolve(this.resolveUrl(key));
	}

	/**
	 * Return a plain URL for the file (no transformation is applied).
	 *
	 * The local filesystem provider cannot perform on-the-fly image
	 * transformations.  The `transformation` parameter is accepted for
	 * interface compatibility but ignored.
	 *
	 * @param key  Relative storage key.
	 */
	getTransformedUrl(
		key: string,
		_transformation: TransformationOptions,
	): string {
		this.resolveFilePath(key); // throws for an unsafe key
		return this.resolveUrl(key);
	}

	/**
	 * **Not supported by the local provider.**
	 *
	 * The local filesystem has no publicly accessible upload endpoint, so
	 * client-side direct upload is not possible.  The returned promise always
	 * rejects.
	 *
	 * To use client-side direct upload switch to `cloudinary`, `imagekit`, or
	 * `s3` as your `STORAGE_PROVIDER`.
	 *
	 * @throws {Error} Always (as a rejected promise) - local provider does not
	 *                 support signed upload tokens.
	 */
	getSignedUploadUrl(
		_options: SignedUploadOptions,
	): Promise<SignedUploadResult> {
		return Promise.reject(
			new Error(
				'LocalStorageProvider does not support client-side direct upload. ' +
					'Switch STORAGE_PROVIDER to "cloudinary", "imagekit", or "s3" to use getSignedUploadUrl().',
			),
		);
	}
}
