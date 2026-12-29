'use strict';
// Unit tests for the pure protocol logic, run against the compiled dist.
// Fixtures are synthetic objects shaped like the published contract — they
// are never sent anywhere, and no test touches the network or a balance.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const {
	EXPECTED_ASSET,
	EXPECTED_NETWORK,
	EXPECTED_PAY_TO,
	MAX_RAW_BYTES,
	PAY_ANY_WAY_URL,
	debitRequestBody,
	efuelToMicro,
	extractDebitId,
	httpError,
	idempotencyKey,
	prepareRequest,
	normalizeBuyerSnapshot,
	selectTier,
	sha256Hex,
	validateChallenge,
	verifyDelivery,
	assertDebitAccepted,
	summarizeDelivery,
} = require('../dist/nodes/CrawlDiff/crawldiff.js');

function observation(overrides = {}) {
	return {
		status: 'ready',
		product: 'URL to Markdown API',
		technical_service: 'SML URL to Markdown API',
		source_url: 'https://example.com/page',
		markdown: '# Page\n\nBody text.',
		metadata: { retrieved_at: '2026-12-16T10:00:00.000Z' },
		...overrides,
	};
}

function side(count, overrides = {}) {
	return Array.from({ length: count }, (_, i) =>
		observation({ source_url: `https://example.com/page-${i}`, ...overrides }),
	);
}

function prepared(overrides = {}) {
	return prepareRequest({
		previous: side(2),
		current: side(2, { metadata: { retrieved_at: '2026-12-16T11:00:00.000Z' } }),
		maxEfuel: 2.5,
		...overrides,
	});
}

const DELIVERY_SHA = 'a'.repeat(64);

function challengeFor(p, overrides = {}) {
	return {
		x402Version: 2,
		error: 'payment_required',
		resource: { url: p.url },
		accepts: [
			{
				scheme: 'exact',
				network: EXPECTED_NETWORK,
				asset: EXPECTED_ASSET,
				payTo: EXPECTED_PAY_TO,
				amount: p.tier.amountAtomic,
			},
		],
		extensions: {
			sml_request_binding: { request_sha256: p.requestSha256, custom_client_required: true },
			sml_delivery_commitment: { delivery_sha256: DELIVERY_SHA },
		},
		payment_options: { efuel: { eligible: true, amount_efuel: p.tier.amountEfuel } },
		...overrides,
	};
}

test('tier is selected by the larger side, at the published prices', () => {
	assert.equal(selectTier(1, 5).id, 'pulse');
	assert.equal(selectTier(6, 1).id, 'pro');
	assert.equal(selectTier(50, 50).id, 'pro');
	assert.equal(selectTier(51, 2).id, 'bulk');
	assert.equal(selectTier(250, 250).id, 'bulk');
	assert.throws(() => selectTier(251, 1), /limit of 250/);
	assert.deepEqual(
		[selectTier(5, 5), selectTier(50, 5), selectTier(250, 5)].map((t) => [
			t.priceUsdc,
			t.amountAtomic,
			t.amountEfuel,
		]),
		[
			['0.002', '2000', '0.200000'],
			['0.010', '10000', '1.000000'],
			['0.025', '25000', '2.500000'],
		],
	);
});

test('EFUEL amounts parse exactly, no float drift', () => {
	assert.equal(efuelToMicro('0.200000'), 200000);
	assert.equal(efuelToMicro('2.500000'), 2500000);
	assert.equal(efuelToMicro('1'), 1000000);
	assert.throws(() => efuelToMicro('0.2000001'));
	assert.throws(() => efuelToMicro('-1'));
	assert.throws(() => efuelToMicro('free'));
});

test('valid snapshots prepare exact, hash-bound bytes', () => {
	const p = prepared();
	assert.equal(p.tier.id, 'pulse');
	assert.equal(p.requestSha256, createHash('sha256').update(p.raw, 'utf8').digest('hex'));
	assert.equal(p.url, `https://mcp-x402.onrender.com/v1/crawldiff/diff?sha256=${p.requestSha256}`);
	const body = JSON.parse(p.raw);
	assert.deepEqual(Object.keys(body).sort(), ['current', 'outputMode', 'previous']);
	assert.equal(body.outputMode, 'text-delta');
});

