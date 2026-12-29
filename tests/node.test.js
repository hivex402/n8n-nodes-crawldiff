'use strict';
// End-to-end execute() test with a mocked n8n HTTP helper. No network, no
// balance, no real key: the mock plays the three documented server steps
// (unpaid 402, EFUEL debit hold, hash-committed delivery) and the test
// asserts the node resubmits the exact same bytes it was quoted for.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const { CrawlDiff } = require('../dist/nodes/CrawlDiff/CrawlDiff.node.js');
const { EfuelApi } = require('../dist/credentials/EfuelApi.credentials.js');

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

function observation(url, retrievedAt, markdown) {
	return {
		status: 'ready',
		product: 'URL to Markdown API',
		technical_service: 'SML URL to Markdown API',
		source_url: url,
		markdown,
		metadata: { retrieved_at: retrievedAt },
	};
}

const previous = [observation('https://example.com/a', '2026-12-16T10:00:00.000Z', '# A\n\nOld.')];
const current = [observation('https://example.com/a', '2026-12-16T11:00:00.000Z', '# A\n\nNew.')];

function contextFor(operation, calls, handler) {
	const parameters = {
		operation,
		previous: JSON.stringify(previous),
		current: JSON.stringify(current),
		outputMode: 'text-delta',
		maxEfuel: 2.5,
	};
	return {
		getInputData: () => [{ json: {} }],
		getNodeParameter: (name) => parameters[name],
		getCredentials: async () => ({ apiKey: 'test-key-not-real' }),
		getNode: () => ({
			name: 'CrawlDiff',
			type: 'crawlDiff',
			typeVersion: 1,
			position: [0, 0],
			parameters: {},
		}),
		continueOnFail: () => false,
		helpers: {
			httpRequest: async (options) => {
				calls.push(options);
				return handler(options, calls.length);
			},
		},
	};
}

function serverMock(state) {
	return (options, callNumber) => {
		if (callNumber === 1) {
			// Unpaid quote: commit to a delivery for these exact bytes.
			state.raw = options.body;
			state.requestSha256 = sha(options.body);
			state.delivery = JSON.stringify({
				schema: 'sml.crawldiff.accepted-result.v1',
				status: 'ready',
				requestSha256: state.requestSha256,
				changed: [{ source_url: 'https://example.com/a', change: 'modified' }],
			});
			return {
				statusCode: 402,
				body: JSON.stringify({
					x402Version: 2,
					error: 'payment_required',
					resource: { url: options.url },
					accepts: [
						{
							scheme: 'exact',
							network: 'eip155:8453',
							asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
							payTo: '0x5bbd32e0478e49a7540ef2d760e0b0f9aa6328b2',
							amount: '2000',
						},
					],
					extensions: {
						sml_request_binding: {
							request_sha256: state.requestSha256,
							custom_client_required: true,
						},
						sml_delivery_commitment: { delivery_sha256: sha(state.delivery) },
					},
					payment_options: { efuel: { eligible: true, amount_efuel: '0.200000' } },
				}),
				headers: {},
			};
		}
		if (callNumber === 2) {
			return {
				statusCode: 201,
				body: JSON.stringify({ debit: { debit_id: 'debit-123' } }),
				headers: {},
			};
		}
		return {
			statusCode: 200,
			body: JSON.stringify({
				schema: 'sml.crawldiff.public.v1',
				delivery: state.delivery,
				delivery_sha256: sha(state.delivery),
				receipt: { request_sha256: state.requestSha256, service: 'crawldiff' },
			}),
			headers: {},
		};
	};
}

