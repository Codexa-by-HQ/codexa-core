import { hmacRaw } from '../../utils/hash.ts';

// Helpers
export async function readStream(
	stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> {
	const chunks: Uint8Array[] = [];
	const reader = stream.getReader();
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value) chunks.push(value);
	}
	const totalLength = chunks.reduce((s, c) => s + c.length, 0);
	const data = new Uint8Array(totalLength);
	let offset = 0;
	for (const chunk of chunks) {
		data.set(chunk, offset);
		offset += chunk.length;
	}
	return data;
}

export async function toBytes(
	file: Uint8Array | ReadableStream<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> {
	if (file instanceof Uint8Array) {
		return new Uint8Array(file) as Uint8Array<ArrayBuffer>;
	}
	return await readStream(file);
}

/**
 * A safe file extension (no dot) from a MIME type's subtype, without
 * parameters. Anything but a plain token (`/`, `..`, spaces) gives `'bin'`.
 *
 * @example
 * extensionFromContentType('text/plain; charset=utf-8') // 'plain'
 */
export function extensionFromContentType(contentType?: string): string {
	if (!contentType) return 'bin';
	const slash = contentType.indexOf('/');
	if (slash === -1) return 'bin';
	const subtype = contentType.slice(slash + 1).split(';')[0].trim();
	return /^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/.test(subtype) &&
			!subtype.includes('..')
		? subtype
		: 'bin';
}

// AWS Signature V4 helpers
const UNRESERVED_BYTES: ReadonlySet<number> = new Set(
	Array.from(
		'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~',
		(c) => c.charCodeAt(0),
	),
);
const SLASH_BYTE = 0x2f;
const utf8Encoder = new TextEncoder();

/**
 * Percent-encode a string for use in AWS canonical URIs and query strings.
 *
 * Encodes each UTF-8 byte as `%XX` (uppercase hex), except the RFC 3986
 * unreserved characters (`A-Z a-z 0-9 - _ . ~`). `'é'` becomes `'%C3%A9'`.
 * Forward slashes are only encoded when `encodeSlash` is `true` (the default),
 * which is correct for query-string values.  Pass `false` when encoding a URI
 * path so that path segments remain separated by literal `/`.
 *
 * @param str          The raw string to encode.
 * @param encodeSlash  Whether to encode `/` characters (default: `true`).
 */
export function awsUriEncode(str: string, encodeSlash = true): string {
	let out = '';
	for (const byte of utf8Encoder.encode(str)) {
		if (
			UNRESERVED_BYTES.has(byte) || (byte === SLASH_BYTE && !encodeSlash)
		) {
			out += String.fromCharCode(byte);
		} else {
			out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
		}
	}
	return out;
}

/**
 * Format a `Date` as `YYYYMMDDTHHmmssZ` - the ISO-8601 basic format
 * required in the `X-Amz-Date` header / query parameter.
 */
export function formatAmzDate(d: Date): string {
	return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
}

/**
 * Format a `Date` as `YYYYMMDD` - the date-only stamp used in the credential
 * scope and signing key derivation chain.
 */
export function formatDateStamp(d: Date): string {
	return d.toISOString().slice(0, 10).replace(/-/g, '');
}

/**
 * Derive the AWS Signature V4 signing key for a given date, region, and
 * service name.
 *
 * The derivation chain is:
 * ```
 * kDate    = HMAC-SHA256("AWS4" + secretKey,  dateStamp)
 * kRegion  = HMAC-SHA256(kDate,               region)
 * kService = HMAC-SHA256(kRegion,             service)
 * kSigning = HMAC-SHA256(kService,            "aws4_request")
 * ```
 *
 * `hmacRaw` from `hash.ts` is used at every step because the intermediate
 * values are raw bytes that feed directly into the next round - not hex
 * strings.
 *
 * @param secretKey  AWS secret access key (plain string).
 * @param dateStamp  Eight-digit date string (`YYYYMMDD`).
 * @param region     AWS region (e.g. `"us-east-1"`).
 * @param service    AWS service identifier (e.g. `"s3"`).
 * @returns          Raw signing key as a `Uint8Array`.
 */
export async function deriveSigningKey(
	secretKey: string,
	dateStamp: string,
	region: string,
	service: string,
): Promise<Uint8Array> {
	const kDate = await hmacRaw(`AWS4${secretKey}`, dateStamp);
	const kRegion = await hmacRaw(kDate, region);
	const kService = await hmacRaw(kRegion, service);
	return hmacRaw(kService, 'aws4_request');
}