test('observation constants are enforced locally, before any payment', () => {
	const bad = [
		{ status: 'pending' },
		{ product: 'Firecrawl' },
		{ technical_service: 'something else' },
		{ source_url: 'http://example.com/page' },
		{ markdown: '' },
		{ metadata: {} },
		{ metadata: { retrieved_at: 'not a date' } },
		{ demo: true },
		{ charged: false },
	];
	for (const overrides of bad) {
		assert.throws(
			() => prepared({ previous: [observation(overrides)] }),
			/not a valid SML Reader observation/,
			JSON.stringify(overrides),
		);
	}
	// A row with no URL identity or content is refused before payment.
	assert.throws(() => prepared({ current: [{ content: '# Hi' }] }), /no URL identity/);
	assert.throws(() => prepared({ current: [{ url: 'https://example.com' }] }), /no non-empty content/);
	assert.throws(() => prepared({ previous: [] }), /1 to 250/);
	assert.throws(() => prepared({ previous: side(251) }), /1 to 250/);
	assert.throws(() => prepared({ previous: 'nope' }), /JSON array/);
});

test('embedding profile is required for vector delta and refused otherwise', () => {
	assert.throws(() => prepared({ outputMode: 'vector-delta' }), /embedding profile/);
	assert.throws(
		() => prepared({ outputMode: 'vector-delta', embeddingProfile: 'bad profile!' }),
		/embedding profile/,
	);
	assert.throws(() => prepared({ embeddingProfile: 'text-embedding-3' }), /only allowed/);
	const p = prepared({ outputMode: 'vector-delta', embeddingProfile: 'openai/text-embedding-3' });
	assert.equal(JSON.parse(p.raw).embeddingProfile, 'openai/text-embedding-3');
});

test('ceiling refuses an over-budget comparison before anything is sent', () => {
	assert.throws(
		() => prepared({ previous: side(60), current: side(60), maxEfuel: 1 }),
		/bulk tier at 2\.500000 EFUEL, above your ceiling of 1/,
	);
	assert.throws(() => prepared({ maxEfuel: 0 }), /positive number/);
	assert.equal(prepared({ maxEfuel: 0.2 }).tier.id, 'pulse'); // exact ceiling passes
});

test('raw JSON over 2 MiB is refused locally', () => {
	const big = observation({ markdown: 'x'.repeat(MAX_RAW_BYTES) });
	assert.throws(() => prepared({ previous: [big] }), /over the 2 MiB/);
});

test('a well-formed single-tier 402 validates into a quote', () => {
	const p = prepared();
	const quote = validateChallenge(challengeFor(p), p);
	assert.equal(quote.tier.id, 'pulse');
	assert.equal(quote.amountEfuel, '0.200000');
	assert.equal(quote.deliverySha256, DELIVERY_SHA);
	assert.equal(quote.efuelEligible, true);
	// payment_options nested under extensions is also recognised.
	const nested = challengeFor(p);
	nested.extensions.payment_options = nested.payment_options;
	delete nested.payment_options;
	assert.equal(validateChallenge(nested, p).tier.id, 'pulse');
});

test('every 402 mismatch fails closed', () => {
	const p = prepared();
	const mutate = (fn) => {
		const c = challengeFor(p);
		fn(c);
		return c;
	};
	const cases = [
		['version', mutate((c) => (c.x402Version = 1))],
		['resource', mutate((c) => (c.resource.url = 'https://example.com/diff'))],
		['empty-probe multi-tier', mutate((c) => c.accepts.push({ ...c.accepts[0] }))],
		['scheme', mutate((c) => (c.accepts[0].scheme = 'upto'))],
		['network', mutate((c) => (c.accepts[0].network = 'eip155:1'))],
		['asset', mutate((c) => (c.accepts[0].asset = '0x0000000000000000000000000000000000000000'))],
		['payee', mutate((c) => (c.accepts[0].payTo = '0x1111111111111111111111111111111111111111'))],
		['amount', mutate((c) => (c.accepts[0].amount = '25000'))],
		['binding', mutate((c) => (c.extensions.sml_request_binding.request_sha256 = 'b'.repeat(64)))],
		['commitment', mutate((c) => delete c.extensions.sml_delivery_commitment)],
		['efuel ineligible', mutate((c) => (c.payment_options.efuel.eligible = false))],
		['efuel amount', mutate((c) => (c.payment_options.efuel.amount_efuel = '2.500000'))],
		['not an object', 'payment required'],
	];
	for (const [name, challenge] of cases) {
		assert.throws(() => validateChallenge(challenge, p), /Refusing to pay/, name);
	}
});

test('debit body is bound and idempotency is deterministic', () => {
	const p = prepared();
	const quote = validateChallenge(challengeFor(p), p);
	const body = debitRequestBody(quote);
	assert.deepEqual(Object.keys(body).sort(), [
		'amount_efuel',
		'delivery_sha256',
		'idempotency_key',
		'request_sha256',
		'service',
	]);
	assert.equal(body.service, 'crawldiff');
	assert.equal(body.amount_efuel, '0.200000');
	assert.equal(idempotencyKey(quote), idempotencyKey(quote)); // replay reuses the hold
	assert.notEqual(
		idempotencyKey(quote),
		idempotencyKey({ ...quote, deliverySha256: 'c'.repeat(64) }),
	);
});