test('compare: quote, bound debit hold, same bytes resubmitted, verified delivery', async () => {
	const calls = [];
	const state = {};
	const node = new CrawlDiff();
	const [items] = await node.execute.call(contextFor('compareSnapshots', calls, serverMock(state)));

	assert.equal(calls.length, 3);
	// 1: unpaid, request-bound URL, no credential anywhere near it.
	assert.equal(
		calls[0].url,
		`https://mcp-x402.onrender.com/v1/crawldiff/diff?sha256=${state.requestSha256}`,
	);
	assert.equal(calls[0].headers['X-EFUEL-KEY'], undefined);
	// 2: debit hold bound to service, hashes and a deterministic key.
	assert.equal(calls[1].url, 'https://squeezeos-api.onrender.com/api/efuel/debit');
	assert.equal(calls[1].headers['X-EFUEL-KEY'], 'test-key-not-real');
	const debit = JSON.parse(calls[1].body);
	assert.equal(debit.service, 'crawldiff');
	assert.equal(debit.amount_efuel, '0.200000');
	assert.equal(debit.request_sha256, state.requestSha256);
	assert.equal(debit.delivery_sha256, sha(state.delivery));
	assert.match(debit.idempotency_key, /^[a-f0-9]{64}$/);
	// 3: the SAME raw bytes, debit id header, key never sent to CrawlDiff.
	assert.equal(calls[2].body, state.raw);
	assert.equal(calls[2].headers['X-SML-EFUEL-Debit'], 'debit-123');
	assert.equal(calls[2].headers['X-EFUEL-KEY'], undefined);

	assert.equal(items[0].json.tier, 'pulse');
	assert.equal(items[0].json.paid, true);
	assert.equal(items[0].json.deliveryHashVerified, true);
	assert.equal(items[0].json.delivery.changed[0].change, 'modified');
	assert.equal(items[0].json.efuelDebitId, 'debit-123');
});

test('quote: one unpaid call, no credential, no delivery', async () => {
	const calls = [];
	const state = {};
	const node = new CrawlDiff();
	const [items] = await node.execute.call(contextFor('getQuote', calls, serverMock(state)));
	assert.equal(calls.length, 1);
	assert.equal(items[0].json.paid, false);
	assert.equal(items[0].json.tier, 'pulse');
	assert.equal(items[0].json.amountEfuel, '0.200000');
	assert.equal(items[0].json.delivery, undefined);
});

test('a challenge that overcharges is refused before any debit call', async () => {
	const calls = [];
	const state = {};
	const honest = serverMock(state);
	const node = new CrawlDiff();
	await assert.rejects(
		() =>
			node.execute.call(
				contextFor('compareSnapshots', calls, (options, n) => {
					const response = honest(options, n);
					const body = JSON.parse(response.body);
					body.accepts[0].amount = '25000'; // bulk price for a pulse request
					return { ...response, body: JSON.stringify(body) };
				}),
			),
		/Refusing to pay.*pay-any-way/s,
	);
	assert.equal(calls.length, 1); // debit endpoint never touched
});

test('node and credential shape', () => {
	const node = new CrawlDiff();
	assert.equal(node.description.name, 'crawlDiff');
	assert.equal(node.description.usableAsTool, true);
	assert.deepEqual(
		node.description.properties.find((p) => p.name === 'operation').options.map((o) => o.value),
		['getQuote', 'compareSnapshots'],
	);
	const credential = new EfuelApi();
	assert.equal(credential.documentationUrl, 'https://scriptmasterlabs.com/pay-any-way');
	assert.equal(credential.test.request.url, '/api/efuel/balance');
	assert.equal(credential.properties[0].typeOptions.password, true);
	// Free first: a fresh node must not default to the paid operation.
	assert.equal(
		node.description.properties.find((p) => p.name === 'operation').default,
		'getQuote',
	);
	// No generic authenticate: that is what makes n8n inject a Custom API
	// Call operation around the payment/hash guards.
	assert.equal(credential.authenticate, undefined);
	assert.equal(credential.test.request.headers['X-EFUEL-KEY'], '={{$credentials.apiKey}}');
});

test('unknown / host-injected operation is refused, never paid', async () => {
	const calls = [];
	const node = new CrawlDiff();
	await assert.rejects(
		() => node.execute.call(contextFor('__CUSTOM_API_CALL__', calls, serverMock({}))),
		/Unknown CrawlDiff operation.*nothing was paid/s,
	);
	assert.equal(calls.length, 0);
});
