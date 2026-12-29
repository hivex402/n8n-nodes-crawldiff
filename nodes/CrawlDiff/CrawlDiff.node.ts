import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	IN8nHttpFullResponse,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import {
	CrawlDiffError,
	EFUEL_DEBIT_URL,
	PAYMENT_HELP,
	debitRequestBody,
	extractDebitId,
	httpError,
	parseJsonBody,
	prepareRequest,
	assertDebitAccepted,
	summarizeDelivery,
	validateChallenge,
	verifyDelivery,
} from './crawldiff';
import type { OutputMode, PreparedRequest, Quote } from './crawldiff';

const TIMEOUT_MS = 120_000;

function asJsonValue(context: IExecuteFunctions, value: unknown, label: string): unknown {
	if (typeof value !== 'string') return value;
	try {
		return JSON.parse(value);
	} catch {
		throw new NodeOperationError(
			context.getNode(),
			`The ${label} snapshot is not valid JSON. Nothing was paid.`,
		);
	}
}

async function request(
	context: IExecuteFunctions,
	options: IHttpRequestOptions,
): Promise<IN8nHttpFullResponse> {
	return (await context.helpers.httpRequest({
		...options,
		json: false,
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
		timeout: TIMEOUT_MS,
	})) as IN8nHttpFullResponse;
}

/**
 * Send the exact bytes unpaid and verify the single-tier 402 challenge.
 * This is the whole quote operation, and step one of a paid comparison:
 * a challenge that cannot be verified is never paid.
 */
async function fetchQuote(context: IExecuteFunctions, prepared: PreparedRequest): Promise<Quote> {
	const response = await request(context, {
		method: 'POST',
		url: prepared.url,
		headers: { 'content-type': 'application/json', accept: 'application/json' },
		body: prepared.raw,
	});
	const body = parseJsonBody(response.body, 'CrawlDiff quote', response.statusCode);
	if (response.statusCode !== 402) {
		throw httpError('CrawlDiff quote', response.statusCode, body);
	}
	// The published buyer preflight also requires the PAYMENT-REQUIRED
	// header to decode to exactly the body; a split challenge is never paid.
	const header = response.headers?.['payment-required'];
	if (typeof header === 'string' && header) {
		let decoded: unknown;
		try {
			decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
		} catch {
			decoded = undefined;
		}
		if (JSON.stringify(decoded) !== JSON.stringify(body)) {
			throw new NodeOperationError(
				context.getNode(),
				`Refusing to pay: the PAYMENT-REQUIRED header does not match the 402 body. No EFUEL debit was created. ${PAYMENT_HELP}`,
			);
		}
	}
	return validateChallenge(body, prepared);
}

function quoteOutput(prepared: PreparedRequest, quote: Quote): IDataObject {
	return {
		operation: 'getQuote',
		paid: false,
		tier: quote.tier.id,
		priceUsdc: quote.tier.priceUsdc,
		amountEfuel: quote.amountEfuel,
		amountAtomicUsdc: quote.amountAtomic,
		network: quote.network,
		asset: quote.asset,
		payTo: quote.payTo,
		efuelEligible: quote.efuelEligible,
		outputMode: prepared.outputMode,
		previousCount: prepared.previousCount,
		currentCount: prepared.currentCount,
		requestSha256: quote.requestSha256,
		deliverySha256: quote.deliverySha256,
		note: 'Unpaid preflight only: price, tier and delivery commitment for these exact bytes. No diff was delivered and no EFUEL was debited.',
		challenge: quote.challenge as IDataObject,
	};
}

