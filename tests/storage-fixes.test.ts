/**
 * Regression tests for storage provider fixes (local path traversal, S3
 * SigV4 canonical paths, Cloudinary / ImageKit URL signing, delete / exists
 * semantics, and storage config validation).
 *
 * No network or real credentials are needed: `globalThis.fetch` is stubbed.
 * The Cloudinary and ImageKit fixtures were generated with the official
 * `cloudinary@2.11.0` and `imagekit@6.0.0` npm SDKs.
 */

import {
	assert,
	assertEquals,
	assertMatch,
	assertRejects,
	assertThrows,
} from 'jsr:@std/assert@^1.0.0';
import {
	awsUriEncode,
	extensionFromContentType,
} from '../src/lib/storage/helpers.ts';
import { LocalStorageProvider } from '../src/lib/storage/providers/local.ts';
import {
	presignRequest,
	S3StorageProvider,
	signHeaderRequest,
} from '../src/lib/storage/providers/s3.ts';
import { CloudinaryStorageProvider } from '../src/lib/storage/providers/cloudinary.ts';
import { ImageKitStorageProvider } from '../src/lib/storage/providers/imagekit.ts';
import {
	createStorageManager,
	resolveStorageAdapter,
} from '../src/lib/storage/mod.ts';
import { buildStorageConfig, type StorageEnv } from '../src/config/storage.ts';
import type { StorageConfig, UploadResult } from '../src/types/app.d.ts';

// Helpers

interface CapturedRequest {
	url: string;
	method: string;
	headers: Headers;
	body: BodyInit | null | undefined;
}

type Responder = (req: CapturedRequest) => Response | Promise<Response>;

/** Replace `globalThis.fetch` for the duration of `fn`. */
async function withFetch(
	responder: Responder,
	fn: (calls: CapturedRequest[]) => Promise<void>,
): Promise<void> {
	const original = globalThis.fetch;
	const calls: CapturedRequest[] = [];
	globalThis.fetch = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const req: CapturedRequest = {
			url: input instanceof Request ? input.url : String(input),
			method: init?.method ?? 'GET',
			headers: new Headers(init?.headers),
			body: init?.body,
		};
		calls.push(req);
		return await responder(req);
	}) as typeof fetch;
	try {
		await fn(calls);
	} finally {
		globalThis.fetch = original;
	}
}

/** Replace `Date.now` for the duration of `fn`. */
async function withNow<T>(ms: number, fn: () => Promise<T>): Promise<T> {
	const original = Date.now;
	Date.now = () => ms;
	try {
		return await fn();
	} finally {
		Date.now = original;
	}
}

/** Silence console output while still recording it. */
async function captureConsole(
	fn: () => Promise<void>,
): Promise<string[]> {
	const lines: string[] = [];
	const methods = ['debug', 'info', 'warn', 'error', 'log'] as const;
	const originals = methods.map((m) => console[m]);
	for (const m of methods) {
		console[m] = (...args: unknown[]) => {
			lines.push(args.map(String).join(' '));
		};
	}
	try {
		await fn();
	} finally {
		methods.forEach((m, i) => (console[m] = originals[i]));
	}
	return lines;
}

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'content-type': 'application/json' },
	});

function formOf(req: CapturedRequest): FormData {
	assert(req.body instanceof FormData, 'expected a FormData body');
	return req.body as FormData;
}

// Independent SigV4 implementation (for verification only)
const te = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) =>
	Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0'))
		.join('');