test('debit id: nested debit.debit_id first, then debit_id, then id', () => {
	assert.equal(
		extractDebitId({ debit: { debit_id: 'nested' }, debit_id: 'flat', id: 'x' }),
		'nested',
	);
	assert.equal(extractDebitId({ debit_id: 'flat', id: 'x' }), 'flat');
	assert.equal(extractDebitId({ id: 'x' }), 'x');
	assert.throws(() => extractDebitId({ ok: true }), /no debit id/);
});

function deliveryFor(p, deliveryOverrides = {}, responseOverrides = {}) {
	const delivery = JSON.stringify({
		schema: 'sml.crawldiff.accepted-result.v1',
		status: 'ready',
		requestSha256: p.requestSha256,
		changed: [{ source_url: 'https://example.com/page-1', change: 'modified' }],
		unchanged_count: 1,
		...deliveryOverrides,
	});
	return {
		delivery,
		response: {
			schema: 'sml.crawldiff.public.v1',
			delivery,
			delivery_sha256: sha256Hex(delivery),
			receipt: { request_sha256: p.requestSha256, service: 'crawldiff' },
			...responseOverrides,
		},
	};
}

test('hash-verified changed-only delivery is parsed and passed through', () => {
	const p = prepared();
	const { delivery, response } = deliveryFor(p);
	const quote = { ...validateChallenge(challengeFor(p), p), deliverySha256: sha256Hex(delivery) };
	const verified = verifyDelivery(response, quote);
	assert.equal(verified.delivery.changed.length, 1);
	assert.equal(verified.delivery.unchanged_count, 1);
	assert.equal(verified.receipt.request_sha256, p.requestSha256);
});

test('delivery hash, schema or receipt mismatch is rejected', () => {
	const p = prepared();
	const { delivery, response } = deliveryFor(p);
	const quote = { ...validateChallenge(challengeFor(p), p), deliverySha256: sha256Hex(delivery) };

	assert.throws(
		() =>
			verifyDelivery({ ...response, delivery: delivery.replace('modified', 'tampered') }, quote),
		/do not hash to the commitment/,
	);
	assert.throws(
		() => verifyDelivery({ ...response, delivery_sha256: 'd'.repeat(64) }, quote),
		/differs/,
	);
	assert.throws(() => verifyDelivery({ ...response, schema: 'other.v1' }, quote), /schema/);
	assert.throws(
		() => verifyDelivery({ ...response, receipt: { request_sha256: 'e'.repeat(64) } }, quote),
		/receipt is not bound/,
	);
	// A correctly hashed but wrongly bound inner delivery still fails.
	const wrong = deliveryFor(p, { requestSha256: 'f'.repeat(64) });
	assert.throws(
		() => verifyDelivery(wrong.response, { ...quote, deliverySha256: sha256Hex(wrong.delivery) }),
		/request binding is wrong/,
	);
});

test('HTTP errors map to honest, actionable messages', () => {
	assert.match(httpError('CrawlDiff delivery', 202, {}).message, /never pay again/);
	assert.match(httpError('CrawlDiff quote', 400, {}).message, /Invalid JSON/);
	assert.match(httpError('CrawlDiff delivery', 404, {}).message, /debit not found/);
	assert.match(httpError('CrawlDiff delivery', 409, {}).message, /conflict/);
	assert.match(httpError('CrawlDiff quote', 413, {}).message, /2 MiB/);
	assert.match(httpError('CrawlDiff quote', 422, {}).message, /Invalid observations/);
	assert.match(httpError('CrawlDiff quote', 429, {}).message, /busy/);
	assert.match(httpError('CrawlDiff quote', 503, {}).message, /unavailable/);
	assert.match(
		httpError('EFUEL debit', 422, { error: 'insufficient_balance' }).message,
		/Server said: insufficient_balance/,
	);
	assert.equal(httpError('x', 418, {}).status, 418);
});