async function compareSnapshots(
	context: IExecuteFunctions,
	prepared: PreparedRequest,
): Promise<IDataObject> {
	const quote = await fetchQuote(context, prepared);

	const credentials = await context.getCredentials('efuelApi');
	const apiKey = typeof credentials.apiKey === 'string' ? credentials.apiKey.trim() : '';
	if (apiKey === '') {
		throw new NodeOperationError(
			context.getNode(),
			`The EFUEL credential has no key. No debit was created. ${PAYMENT_HELP}`,
		);
	}

	// Place a hold bound to this service, request hash and delivery hash.
	// The idempotency key is derived from those hashes, so replaying the
	// exact same bytes reuses the same hold instead of placing a second one.
	// Unconsumed holds expire back to the buyer (EFUEL info endpoint).
	const debitResponse = await request(context, {
		method: 'POST',
		url: EFUEL_DEBIT_URL,
		headers: {
			'content-type': 'application/json',
			accept: 'application/json',
			'X-EFUEL-KEY': apiKey,
		},
		body: JSON.stringify(debitRequestBody(quote)),
	});
	const debitBody = parseJsonBody(debitResponse.body, 'EFUEL debit', debitResponse.statusCode);
	if (debitResponse.statusCode !== 200 && debitResponse.statusCode !== 201) {
		throw httpError('EFUEL debit', debitResponse.statusCode, debitBody);
	}
	assertDebitAccepted(debitBody, debitResponse.statusCode);
	const debitId = extractDebitId(debitBody);

	// Resubmit the SAME raw bytes — never re-serialised — with the debit id.
	const deliveryResponse = await request(context, {
		method: 'POST',
		url: prepared.url,
		headers: {
			'content-type': 'application/json',
			accept: 'application/json',
			'X-SML-EFUEL-Debit': debitId,
		},
		body: prepared.raw,
	});
	const deliveryBody = parseJsonBody(
		deliveryResponse.body,
		'CrawlDiff delivery',
		deliveryResponse.statusCode,
	);
	if (deliveryResponse.statusCode === 202) {
		throw new NodeOperationError(
			context.getNode(),
			`CrawlDiff settlement is pending reconciliation (HTTP 202) for EFUEL debit ${debitId}. Retry the same exact request later — the deterministic idempotency key reuses this hold. Never pay again for this request.`,
		);
	}
	if (deliveryResponse.statusCode !== 200) {
		const error = httpError('CrawlDiff delivery', deliveryResponse.statusCode, deliveryBody);
		throw new NodeOperationError(
			context.getNode(),
			`${error.message} EFUEL debit ${debitId} was placed for this exact request; unconsumed holds expire back to the buyer, so reconcile before changing the bytes and paying again.`,
		);
	}

	const verified = verifyDelivery(deliveryBody, quote);
	return {
		operation: 'compareSnapshots',
		paid: true,
		tier: quote.tier.id,
		priceUsdc: quote.tier.priceUsdc,
		amountEfuel: quote.amountEfuel,
		outputMode: prepared.outputMode,
		previousCount: prepared.previousCount,
		currentCount: prepared.currentCount,
		requestSha256: quote.requestSha256,
		deliverySha256: verified.deliverySha256,
		deliveryHashVerified: true,
		efuelDebitId: debitId,
		// The server delivery is already changed-only; it is passed through
		// untouched after its hash matched the quoted commitment.
		summary: summarizeDelivery(verified.delivery) as IDataObject | undefined,
		delivery: verified.delivery as IDataObject,
		receipt: verified.receipt as IDataObject,
	};
}