async function vSha256(s: string): Promise<string> {
	return hex(await crypto.subtle.digest('SHA-256', te.encode(s)));
}
async function vHmac(key: Uint8Array, s: string): Promise<Uint8Array> {
	const k = await crypto.subtle.importKey(
		'raw',
		key as BufferSource,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	return new Uint8Array(await crypto.subtle.sign('HMAC', k, te.encode(s)));
}
/** RFC 3986 strict encoding of UTF-8 bytes. */
function vEnc(s: string): string {
	return Array.from(te.encode(s), (b) => {
		const c = String.fromCharCode(b);
		return /[A-Za-z0-9\-_.~]/.test(c)
			? c
			: `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
	}).join('');
}
async function vSignature(
	secret: string,
	amzDate: string,
	region: string,
	canonicalRequest: string,
): Promise<string> {
	const date = amzDate.slice(0, 8);
	const scope = `${date}/${region}/s3/aws4_request`;
	const sts = [
		'AWS4-HMAC-SHA256',
		amzDate,
		scope,
		await vSha256(canonicalRequest),
	].join('\n');
	let k = await vHmac(te.encode(`AWS4${secret}`), date);
	k = await vHmac(k, region);
	k = await vHmac(k, 's3');
	k = await vHmac(k, 'aws4_request');
	return hex(await vHmac(k, sts));
}

/**
 * Recompute the signature of a presigned URL from the path it actually
 * requests, and check it matches `X-Amz-Signature`.
 */
async function assertPresignedPathSigned(
	rawUrl: string,
	method: string,
	secret: string,
	region: string,
): Promise<void> {
	const u = new URL(rawUrl);
	const params = [...u.searchParams.entries()].filter(([k]) =>
		k !== 'X-Amz-Signature'
	).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const query = params.map(([k, v]) => `${vEnc(k)}=${vEnc(v)}`).join('&');
	const canonical = [
		method,
		u.pathname,
		query,
		`host:${u.host}\n`,
		'host',
		'UNSIGNED-PAYLOAD',
	].join('\n');
	const expected = await vSignature(
		secret,
		u.searchParams.get('X-Amz-Date') ?? '',
		region,
		canonical,
	);
	assertEquals(u.searchParams.get('X-Amz-Signature'), expected);
}

// helpers.ts

Deno.test('storage/helpers: awsUriEncode encodes UTF-8 bytes', () => {
	assertEquals(awsUriEncode('é'), '%C3%A9');
	assertEquals(awsUriEncode('日本'), '%E6%97%A5%E6%9C%AC');
	assertEquals(awsUriEncode('😀'), '%F0%9F%98%80');
	assertEquals(awsUriEncode('a b+c'), 'a%20b%2Bc');
	assertEquals(awsUriEncode('A-Za_z0.9~'), 'A-Za_z0.9~');
	assertEquals(awsUriEncode('a/b'), 'a%2Fb');
	assertEquals(awsUriEncode('a/b', false), 'a/b');
	assertEquals(awsUriEncode("!*'()"), '%21%2A%27%28%29');
	assertEquals(awsUriEncode('\n'), '%0A');
});

Deno.test('storage/helpers: extensionFromContentType sanitizes', () => {
	// Well-formed types: identical to the previous `split('/')[1]` behavior
	for (
		const contentType of [
			'image/png',
			'IMAGE/JPEG',
			'image/svg+xml',
			'application/octet-stream',
			'image/x-icon',
			'application/vnd.ms-excel',
			'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
			'video/mp4',
			'application/abcdefghijk',
		]
	) {
		assertEquals(
			extensionFromContentType(contentType),
			contentType.split('/')[1],
			contentType,
		);
	}
	assertEquals(
		extensionFromContentType('text/plain; charset=utf-8'),
		'plain',
	);
	assertEquals(extensionFromContentType(' text/ html '), 'html');
	assertEquals(extensionFromContentType('image/../../etc'), 'bin');
	assertEquals(extensionFromContentType('image/a..b'), 'bin');
	assertEquals(extensionFromContentType('image/.hidden'), 'bin');
	assertEquals(extensionFromContentType('a/b/c'), 'bin');
	assertEquals(extensionFromContentType('image/x\\y'), 'bin');
	assertEquals(extensionFromContentType('image/a b'), 'bin');
	assertEquals(extensionFromContentType(`image/${'a'.repeat(65)}`), 'bin');
	assertEquals(extensionFromContentType('image'), 'bin');
	assertEquals(extensionFromContentType(''), 'bin');
	assertEquals(extensionFromContentType(undefined), 'bin');
});

// Local provider

Deno.test('storage/local: refuses keys outside the storage dir', async () => {
	const dir = await Deno.makeTempDir();
	const outside = await Deno.makeTempDir();
	try {
		const p = new LocalStorageProvider({ dir });
		const bad = [
			'../escape.txt',
			'a/../../escape.txt',
			'..',
			'/../escape.txt',
			'C:\\Windows\\win.ini',
			'C:relative.txt',
			'//../escape.txt',
			'\\\\..\\escape.txt',
			'..\\..\\escape.txt',
			'a\\..\\..\\escape.txt',
			'ok\0.txt',
			'',
			'.',
			'/',
			// Absolute paths on Windows start with a drive letter
			...(Deno.build.os === 'windows' ? [`${outside}/x.txt`] : []),
		];
		for (const key of bad) {
			assertThrows(() => p.getTransformedUrl(key, {}));

			// Async methods reject; they never throw synchronously
			const calls: Array<[string, () => Promise<unknown>]> = [
				['delete', () => p.delete(key)],
				['exists', () => p.exists(key)],
				['getSignedUrl', () => p.getSignedUrl(key)],
			];
			for (const [name, call] of calls) {
				const label = `${name}(${JSON.stringify(key)})`;
				let promise: Promise<unknown>;
				try {
					promise = call();
				} catch {
					throw new Error(`${label} threw synchronously`);
				}
				await assertRejects(() => promise, Error, undefined, label);
			}
		}
		await assertRejects(() =>
			p.upload(new Uint8Array([1]), { folder: '../..', fileName: 'x' })
		);
		await assertRejects(() =>
			p.upload(new Uint8Array([1]), { fileName: '../escape.txt' })
		);
		if (Deno.build.os === 'windows') {
			await assertRejects(() =>
				p.upload(new Uint8Array([1]), {
					folder: outside,
					fileName: 'x',
				})
			);
		}
		await assertRejects(() =>
			p.upload(new Uint8Array([1]), { fileName: 'a\0b' })
		);
		// Nothing was written outside the root
		const written = [...Deno.readDirSync(outside)];
		assertEquals(written.length, 0);
	} finally {
		await Deno.remove(dir, { recursive: true });
		await Deno.remove(outside, { recursive: true });
	}
});

Deno.test('storage/local: valid keys still work', async () => {
	const dir = await Deno.makeTempDir();
	try {
		const p = new LocalStorageProvider({ dir, baseUrl: '/u' });
		await captureConsole(async () => {
			const r = await p.upload(new Uint8Array([1, 2, 3]), {
				folder: 'avatars/2024',
				fileName: 'a..b.png',
			}) as UploadResult;
			assertEquals(r.key, 'avatars/2024/a..b.png');
			assertEquals(r.url, '/u/avatars/2024/a..b.png');
			assertEquals(await p.exists(r.key), true);
			assertEquals(await p.exists('avatars/./2024/a..b.png'), true);
			await p.delete(r.key);
			assertEquals(await p.exists(r.key), false);

			// A leading slash resolves under the storage dir (as before)
			const s = await p.upload(new Uint8Array([4]), {
				folder: '/avatars',
				fileName: 'b.png',
			}) as UploadResult;
			assertEquals(s.key, '/avatars/b.png');
			assertEquals(s.url, '/u//avatars/b.png');
			assertEquals(
				await Deno.readFile(`${dir}/avatars/b.png`),
				new Uint8Array([4]),
			);
			assertEquals(await p.exists('/avatars/b.png'), true);
			assertEquals(await p.exists('\\avatars\\b.png'), true);
			assertEquals(
				await p.getSignedUrl('/avatars/b.png'),
				'/u//avatars/b.png',
			);
			await p.delete('/avatars/b.png');
			assertEquals(await p.exists('avatars/b.png'), false);

			// Several leading separators (incl. UNC-like keys) also stay inside
			const d = await p.upload(new Uint8Array([5]), {
				folder: '//avatars',
				fileName: 'c.png',
			}) as UploadResult;
			assertEquals(d.key, '//avatars/c.png');
			assertEquals(d.url, '/u///avatars/c.png');
			assertEquals(
				await Deno.readFile(`${dir}/avatars/c.png`),
				new Uint8Array([5]),
			);
			assertEquals(await p.exists('\\\\avatars\\c.png'), true);
			assertEquals(
				await p.getSignedUrl('//avatars/c.png'),
				'/u///avatars/c.png',
			);
			const unc = await p.upload(new Uint8Array([6]), {
				fileName: '\\\\server\\share\\x.txt',
			}) as UploadResult;
			assertEquals(unc.key, '\\\\server\\share\\x.txt');
			assertEquals(await p.exists('server/share/x.txt'), true);
			await p.delete('//avatars/c.png');
			assertEquals(await p.exists('avatars/c.png'), false);
		});
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test('storage/local: generated extension is sanitized', async () => {
	const dir = await Deno.makeTempDir();
	try {
		const p = new LocalStorageProvider({ dir });
		await captureConsole(async () => {
			const cases: Array<[string, RegExp]> = [
				['image/svg+xml', /^[0-9a-f-]{36}\.svg\+xml$/],
				['application/octet-stream', /^[0-9a-f-]{36}\.octet-stream$/],
				['text/plain; charset=utf-8', /^[0-9a-f-]{36}\.plain$/],
				['image/../../../evil', /^[0-9a-f-]{36}\.bin$/],
				['image/x\\..\\..\\evil', /^[0-9a-f-]{36}\.bin$/],
				['weird', /^[0-9a-f-]{36}\.bin$/],
			];
			for (const [contentType, re] of cases) {
				const r = await p.upload(new Uint8Array([1]), {
					contentType,
				}) as UploadResult;
				assertMatch(r.key, re);
				assertEquals(await p.exists(r.key), true);
			}
		});
		// Every file landed directly in the root
		for (const entry of Deno.readDirSync(dir)) {
			assert(entry.isFile, `${entry.name} should be a file`);
		}
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

// S3

const AWS_ACCESS = 'AKIAIOSFODNN7EXAMPLE';
const AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const AWS_DATE = new Date('2013-05-24T00:00:00Z');

Deno.test('storage/s3: presign matches the AWS SigV4 query-string test vector', async () => {
	// https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
	const url = await presignRequest({
		accessKey: AWS_ACCESS,
		secretKey: AWS_SECRET,
		region: 'us-east-1',
		method: 'GET',
		origin: 'https://examplebucket.s3.amazonaws.com',
		host: 'examplebucket.s3.amazonaws.com',
		canonicalUri: '/test.txt',
		expiresIn: 86400,
		now: AWS_DATE,
	});
	assertEquals(
		url,
		'https://examplebucket.s3.amazonaws.com/test.txt' +
			'?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
			'&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request' +
			'&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host' +
			'&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
	);
});

Deno.test('storage/s3: header signing matches the AWS SigV4 GET Object test vector', async () => {
	// https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
	const signed = await signHeaderRequest({
		accessKey: AWS_ACCESS,
		secretKey: AWS_SECRET,
		region: 'us-east-1',
		method: 'GET',
		host: 'examplebucket.s3.amazonaws.com',
		canonicalUri: '/test.txt',
		headers: { range: 'bytes=0-9' },
		payloadHash:
			'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
		now: AWS_DATE,
	});
	assertEquals(
		signed.authorization,
		'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
			'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
			'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
	);
});

const s3Base = {
	bucket: 'my-bucket',
	region: 'auto',
	accessKey: 'AK',
	secretKey: 'SK',
};

Deno.test('storage/s3: without endpoint, virtual-hosted URLs are unchanged', async () => {
	const p = new S3StorageProvider({ ...s3Base, region: 'eu-west-1' });
	const url = await p.getSignedUrl('folder/ä b.txt', 60);
	const u = new URL(url);
	assertEquals(u.host, 'my-bucket.s3.eu-west-1.amazonaws.com');
	assertEquals(u.pathname, '/folder/%C3%A4%20b.txt');
	await assertPresignedPathSigned(url, 'GET', 'SK', 'eu-west-1');
});

for (
	const endpoint of [
		'https://acc.r2.cloudflarestorage.com',
		'http://localhost:9000/',
		'https://gateway.example.com/s3/prefix/',
	]
) {
	Deno.test(`storage/s3: endpoint ${endpoint} signs the requested path`, async () => {
		const p = new S3StorageProvider({ ...s3Base, endpoint });
		const prefix = new URL(endpoint).pathname.replace(/\/$/, '');
		const key = 'docs/report 2024 ü.pdf';
		const expectedPath =
			`${prefix}/my-bucket/docs/report%202024%20%C3%BC.pdf`;

		// getSignedUrl (GET)
		const getUrl = await p.getSignedUrl(key, 120);
		assertEquals(new URL(getUrl).pathname, expectedPath);
		await assertPresignedPathSigned(getUrl, 'GET', 'SK', 'auto');

		// getSignedUploadUrl (PUT)
		const token = await p.getSignedUploadUrl({
			customId: key,
			contentType: 'application/pdf',
		});
		assertEquals(new URL(token.uploadUrl).pathname, expectedPath);
		await assertPresignedPathSigned(token.uploadUrl, 'PUT', 'SK', 'auto');

		await captureConsole(() =>
			withFetch(
				(req) =>
					new Response(null, {
						status: req.method === 'DELETE' ? 204 : 200,
					}),
				async (calls) => {
					// upload (PUT)
					await p.upload(new Uint8Array([1]), { customId: key });
					// exists (HEAD)
					assertEquals(await p.exists(key), true);
					// delete (header-signed DELETE)
					await p.delete(key);

					assertEquals(calls.map((c) => c.method), [
						'PUT',
						'HEAD',
						'DELETE',
					]);
					for (const c of calls) {
						assertEquals(new URL(c.url).pathname, expectedPath);
					}
					await assertPresignedPathSigned(
						calls[0].url,
						'PUT',
						'SK',
						'auto',
					);
					// exists() must presign with HEAD, the method it sends
					await assertPresignedPathSigned(
						calls[1].url,
						'HEAD',
						'SK',
						'auto',
					);

					// DELETE: recompute the header signature from the fetched URL
					const del = calls[2];
					const u = new URL(del.url);
					const amzDate = del.headers.get('x-amz-date') ?? '';
					const payload = del.headers.get('x-amz-content-sha256') ??
						'';
					const canonical = [
						'DELETE',
						u.pathname,
						'',
						`host:${u.host}\nx-amz-content-sha256:${payload}\nx-amz-date:${amzDate}\n`,
						'host;x-amz-content-sha256;x-amz-date',
						payload,
					].join('\n');
					const sig = await vSignature(
						'SK',
						amzDate,
						'auto',
						canonical,
					);
					assertMatch(
						del.headers.get('authorization') ?? '',
						new RegExp(`Signature=${sig}$`),
					);
				},
			)
		);
	});
}

// Cloudinary

const CLD = {
	cloudName: 'demo',
	apiKey: '123456789012345',
	apiSecret: 'abcd1234secretXYZ',
};

// Generated with cloudinary@2.11.0:
// cloudinary.url(id, { sign_url: true, secure: true, type, resource_type,
//   version, transformation: [{ raw_transformation }], urlAnalytics: false })
const CLD_FIXTURES = {
	plain: 'https://res.cloudinary.com/demo/image/upload/s--T_fK2iT0--/sample',
	folder:
		'https://res.cloudinary.com/demo/image/upload/s--q3KK9qbF--/v1/avatars/user_123',
	transform:
		'https://res.cloudinary.com/demo/image/upload/s--eFEMxakO--/w_400,h_300,c_fill,f_webp/v1/avatars/user_123',
	chained:
		'https://res.cloudinary.com/demo/image/upload/s--byTibm_w--/w_400,h_300/e_grayscale/sample',
	authenticated:
		'https://res.cloudinary.com/demo/image/authenticated/s--tMwcF4st--/v1712345678/private/doc',
	authTransform:
		'https://res.cloudinary.com/demo/image/authenticated/s--fqYr7Reo--/w_200/v1712345678/private/doc',
	videoAuth:
		'https://res.cloudinary.com/demo/video/authenticated/s--nmWskO-a--/v1700000001/clips/intro',
	rawAuth:
		'https://res.cloudinary.com/demo/raw/authenticated/s--b0lx6yNU--/v1700000002/files/report.pdf',
	space:
		'https://res.cloudinary.com/demo/image/upload/s--7qEnySIT--/v1/my%20folder/hello%20world',
	unicode:
		'https://res.cloudinary.com/demo/image/upload/s--7qHG3jD6--/v1/folder/%C3%BCn%C3%AFcode',
};

Deno.test('storage/cloudinary: getSignedUrl matches the official SDK', async () => {
	const p = new CloudinaryStorageProvider(CLD);
	assertEquals(await p.getSignedUrl('sample'), CLD_FIXTURES.plain);
	assertEquals(
		await p.getSignedUrl('avatars/user_123', 600),
		CLD_FIXTURES.folder,
	);
	assertEquals(
		await p.getSignedUrl('avatars/user_123', 600, {
			width: 400,
			height: 300,
			crop: 'fill',
			format: 'webp',
		}),
		CLD_FIXTURES.transform,
	);
	assertEquals(
		await p.getSignedUrl('sample', 600, {
			cloudinaryOpts: [{ w: 400, h: 300 }, { e: 'grayscale' }],
		}),
		CLD_FIXTURES.chained,
	);
	assertEquals(
		await p.getSignedUrl('image/authenticated/v1712345678/private/doc'),
		CLD_FIXTURES.authenticated,
	);
	assertEquals(
		await p.getSignedUrl(
			'image/authenticated/v1712345678/private/doc',
			60,
			{ width: 200 },
		),
		CLD_FIXTURES.authTransform,
	);
	assertEquals(
		await p.getSignedUrl('video/authenticated/v1700000001/clips/intro'),
		CLD_FIXTURES.videoAuth,
	);
	assertEquals(
		await p.getSignedUrl('raw/authenticated/v1700000002/files/report.pdf'),
		CLD_FIXTURES.rawAuth,
	);
	assertEquals(
		await p.getSignedUrl('my folder/hello world'),
		CLD_FIXTURES.space,
	);
	assertEquals(await p.getSignedUrl('folder/ünïcode'), CLD_FIXTURES.unicode);
	// No bogus expiry transformation
	assert(!(await p.getSignedUrl('sample', 5)).includes('e_'));
});

async function cloudinarySignature(
	params: Record<string, string>,
): Promise<string> {
	const toSign = Object.keys(params).sort().map((k) => `${k}=${params[k]}`)
		.join('&');
	return hex(
		await crypto.subtle.digest(
			'SHA-1',
			te.encode(toSign + CLD.apiSecret),
		),
	);
}

Deno.test('storage/cloudinary: isPublic false uploads as authenticated', async () => {
	const p = new CloudinaryStorageProvider(CLD);
	await captureConsole(() =>
		withFetch((req) => {
			if (req.url.endsWith('/image/upload')) {
				return json({
					public_id: 'private/doc',
					version: 1712345678,
					type: 'authenticated',
					resource_type: 'image',
					secure_url:
						'https://res.cloudinary.com/demo/image/authenticated/s--x--/v1712345678/private/doc.png',
					bytes: 3,
					format: 'png',
				});
			}
			if (req.url.endsWith('/image/destroy')) {
				return json({ result: 'ok' });
			}
			return new Response('unexpected', { status: 500 });
		}, async (calls) => {
			const result = await p.upload(new Uint8Array([1, 2, 3]), {
				customId: 'doc',
				folder: 'private',
				assetType: 'image',
				isPublic: false,
			}) as UploadResult;

			const form = formOf(calls[0]);
			assertEquals(form.get('type'), 'authenticated');
			assertEquals(
				form.get('signature'),
				await cloudinarySignature({
					folder: 'private',
					public_id: 'doc',
					timestamp: String(form.get('timestamp')),
					type: 'authenticated',
				}),
			);

			assertEquals(
				result.key,
				'image/authenticated/v1712345678/private/doc',
			);
			assertEquals(result.publicId, 'private/doc');
			assertEquals(
				result.url,
				'https://res.cloudinary.com/demo/image/authenticated/s--x--/v1712345678/private/doc.png',
			);
			assertEquals(
				await p.getSignedUrl(result.key),
				CLD_FIXTURES.authenticated,
			);

			await p.delete(result.key);
			const del = calls[1];
			assertEquals(
				del.url,
				'https://api.cloudinary.com/v1_1/demo/image/destroy',
			);
			const delForm = formOf(del);
			assertEquals(delForm.get('public_id'), 'private/doc');
			assertEquals(delForm.get('type'), 'authenticated');
			assertEquals(
				delForm.get('signature'),
				await cloudinarySignature({
					public_id: 'private/doc',
					timestamp: String(delForm.get('timestamp')),
					type: 'authenticated',
				}),
			);
		})
	);
});

Deno.test('storage/cloudinary: public upload is unchanged', async () => {
	const p = new CloudinaryStorageProvider(CLD);
	for (const isPublic of [undefined, true]) {
		await captureConsole(() =>
			withFetch(
				() =>
					json({
						public_id: 'avatars/u1',
						version: 1,
						type: 'upload',
						resource_type: 'image',
						secure_url:
							'https://res.cloudinary.com/demo/image/upload/v1/avatars/u1.png',
						bytes: 3,
						format: 'png',
					}),
				async (calls) => {
					const r = await p.upload(new Uint8Array([1]), {
						customId: 'u1',
						folder: 'avatars',
						assetType: 'image',
						isPublic,
					}) as UploadResult;
					const form = formOf(calls[0]);
					assertEquals(form.get('type'), null);
					assertEquals(
						form.get('signature'),
						await cloudinarySignature({
							folder: 'avatars',
							public_id: 'u1',
							timestamp: String(form.get('timestamp')),
						}),
					);
					assertEquals(r.key, 'avatars/u1');
					assertEquals(
						r.url,
						'https://res.cloudinary.com/demo/image/upload/v1/avatars/u1.png',
					);
				},
			)
		);
	}
});

Deno.test('storage/cloudinary: delete falls back image -> video -> raw', async () => {
	const p = new CloudinaryStorageProvider(CLD);
	const lines = await captureConsole(() =>
		withFetch((req) => {
			if (req.url.endsWith('/video/destroy')) {
				return json({ result: 'ok' });
			}
			return json({ result: 'not found' });
		}, async (calls) => {
			await p.delete('clips/intro');
			assertEquals(calls.map((c) => new URL(c.url).pathname), [
				'/v1_1/demo/image/destroy',
				'/v1_1/demo/video/destroy',
			]);
			assertEquals(formOf(calls[1]).get('public_id'), 'clips/intro');
		})
	);
	assert(lines.some((l) => l.includes('Deleted: clips/intro')));
});

Deno.test('storage/cloudinary: delete of a missing asset resolves with a warning', async () => {
	const p = new CloudinaryStorageProvider(CLD);
	const lines = await captureConsole(() =>
		withFetch(() => json({ result: 'not found' }), async (calls) => {
			await p.delete('nope');
			assertEquals(calls.map((c) => new URL(c.url).pathname), [
				'/v1_1/demo/image/destroy',
				'/v1_1/demo/video/destroy',
				'/v1_1/demo/raw/destroy',
			]);

			// Known resource type: only one call
			calls.length = 0;
			await p.delete('raw/authenticated/v1/files/x.pdf');
			assertEquals(calls.length, 1);
			assertEquals(
				new URL(calls[0].url).pathname,
				'/v1_1/demo/raw/destroy',
			);
		})
	);
	assert(!lines.some((l) => l.includes('Deleted')));
	assert(
		lines.some((l) =>
			l.includes('WARN') && l.includes('nope') &&
			l.includes('nothing deleted')
		),
	);
});

Deno.test('storage/cloudinary: delete surfaces API errors', async () => {
	const p = new CloudinaryStorageProvider(CLD);
	await captureConsole(() =>
		withFetch(() => json({ error: { message: 'bad' } }, 401), async () => {
			await assertRejects(() => p.delete('x'), Error, '401');
		})
	);
});

// ImageKit

const IK = {
	publicKey: 'public_x',
	privateKey: 'private_key_test',
	urlEndpoint: 'https://ik.imagekit.io/demo',
};

// Generated with imagekit@6.0.0 (Date fixed at 1700000000000):
// imagekit.url({ path, transformation, signed: true, expireSeconds })
const IK_FIXTURES = {
	plain:
		'https://ik.imagekit.io/demo/default-image.jpg?ik-t=1700003600&ik-s=1a445e7b785da4c68b15af035843f23372e2712b',
	nested:
		'https://ik.imagekit.io/demo/folder/sub/file.png?ik-t=1700000600&ik-s=0330a17301ec5cacf131090523e95304b1abe553',
	transform:
		'https://ik.imagekit.io/demo/tr:w-400,h-300,c-fill,f-webp/avatars/user.jpg?ik-t=1700003600&ik-s=3655eeee658b66a5e8fe34e352a13f4a59c103b0',
	chained:
		'https://ik.imagekit.io/demo/tr:w-400:rt-90/avatars/user.jpg?ik-t=1700003600&ik-s=becb9f304f2471118720daf9d2a58999f00fb96d',
	space:
		'https://ik.imagekit.io/demo/my%20folder/hello%20world.jpg?ik-t=1700003600&ik-s=4418470a6e377026e6467087db58c5ba0ea36927',
	unicode:
		'https://ik.imagekit.io/demo/folder/%C3%BCn%C3%AFcode.jpg?ik-t=1700003600&ik-s=aeaf7636302f1572c2d85d5c5318f389889c12f5',
};

Deno.test('storage/imagekit: getSignedUrl matches the official SDK', async () => {
	await withNow(1700000000000, async () => {
		for (
			const endpoint of [IK.urlEndpoint, `${IK.urlEndpoint}/`]
		) {
			const p = new ImageKitStorageProvider({
				...IK,
				urlEndpoint: endpoint,
			});
			assertEquals(
				await p.getSignedUrl('/default-image.jpg'),
				IK_FIXTURES.plain,
			);
			assertEquals(
				await p.getSignedUrl('default-image.jpg', 3600),
				IK_FIXTURES.plain,
			);
			assertEquals(
				await p.getSignedUrl('/folder/sub/file.png', 600),
				IK_FIXTURES.nested,
			);
			assertEquals(
				await p.getSignedUrl('/avatars/user.jpg', 3600, {
					width: 400,
					height: 300,
					crop: 'fill',
					format: 'webp',
				}),
				IK_FIXTURES.transform,
			);
			assertEquals(
				await p.getSignedUrl('/avatars/user.jpg', 3600, {
					imagekitOpts: [{ w: 400 }, { rt: 90 }],
				}),
				IK_FIXTURES.chained,
			);
			assertEquals(
				await p.getSignedUrl('/my folder/hello world.jpg'),
				IK_FIXTURES.space,
			);
			assertEquals(
				await p.getSignedUrl('/folder/ünïcode.jpg'),
				IK_FIXTURES.unicode,
			);
		}
	});
});

Deno.test('storage/imagekit: customId maps to a fixed fileName', async () => {
	const p = new ImageKitStorageProvider(IK);
	await captureConsole(() =>
		withFetch(
			() =>
				json({
					fileId: 'f1',
					name: 'user_123.jpg',
					url: 'https://ik.imagekit.io/demo/avatars/user_123.jpg',
					size: 1,
					filePath: '/avatars/user_123.jpg',
					fileType: 'image',
				}),
			async (calls) => {
				const r = await p.upload(new Uint8Array([1]), {
					folder: '/avatars',
					fileName: 'ignored.jpg',
					customId: 'user_123.jpg',
					contentType: 'image/jpeg',
				}) as UploadResult;
				const form = formOf(calls[0]);
				assertEquals(form.get('fileName'), 'user_123.jpg');
				assertEquals(form.get('useUniqueFileName'), 'false');
				assertEquals(form.get('customCoordinates'), null);
				assertEquals(r.key, '/avatars/user_123.jpg');
				assertEquals(r.publicId, 'f1');

				// Without customId nothing changes
				calls.length = 0;
				await p.upload(new Uint8Array([1]), {
					fileName: 'a.jpg',
				});
				const form2 = formOf(calls[0]);
				assertEquals(form2.get('fileName'), 'a.jpg');
				assertEquals(form2.get('useUniqueFileName'), null);
				assertEquals(form2.get('customCoordinates'), null);
			},
		)
	);

	await captureConsole(async () => {
		const token = await p.getSignedUploadUrl({
			folder: '/avatars',
			customId: 'user_123.jpg',
			contentType: 'image/jpeg',
		});
		assertEquals(token.fields?.fileName, 'user_123.jpg');
		assertEquals(token.fields?.useUniqueFileName, 'false');
		assertEquals(token.key, '/avatars/user_123.jpg');
	});
});

function imagekitApi(
	files: Array<{ fileId: string; filePath: string }>,
): Responder {
	return (req) => {
		const u = new URL(req.url);
		if (req.method === 'GET' && u.pathname === '/v1/files') {
			return json(files);
		}
		const id = u.pathname.split('/')[3];
		const known = files.some((f) => f.fileId === id);
		if (req.method === 'DELETE') {
			return known
				? new Response(null, { status: 204 })
				: json({ message: 'The requested file does not exist.' }, 404);
		}
		if (u.pathname.endsWith('/details')) {
			return known ? json(files.find((f) => f.fileId === id)) : json(
				{ message: 'not found' },
				404,
			);
		}
		return new Response('unexpected', { status: 500 });
	};
}

Deno.test('storage/imagekit: delete/exists accept the upload key (filePath)', async () => {
	const p = new ImageKitStorageProvider(IK);
	const files = [
		{ fileId: 'zzz', filePath: '/avatars/user.jpg.bak' },
		{ fileId: 'abc', filePath: '/avatars/user.jpg' },
	];
	await captureConsole(() =>
		withFetch(imagekitApi(files), async (calls) => {
			assertEquals(await p.exists('/avatars/user.jpg'), true);
			const list = new URL(calls[0].url);
			assertEquals(list.pathname, '/v1/files');
			assertEquals(list.searchParams.get('path'), '/avatars/');
			assertEquals(
				list.searchParams.get('searchQuery'),
				'name = "user.jpg"',
			);
			assertEquals(
				calls[0].headers.get('authorization'),
				`Basic ${btoa('private_key_test:')}`,
			);

			calls.length = 0;
			await p.delete('/avatars/user.jpg');
			assertEquals(
				calls.map((c) => `${c.method} ${new URL(c.url).pathname}`),
				[
					'GET /v1/files',
					'DELETE /v1/files/abc',
				],
			);
		})
	);
});

Deno.test('storage/imagekit: missing files are not reported as deleted', async () => {
	const p = new ImageKitStorageProvider(IK);
	const lines = await captureConsole(() =>
		withFetch(
			imagekitApi([{ fileId: 'zzz', filePath: '/avatars/other.jpg' }]),
			async (calls) => {
				assertEquals(await p.exists('/avatars/user.jpg'), false);
				await p.delete('/avatars/user.jpg');
				assert(!calls.some((c) => c.method === 'DELETE'));

				// Raw fileIds are still accepted
				assertEquals(await p.exists('zzz'), true);
				assertEquals(await p.exists('598821f949c0a938d57563bd'), false);
				await p.delete('598821f949c0a938d57563bd');
				await p.delete('zzz');
			},
		)
	);
	assert(!lines.some((l) => l.includes('Deleted: /avatars/user.jpg')));
	assert(!lines.some((l) => l.includes('Deleted: 598821f949c0a938d57563bd')));
	assert(lines.some((l) => l.includes('Deleted: zzz')));
	for (const key of ['/avatars/user.jpg', '598821f949c0a938d57563bd']) {
		assert(
			lines.some((l) =>
				l.includes('WARN') && l.includes(key) &&
				l.includes('nothing deleted')
			),
			`expected a not-found warning for ${key}`,
		);
	}
});

Deno.test('storage/imagekit: delete surfaces API errors', async () => {
	const p = new ImageKitStorageProvider(IK);
	await captureConsole(() =>
		withFetch(() => json({ message: 'forbidden' }, 403), async () => {
			await assertRejects(() => p.delete('zzz'), Error, '403');
			await assertRejects(
				() => p.delete('/avatars/user.jpg'),
				Error,
				'403',
			);
		})
	);
});

// Storage config

Deno.test('config/storage: provider names are case-insensitive', () => {
	const s3 = buildStorageConfig({
		STORAGE_PROVIDER: 'S3',
		S3_BUCKET: 'b',
		S3_REGION: 'us-east-1',
		S3_ACCESS_KEY: 'a',
		S3_SECRET_KEY: 's',
	} as unknown as StorageEnv);
	assertEquals(s3.provider, 's3');
	assertEquals(s3.s3?.bucket, 'b');

	const local = buildStorageConfig({
		STORAGE_PROVIDER: ' Local ',
	} as unknown as StorageEnv);
	assertEquals(local.provider, 'local');

	const adapter = resolveStorageAdapter({
		provider: 'Cloudinary',
		cloudinary: CLD,
	} as unknown as StorageConfig);
	assert(adapter instanceof CloudinaryStorageProvider);
});

Deno.test('config/storage: unknown providers throw', () => {
	assertThrows(
		() =>
			buildStorageConfig({
				STORAGE_PROVIDER: 'dropbox',
			} as unknown as StorageEnv),
		Error,
		'dropbox',
	);
	assertThrows(
		() =>
			resolveStorageAdapter({
				provider: 'dropbox',
			} as unknown as StorageConfig),
		Error,
		'dropbox',
	);
	assertThrows(
		() =>
			createStorageManager({
				provider: 'dropbox',
			} as unknown as StorageConfig),
		Error,
		'Unknown storage provider',
	);
});

Deno.test('config/storage: missing credentials throw and name the variables', () => {
	const s3 = buildStorageConfig({
		STORAGE_PROVIDER: 's3',
		S3_BUCKET: 'b',
		S3_REGION: 'us-east-1',
	} as unknown as StorageEnv);
	const err = assertThrows(() => createStorageManager(s3), Error);
	assertMatch(err.message, /S3_ACCESS_KEY/);
	assertMatch(err.message, /S3_SECRET_KEY/);
	assert(!/S3_BUCKET/.test(err.message));

	const cld = assertThrows(
		() =>
			resolveStorageAdapter({
				provider: 'cloudinary',
				cloudinary: { cloudName: 'c', apiKey: '', apiSecret: '' },
			}),
		Error,
	);
	assertMatch(cld.message, /CLOUDINARY_API_KEY/);
	assertMatch(cld.message, /CLOUDINARY_API_SECRET/);

	const ik = assertThrows(
		() =>
			resolveStorageAdapter({
				provider: 'imagekit',
			}),
		Error,
	);
	assertMatch(ik.message, /IMAGEKIT_PUBLIC_KEY/);
	assertMatch(ik.message, /IMAGEKIT_PRIVATE_KEY/);
	assertMatch(ik.message, /IMAGEKIT_URL_ENDPOINT/);

	// Complete configs still resolve
	assert(
		resolveStorageAdapter({
			provider: 's3',
			s3: s3Base,
		}) instanceof S3StorageProvider,
	);
	assert(
		resolveStorageAdapter({ provider: 'local' }) instanceof
			LocalStorageProvider,
	);
});