test('every payment error path points at Pay Any Way', () => {
	assert.equal(PAY_ANY_WAY_URL, 'https://scriptmasterlabs.com/pay-any-way');
	// Insufficient EFUEL / debit errors, auth, and 402-shaped statuses.
	for (const [step, status] of [
		['EFUEL debit', 422],
		['EFUEL debit', 401],
		['CrawlDiff delivery', 404],
		['CrawlDiff delivery', 409],
		['CrawlDiff quote', 402],
	]) {
		assert.ok(httpError(step, status, {}).message.includes(PAY_ANY_WAY_URL), `${step} ${status}`);
	}
	// A refused 402 challenge carries it too, without weakening the refusal.
	const p = prepared();
	const bad = challengeFor(p);
	bad.accepts[0].amount = '25000';
	assert.throws(
		() => validateChallenge(bad, p),
		(error) => /Refusing to pay/.test(error.message) && error.message.includes(PAY_ANY_WAY_URL),
	);
	// Ceiling refusal as well.
	assert.throws(
		() => prepared({ previous: side(60), current: side(60), maxEfuel: 1 }),
		(error) => error.message.includes(PAY_ANY_WAY_URL),
	);
	// Uncertain settlement keeps its discipline: same request, never re-pay.
	assert.match(
		httpError('CrawlDiff delivery', 202, {}).message,
		/same exact request.*never pay again/,
	);
});

test('any crawler maps to canonical buyer-supplied, secrets dropped', () => {
	const firecrawl = normalizeBuyerSnapshot(
		{ success: true, data: { markdown: '# A', metadata: { sourceURL: 'https://example.com/a#x', statusCode: 200, apiKey: 'nope' } } },
		'current', 0);
	assert.deepEqual(Object.keys(firecrawl).sort(), ['content','content_sha256','content_type','kind','source_label','url']);
	assert.equal(firecrawl.kind, 'buyer-supplied');
	assert.equal(firecrawl.url, 'https://example.com/a');
	assert.equal(firecrawl.content_type, 'markdown');
	assert.equal(firecrawl.content_sha256, sha256Hex('# A'));

	const http = normalizeBuyerSnapshot(
		{ url: 'https://example.com/b', body: '<html><body>Hi</body></html>', statusCode: 200, headers: { 'content-type': 'text/html', cookie: 'secret' } },
		'current', 0);
	assert.equal(http.content_type, 'html');
	assert.equal(JSON.stringify(http).includes('secret'), false);

	const generic = prepared({
		previous: [{ url: 'https://example.com/a', content: 'old', retrieved_at: '2026-12-16T10:00:00Z' }],
		current: [{ url: 'https://example.com/a', content: 'new', retrieved_at: '2026-12-16T11:00:00Z' }],
	});
	assert.equal(JSON.parse(generic.raw).current[0].kind, 'buyer-supplied');
	// Reader rows stay byte-for-byte the caller's objects.
	const reader = observation();
	assert.deepEqual(JSON.parse(prepared({ previous: [reader] }).raw).previous[0], reader);
});

test('buyer-supplied abuse cases fail closed locally', () => {
	const bad = [
		{ url: 'https://user:pass@example.com/a', content: 'x' },
		{ url: 'file:///etc/passwd', content: 'x' },
		{ url: 'https://example.com/a', content: 'x', statusCode: 500 },
		{ url: 'https://example.com/a', content: 'x', sha256: 'a'.repeat(64) },
		{ url: 'https://example.com/a', content: '   ' },
		{ success: false, data: { markdown: 'x', metadata: { sourceURL: 'https://example.com/a' } } },
	];
	for (const row of bad) assert.throws(() => normalizeBuyerSnapshot(row, 'current', 0), /Nothing was paid|failed/);
	assert.throws(
		() => prepared({ previous: [{ url: 'https://example.com/a', content: 'x' }, { url: 'https://example.com/a#f', content: 'y' }] }),
		/repeats/);
});

test('EFUEL 200 error body is a refusal, never a hold (live shape 2026-12-16)', () => {
	assert.throws(
		() => assertDebitAccepted({ status: 'alternative', reason_code: 'EFUEL_API_KEY_REQUIRED', charged: false }, 200),
		/No debit hold was created and nothing was charged.*pay-any-way/s);
	assert.throws(() => assertDebitAccepted({ status: 'rejected', reason_code: 'X' }, 404), /refused/);
	assertDebitAccepted({ debit: { debit_id: 'd1' } }, 201);
});

test('summary receipt: changed pages and measured bytes, no savings promise', () => {
	const s = summarizeDelivery({ result: { result: { summary: { changed: 1, observed: 10, fullContentBytes: 1000, newContentBytes: 100 }, unchanged: Array(9).fill('u'), ops: [{ url: 'https://example.com/a' }] } } });
	assert.equal(s.pagesChanged, 1); assert.equal(s.pagesUnchanged, 9);
	assert.equal(s.bytesYouDoNotReprocess, 900); assert.match(s.measuredThisCall, /10\.00%.*not a promised/);
	assert.equal(summarizeDelivery({}), undefined);
});