export class CrawlDiff implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'CrawlDiff',
		name: 'crawlDiff',
		icon: { light: 'file:crawldiff.svg', dark: 'file:crawldiff.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"]}}',
		description:
			'Compare two snapshots from any crawler and get only what changed, paid from prepaid EFUEL credit',
		defaults: {
			name: 'CrawlDiff',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'efuelApi',
				required: true,
				displayOptions: {
					show: {
						operation: ['compareSnapshots'],
					},
				},
			},
		],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Get Quote',
						value: 'getQuote',
						action: 'Get an unpaid quote',
						description:
							'Unpaid preflight only: tier, price and delivery commitment for these exact bytes. No diff is delivered and nothing is debited.',
					},
					{
						name: 'Compare Snapshots',
						value: 'compareSnapshots',
						action: 'Compare snapshots and pay with EFUEL',
						description:
							'Quote the exact bytes unpaid, verify the 402 challenge, place an EFUEL debit hold, then return the hash-verified changed-only delivery',
					},
				],
				default: 'getQuote',
			},
			{
				displayName:
					'Start here: Get Quote is free and needs no key. To pay, fund EFUEL once (Pay Any Way: https://scriptmasterlabs.com/pay-any-way) and paste the key in the EFUEL credential. Any crawler: Firecrawl, HTTP Request, raw HTML/text, generic URL/content rows, or genuine SML Reader responses unchanged. Buyer-supplied content is labeled unverified — SML did not fetch it — and CrawlDiff never fetches snapshot URLs or scrapes pages itself.',
				name: 'observationNotice',
				displayOptions: { show: { operation: ['getQuote', 'compareSnapshots'] } },
				type: 'notice',
				default: '',
			},
			{
				displayName: 'Previous Snapshot',
				name: 'previous',
				displayOptions: { show: { operation: ['getQuote', 'compareSnapshots'] } },
				type: 'json',
				default: '[{"url":"https://example.com/","content":"# Example\nOld text"}]',
				required: true,
				description:
					'JSON array of 1 to 250 earlier snapshots: Firecrawl rows, HTTP responses, generic URL/content rows, or genuine SML Reader responses unchanged. Headers and crawler metadata are dropped locally.',
			},
			{
				displayName: 'Current Snapshot',
				name: 'current',
				displayOptions: { show: { operation: ['getQuote', 'compareSnapshots'] } },
				type: 'json',
				default: '[{"url":"https://example.com/","content":"# Example\nNew text"}]',
				required: true,
				description:
					'JSON array of 1 to 250 later snapshots in the same shapes. Use complete sets; timestamped current observations cannot be older than the previous ones.',
			},
			{
				displayName: 'Output Mode',
				name: 'outputMode',
				displayOptions: { show: { operation: ['getQuote', 'compareSnapshots'] } },
				type: 'options',
				required: true,
				options: [
					{
						name: 'Text Delta',
						value: 'text-delta',
						description: 'Changed-only text delivery',
					},
					{
						name: 'Vector Delta',
						value: 'vector-delta',
						description:
							'Changed-only delivery shaped for re-embedding, needs an embedding profile',
					},
				],
				default: 'text-delta',
				description: 'Which changed-only delivery the server should commit to',
			},
			{
				displayName: 'Embedding Profile',
				name: 'embeddingProfile',
				type: 'string',
				default: '',
				required: true,
				displayOptions: {
					show: {
						outputMode: ['vector-delta'],
					},
				},
				description:
					'Embedding profile identifier for the vector delta, matching ^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$',
			},
			{
				displayName: 'Max EFUEL per Call',
				name: 'maxEfuel',
				type: 'number',
				required: true,
				typeOptions: {
					minValue: 0,
					numberPrecision: 6,
				},
				default: 2.5,
				description:
					'Safety ceiling checked locally before anything is sent. Tiers by the larger side: pulse up to 5 pages 0.2 EFUEL, pro up to 50 pages 1 EFUEL, bulk up to 250 pages 2.5 EFUEL (1 USDC = 100 EFUEL). A comparison above this ceiling is refused unpaid.',
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let index = 0; index < items.length; index++) {
			try {
				const operation = this.getNodeParameter('operation', index) as string;
				if (!['getQuote', 'compareSnapshots'].includes(operation)) {
					throw new NodeOperationError(this.getNode(), `Unknown CrawlDiff operation "${operation}"; nothing was paid.`);
				}
				let json: IDataObject;
				{
					const outputMode = this.getNodeParameter('outputMode', index) as OutputMode;
					const prepared = prepareRequest({
						previous: asJsonValue(this, this.getNodeParameter('previous', index), 'previous'),
						current: asJsonValue(this, this.getNodeParameter('current', index), 'current'),
						outputMode,
						embeddingProfile:
							outputMode === 'vector-delta'
								? (this.getNodeParameter('embeddingProfile', index, '') as string)
								: '',
						maxEfuel: this.getNodeParameter('maxEfuel', index) as number,
					});

					json =
						operation === 'getQuote'
							? quoteOutput(prepared, await fetchQuote(this, prepared))
							: await compareSnapshots(this, prepared);

				}
				returnData.push({ json, pairedItem: { item: index } });
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: {
							error: error instanceof Error ? error.message : String(error),
							...(error instanceof CrawlDiffError && error.status !== undefined
								? { status: error.status }
								: {}),
						},
						pairedItem: { item: index },
					});
					continue;
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: index });
			}
		}

		return [returnData];
	}
}
