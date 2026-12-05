/**
 * Regression tests for createRedisConnection(): concurrent connects share
 * one attempt, a failed subscriber is closed, a reconnecting client is kept
 * and waited for, and only an ended client is replaced.
 *
 * No Redis server is needed: a small local server answers the few
 * commands ioredis sends while it connects.
 */

import {
	assert,
	assertEquals,
	assertNotStrictEquals,
	assertRejects,
	assertStrictEquals,
} from 'jsr:@std/assert@^1.0.0';
import { createRedisConnection } from '../src/config/redis.ts';

interface FakeRedis {
	port: number;
	/** Connections accepted so far. */
	accepted: number;
	/** Connections currently open. */
	open: Set<Deno.Conn>;
	/** Every connection by its number, from 1. */
	byNumber: Map<number, Deno.Conn>;
	/** Drops one connection from the server side. */
	drop(number: number): void;
	/** Return false to never answer INFO on the nth connection (from 1). */
	answerInfo: (connection: number) => boolean;
	close(): Promise<void>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Reads whole RESP commands from `text`, returning them and the rest. */
function parseCommands(text: string): { commands: string[][]; rest: string } {
	const commands: string[][] = [];
	let offset = 0;
	outer: while (offset < text.length) {
		if (text[offset] !== '*') return { commands, rest: '' };
		const end = text.indexOf('\r\n', offset);
		if (end === -1) break;
		const count = Number(text.slice(offset + 1, end));
		let cursor = end + 2;
		const args: string[] = [];
		for (let index = 0; index < count; index++) {
			const lengthEnd = text.indexOf('\r\n', cursor);
			if (lengthEnd === -1) break outer;
			const length = Number(text.slice(cursor + 1, lengthEnd));
			const start = lengthEnd + 2;
			if (text.length < start + length + 2) break outer;
			args.push(text.slice(start, start + length));
			cursor = start + length + 2;
		}
		commands.push(args);
		offset = cursor;
	}
	return { commands, rest: text.slice(offset) };
}

function startFakeRedis(): FakeRedis {
	const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
	const handlers: Promise<void>[] = [];
	const fake: FakeRedis = {
		port: (listener.addr as Deno.NetAddr).port,
		accepted: 0,
		open: new Set(),
		byNumber: new Map(),
		drop(number) {
			const conn = fake.byNumber.get(number);
			if (!conn || !fake.open.has(conn)) return;
			fake.open.delete(conn);
			conn.close();
		},
		answerInfo: () => true,
		async close() {
			listener.close();
			for (const conn of fake.open) {
				try {
					conn.close();
				} catch { /* already closed */ }
			}
			await Promise.allSettled(handlers);
		},
	};
	(async () => {
		try {
			for await (const conn of listener) {
				fake.accepted++;
				handlers.push(serve(conn, fake.accepted));
			}
		} catch { /* listener closed */ }
	})();

	async function serve(conn: Deno.Conn, number: number) {
		fake.open.add(conn);
		fake.byNumber.set(number, conn);
		let buffered = '';
		const chunk = new Uint8Array(4096);
		try {
			while (true) {
				const read = await conn.read(chunk);
				if (read === null) break;
				buffered += decoder.decode(chunk.subarray(0, read));
				const { commands, rest } = parseCommands(buffered);
				buffered = rest;
				for (const [name] of commands) {
					const command = name.toLowerCase();
					if (command === 'info') {
						if (!fake.answerInfo(number)) continue;
						const body =
							'# Server\r\nredis_version:7.2.0\r\nloading:0\r\n';
						await conn.write(
							encoder.encode(`$${body.length}\r\n${body}\r\n`),
						);
					} else if (command === 'ping') {
						await conn.write(encoder.encode('+PONG\r\n'));
					} else if (command === 'quit') {
						await conn.write(encoder.encode('+OK\r\n'));
						throw new Error('quit');
					} else {
						await conn.write(encoder.encode('+OK\r\n'));
					}
				}
			}
		} catch {
			/* closed */
		} finally {
			fake.open.delete(conn);
			try {
				conn.close();
			} catch { /* already closed */ }
		}
	}
	return fake;
}

async function until(condition: () => boolean, ms = 3000) {
	const started = Date.now();
	while (!condition()) {
		if (Date.now() - started > ms) throw new Error('Timed out waiting.');
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

Deno.test('config/redis: concurrent connect() calls share one connection', async () => {
	const fake = startFakeRedis();
	const connection = createRedisConnection({
		host: '127.0.0.1',
		port: fake.port,
		maxRetries: 0,
	});
	try {
		const clients = await Promise.all([
			connection.connect(),
			connection.connect(),
			connection.connect(),
		]);
		assert(clients.every((client) => client === clients[0]));
		assertEquals(fake.accepted, 1);
		assertEquals(await connection.connect(), clients[0]);
		assertEquals(fake.accepted, 1);
	} finally {
		await connection.disconnect();
		await fake.close();
	}
});

Deno.test('config/redis: a subscriber that fails to connect is closed', async () => {
	const fake = startFakeRedis();
	// The second connection, the subscriber, never becomes ready.
	fake.answerInfo = (number) => number !== 2;
	const connection = createRedisConnection({
		host: '127.0.0.1',
		port: fake.port,
		maxRetries: 0,
		connectTimeoutMS: 300,
		enablePubSub: true,
	});
	try {
		await assertRejects(() => connection.connect(), Error, 'timed out');
		assertEquals(fake.accepted, 2);
		// Both the main client and the subscriber are closed.
		await until(() => fake.open.size === 0);
		assertEquals(connection.isReady(), false);
	} finally {
		await connection.disconnect();
		await fake.close();
	}
});

Deno.test('config/redis: a reconnecting client is kept and returned once ready', async () => {
	const fake = startFakeRedis();
	const connection = createRedisConnection({
		host: '127.0.0.1',
		port: fake.port,
		maxRetries: 5,
		enablePubSub: true,
	});
	try {
		const first = await connection.connect();
		const firstSub = connection.getSubscriber();
		assertEquals(fake.accepted, 2);
		// The server drops the main client: ioredis starts reconnecting it.
		fake.drop(1);
		await until(() => first.status === 'reconnecting');

		// Concurrent callers wait for the same client to recover.
		const [a, b] = await Promise.all([
			connection.connect(),
			connection.connect(),
		]);
		assertStrictEquals(a, first);
		assertStrictEquals(b, first);
		assertEquals(first.status, 'ready');
		assertStrictEquals(connection.getClient(), first);
		assertStrictEquals(connection.getSubscriber(), firstSub);
		assertEquals(firstSub.status, 'ready');
		// Only the reconnection itself: nothing new was built.
		assertEquals(fake.accepted, 3);
		assertEquals(fake.open.size, 2);
	} finally {
		await connection.disconnect();
		await fake.close();
	}
});

Deno.test('config/redis: a recovery that takes too long rejects but keeps the client', async () => {
	const fake = startFakeRedis();
	const connection = createRedisConnection({
		host: '127.0.0.1',
		port: fake.port,
		maxRetries: 20,
		connectTimeoutMS: 300,
	});
	try {
		const first = await connection.connect();
		// Reconnections are accepted but never become ready for now.
		let answer = false;
		fake.answerInfo = (number) => number === 1 || answer;
		fake.drop(1);
		await until(() => first.status !== 'ready');

		await assertRejects(() => connection.connect(), Error, 'timed out');
		// The client was not torn down: ioredis is still recovering it.
		assert(first.status !== 'end', first.status);

		// Once the server answers again, the same client recovers.
		answer = true;
		for (const [number] of fake.byNumber) if (number > 1) fake.drop(number);
		assertStrictEquals(await connection.connect(), first);
		assertEquals(first.status, 'ready');
	} finally {
		await connection.disconnect();
		await fake.close();
	}
});

Deno.test('config/redis: only an ended client is replaced, and its subscriber released', async () => {
	const fake = startFakeRedis();
	const connection = createRedisConnection({
		host: '127.0.0.1',
		port: fake.port,
		// No retries: a dropped client ends for good.
		maxRetries: 0,
		enablePubSub: true,
	});
	try {
		const first = await connection.connect();
		const firstSub = connection.getSubscriber();
		// Only the main client is dropped; its subscriber stays ready.
		fake.drop(1);
		await until(() => first.status === 'end');
		assertEquals(firstSub.status, 'ready');

		const second = await connection.connect();
		assertNotStrictEquals(second, first);
		assertEquals(second.status, 'ready');
		assertNotStrictEquals(connection.getSubscriber(), firstSub);
		assertEquals(fake.accepted, 4);
		// The old subscriber was released: only the new pair stays open.
		await until(() => fake.open.size === 2);
		await until(() => firstSub.status === 'end');
	} finally {
		await connection.disconnect();
		await fake.close();
	}
});

Deno.test('config/redis: getClient() works while the subscriber connects, and disconnect() stops it', async () => {
	const fake = startFakeRedis();
	// The subscriber (second connection) never becomes ready.
	fake.answerInfo = (number) => number !== 2;
	const connection = createRedisConnection({
		host: '127.0.0.1',
		port: fake.port,
		maxRetries: 0,
		connectTimeoutMS: 5000,
		enablePubSub: true,
	});
	try {
		const connecting = connection.connect();
		await until(() => fake.accepted === 2);
		// The main client is published as soon as it is ready.
		const main = connection.getClient();
		assertEquals(main.status, 'ready');
		assertEquals(connection.isReady(), true);

		// disconnect() during the connect closes both new clients at once.
		await connection.disconnect();
		await assertRejects(() => connecting, Error);
		await until(() => fake.open.size === 0, 1000);
		await until(() => main.status === 'end', 1000);
		assertEquals(connection.isReady(), false);
	} finally {
		await connection.disconnect();
		await fake.close();
	}
});

Deno.test('config/redis: disconnect() during the main connect closes it', async () => {
	const fake = startFakeRedis();
	fake.answerInfo = () => false;
	const connection = createRedisConnection({
		host: '127.0.0.1',
		port: fake.port,
		maxRetries: 0,
		connectTimeoutMS: 5000,
	});
	try {
		const connecting = connection.connect();
		await until(() => fake.accepted === 1);
		await connection.disconnect();
		await assertRejects(() => connecting, Error);
		await until(() => fake.open.size === 0, 1000);
	} finally {
		await connection.disconnect();
		await fake.close();
	}
});

Deno.test('config/redis: connect() after an interrupting disconnect() starts a fresh attempt', async () => {
	const fake = startFakeRedis();
	// Only the first connection stalls; later ones answer normally.
	fake.answerInfo = (number) => number !== 1;
	const connection = createRedisConnection({
		host: '127.0.0.1',
		port: fake.port,
		maxRetries: 0,
		connectTimeoutMS: 5000,
	});
	try {
		const first = connection.connect();
		await until(() => fake.accepted === 1);
		await connection.disconnect();
		const second = connection.connect();
		assertNotStrictEquals(second, first);
		await assertRejects(() => first, Error);
		const client = await second;
		assertEquals(client.status, 'ready');
		assertStrictEquals(connection.getClient(), client);
		// The dropped attempt settling later must not clear the new state.
		assertEquals(connection.isReady(), true);
	} finally {
		await connection.disconnect();
		await fake.close();
	}
});
