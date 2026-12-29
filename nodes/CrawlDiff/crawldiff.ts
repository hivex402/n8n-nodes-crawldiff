import { createHash } from 'crypto';

/**
 * Pure CrawlDiff protocol logic. No n8n imports, no network, no environment
 * or filesystem access, so every money-safety rule can be unit-tested alone.
 *
 * Authority for the constants below (checked live 2026-12-16):
 * - Contract: https://mcp-x402.onrender.com/v1/crawldiff/contract
 * - OpenAPI:  https://mcp-x402.onrender.com/openapi.json  (/v1/crawldiff/diff)
 * - Buyer preflight: https://mcp-x402.onrender.com/v1/crawldiff/buyer-preflight.mjs
 * - EFUEL info: https://squeezeos-api.onrender.com/api/efuel/info
 */

export const CRAWLDIFF_URL = 'https://mcp-x402.onrender.com/v1/crawldiff/diff';
export const EFUEL_DEBIT_URL = 'https://squeezeos-api.onrender.com/api/efuel/debit';

/**
 * Pay Any Way — the whole SML acceptance map (direct x402, EFUEL, SwapGate,
 * per-door EURC/Arc/402Proof rails, cards at the human stores), verified
 * live 2026-12-16. Every payment error points here, because a balance or
 * rail problem is a routing problem, not a dead end. Door-specific truth
 * still rules: the CrawlDiff challenge checked 2026-12-16 lists Base USDC
 * direct plus the EFUEL debit hold this node uses; other rails are per-door
 * on the doors that list them.
 */
export const PAY_ANY_WAY_URL = 'https://scriptmasterlabs.com/pay-any-way';
export const PAYMENT_HELP = `Fund EFUEL, or swap any coin or chain in, via Pay Any Way: ${PAY_ANY_WAY_URL}`;

export const MAX_RAW_BYTES = 2 * 1024 * 1024; // 2 MiB raw UTF-8 JSON
export const MAX_PER_SIDE = 250;

/** Base mainnet, USDC, and the payee published in the OpenAPI x-payment-info. */
export const EXPECTED_NETWORK = 'eip155:8453';
export const EXPECTED_ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const EXPECTED_PAY_TO = '0x5bbd32e0478e49a7540ef2d760e0b0f9aa6328b2';

export type OutputMode = 'text-delta' | 'vector-delta';

export interface Tier {
	id: 'pulse' | 'pro' | 'bulk';
	maxPerSide: number;
	/** Decimal USDC price, as published. */
	priceUsdc: string;
	/** Atomic USDC (6 decimals), as published in the x402 challenge. */
	amountAtomic: string;
	/** EFUEL debit amount: 1 USDC = 100 EFUEL, 6 decimal places. */
	amountEfuel: string;
}

export const TIERS: readonly Tier[] = [
	{ id: 'pulse', maxPerSide: 5, priceUsdc: '0.002', amountAtomic: '2000', amountEfuel: '0.200000' },
	{ id: 'pro', maxPerSide: 50, priceUsdc: '0.010', amountAtomic: '10000', amountEfuel: '1.000000' },
	{
		id: 'bulk',
		maxPerSide: 250,
		priceUsdc: '0.025',
		amountAtomic: '25000',
		amountEfuel: '2.500000',
	},
];

export class CrawlDiffError extends Error {
	readonly status?: number;
	readonly detail?: unknown;

	constructor(message: string, status?: number, detail?: unknown) {
		super(message);
		this.name = 'CrawlDiffError';
		this.status = status;
		this.detail = detail;
	}
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sha256Hex(input: string): string {
	return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** Tier is selected by the larger snapshot side. */
export function selectTier(previousCount: number, currentCount: number): Tier {
	const larger = Math.max(previousCount, currentCount);
	const tier = TIERS.find((candidate) => larger <= candidate.maxPerSide);
	if (!tier) {
		throw new CrawlDiffError(
			`Snapshot side of ${larger} observations exceeds the CrawlDiff limit of ${MAX_PER_SIDE} per side. Nothing was sent and nothing was paid.`,
		);
	}
	return tier;
}

/** Parse a 6-decimal EFUEL string into integer micro-EFUEL, exactly. */
export function efuelToMicro(amount: string): number {
	const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(amount.trim());
	if (!match) throw new CrawlDiffError(`Not a valid EFUEL amount: ${JSON.stringify(amount)}`);
	return Number(match[1]) * 1_000_000 + Number((match[2] ?? '').padEnd(6, '0') || '0');
}

/**
 * Fail closed before any network call if the selected tier costs more than
 * the caller's ceiling. The ceiling is a safety rail, never a price source.
 */
export function assertWithinCeiling(tier: Tier, maxEfuel: number): void {
	if (!Number.isFinite(maxEfuel) || maxEfuel <= 0) {
		throw new CrawlDiffError(
			'Max EFUEL per call must be a positive number. Nothing was sent and nothing was paid.',
		);
	}
	if (efuelToMicro(tier.amountEfuel) > Math.round(maxEfuel * 1_000_000)) {
		throw new CrawlDiffError(
			`This comparison needs the ${tier.id} tier at ${tier.amountEfuel} EFUEL, above your ceiling of ${maxEfuel} EFUEL. Raise the ceiling or send fewer pages. Nothing was paid. ${PAYMENT_HELP}`,
		);
	}
}

const OBSERVATION_HELP =
	'Send either a genuine, complete SML URL to Markdown Reader response unchanged, or a buyer-supplied snapshot with a public http(s) URL and non-empty markdown, text or HTML content (Firecrawl, HTTP Request and generic {url, content} shapes are mapped locally). CrawlDiff does not scrape pages itself and never fetches snapshot URLs.';

function firstString(...values: unknown[]): string | undefined {
	return values.find((v): v is string => typeof v === 'string' && v.length > 0);
}

function canonicalSnapshotUrl(value: string, where: string): string {
	let url: URL | undefined;
	try {
		url = new URL(value);
	} catch {
		url = undefined;
	}
	if (!url) {
		throw new CrawlDiffError(`${where} has no valid snapshot URL. ${OBSERVATION_HELP} Nothing was paid.`);
	}
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || value.length > 8192) {
		throw new CrawlDiffError(
			`${where} URL must be http(s), at most 8192 characters, and carry no credentials. Nothing was paid.`,
		);
	}
	url.hash = '';
	return url.href;
}

/**
 * Map a buyer-supplied crawler row to the one canonical wire shape.
 * Only URL, content, type, an optional timestamp and an untrusted source
 * label cross the wire: headers, cookies and crawler metadata are dropped,
 * so workflow secrets cannot ride along. SML did not fetch this content and
 * the shape says so; the server must label it buyer-supplied, unverified.
 */
export function normalizeBuyerSnapshot(value: JsonObject, side: string, index: number): JsonObject {
	const where = `${side}[${index}]`;
	// Firecrawl scrape wrapper: { success, data: { markdown, metadata } }.
	const row =
		isObject(value.data) && value.markdown === undefined && value.content === undefined
			? (value.data as JsonObject)
			: value;
	if (value.success === false || row.success === false || row.error) {
		throw new CrawlDiffError(`${where} is a failed crawler observation. Nothing was paid.`);
	}
	const metadata = isObject(row.metadata) ? row.metadata : {};
	const status = [row.statusCode, metadata.statusCode, typeof row.status === 'number' ? row.status : undefined].find(
		(v) => typeof v === 'number',
	) as number | undefined;
	if (status !== undefined && (status < 200 || status >= 300)) {
		throw new CrawlDiffError(`${where} crawler status ${status} is not a successful observation. Nothing was paid.`);
	}
	const rawUrl = firstString(
		row.url, row.source_url, row.sourceURL, row.loadedUrl,
		metadata.sourceURL, metadata.url, metadata.loadedUrl,
		isObject(row.request) ? row.request.url : undefined,
	);
	if (!rawUrl) throw new CrawlDiffError(`${where} has no URL identity. ${OBSERVATION_HELP} Nothing was paid.`);
	const fields: Array<[string, unknown]> = [
		['markdown', row.markdown], ['content', row.content], ['text', row.text],
		['body', row.body], ['html', row.html], ['rawHtml', row.rawHtml],
		['data', typeof row.data === 'string' ? row.data : undefined],
	];
	const found = fields.find(([, v]) => typeof v === 'string' && v.trim().length > 0);
	if (!found) throw new CrawlDiffError(`${where} has no non-empty content. ${OBSERVATION_HELP} Nothing was paid.`);
	const [field, content] = found as [string, string];
	const explicit = firstString(row.content_type, row.contentType, row.format)?.toLowerCase();
	const headers = isObject(row.headers) ? row.headers : {};
	const headerType = firstString(headers['content-type'], headers['Content-Type'])?.toLowerCase() ?? '';
	const contentType =
		explicit === 'markdown' || explicit === 'text' || explicit === 'html'
			? explicit
			: field === 'markdown'
				? 'markdown'
				: field === 'html' || field === 'rawHtml' || headerType.includes('html') || /^\s*(<!doctype html|<html[\s>])/i.test(content)
					? 'html'
					: 'text';
	const digest = sha256Hex(content);
	const claimed = firstString(row.content_sha256, row.sha256);
	if (claimed && claimed.toLowerCase() !== digest) {
		throw new CrawlDiffError(`${where} content does not match its supplied SHA-256. Nothing was paid.`);
	}
	const label = firstString(row.source_label, row.source, row.crawler);
	const out: JsonObject = {
		kind: 'buyer-supplied',
		source_label:
			label && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(label)
				? label
				: metadata.sourceURL
					? 'firecrawl-shape'
					: field === 'body' || row.statusCode !== undefined
						? 'http-shape'
						: 'generic',
		url: canonicalSnapshotUrl(rawUrl, where),
		content,
		content_type: contentType,
		content_sha256: digest,
	};
	const retrieved = firstString(row.retrieved_at, row.retrievedAt, row.captured_at, row.fetched_at, metadata.retrieved_at);
	if (retrieved) {
		if (Number.isNaN(Date.parse(retrieved)) || /[\r\n]/.test(retrieved)) {
			throw new CrawlDiffError(`${where} retrieved_at is not a valid date-time. Nothing was paid.`);
		}
		out.retrieved_at = retrieved;
	}
	return out;
}

/**
 * Validate one observation. Anything claiming to be an SML Reader response
 * is held to the full published Reader contract, unchanged; everything else
 * is mapped as buyer-supplied. This is a local preflight so an invalid set
 * never reaches a payment step; the server re-validates everything.
 */
export function validateObservation(value: unknown, side: string, index: number): JsonObject {
	const where = `${side}[${index}]`;
	if (!isObject(value)) {
		throw new CrawlDiffError(`${where} is not a snapshot object. ${OBSERVATION_HELP}`);
	}
	if (value.product === undefined && value.technical_service === undefined) {
		return normalizeBuyerSnapshot(value, side, index);
	}
	const problems: string[] = [];
	if (value.status !== 'ready') problems.push('status must be "ready"');
	if (value.product !== 'URL to Markdown API')
		problems.push('product must be "URL to Markdown API"');
	if (value.technical_service !== 'SML URL to Markdown API') {
		problems.push('technical_service must be "SML URL to Markdown API"');
	}
	if (typeof value.source_url !== 'string' || !/^https:\/\//.test(value.source_url)) {
		problems.push('source_url must be an https URL');
	}
	if (typeof value.markdown !== 'string' || value.markdown.length === 0) {
		problems.push('markdown must be a non-empty string');
	}
	const metadata = value.metadata;
	if (
		!isObject(metadata) ||
		typeof metadata.retrieved_at !== 'string' ||
		Number.isNaN(Date.parse(metadata.retrieved_at))
	) {
		problems.push('metadata.retrieved_at must be a date-time string');
	}
	if (value.demo === true) problems.push('demo observations are not accepted');
	if (value.charged === false)
		problems.push('uncharged (charged=false) observations are not accepted');
	if (problems.length > 0) {
		throw new CrawlDiffError(
			`${where} is not a valid SML Reader observation: ${problems.join('; ')}. ${OBSERVATION_HELP} Nothing was paid.`,
		);
	}
	return value;
}

export function validateSide(value: unknown, side: 'previous' | 'current'): JsonObject[] {
	if (!Array.isArray(value)) {
		throw new CrawlDiffError(
			`The ${side} snapshot must be a JSON array of snapshot objects. ${OBSERVATION_HELP}`,
		);
	}
	if (value.length < 1 || value.length > MAX_PER_SIDE) {
		throw new CrawlDiffError(
			`The ${side} snapshot has ${value.length} observations; CrawlDiff accepts 1 to ${MAX_PER_SIDE} per side. Nothing was paid.`,
		);
	}
	const rows = value.map((observation, index) => validateObservation(observation, side, index));
	const seen = new Set<string>();
	for (const row of rows) {
		const url = canonicalSnapshotUrl(String(row.url ?? row.source_url), side);
		if (seen.has(url)) throw new CrawlDiffError(`The ${side} snapshot repeats ${url}. Nothing was paid.`);
		seen.add(url);
	}
	return rows;
}

const EMBEDDING_PROFILE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

export interface PreparedRequest {
	/** Exact raw JSON bytes (as a UTF-8 string) sent unpaid, then resent unchanged. */
	raw: string;
	requestSha256: string;
	/** Request-bound resource URL, matching the published buyer preflight. */
	url: string;
	tier: Tier;
	previousCount: number;
	currentCount: number;
	outputMode: OutputMode;
}

/**
 * Build and fully validate the exact request bytes. The same string is used
 * for the unpaid quote and the paid resubmission — never re-serialised.
 */
export function prepareRequest(input: {
	previous: unknown;
	current: unknown;
	outputMode?: OutputMode;
	embeddingProfile?: string;
	maxEfuel: number;
}): PreparedRequest {
	const previous = validateSide(input.previous, 'previous');
	const current = validateSide(input.current, 'current');
	const outputMode: OutputMode = input.outputMode ?? 'text-delta';
	if (outputMode !== 'text-delta' && outputMode !== 'vector-delta') {
		throw new CrawlDiffError(`Unknown output mode: ${JSON.stringify(outputMode)}`);
	}

	const body: JsonObject = { previous, current, outputMode };
	if (outputMode === 'vector-delta') {
		const profile = (input.embeddingProfile ?? '').trim();
		if (!EMBEDDING_PROFILE.test(profile)) {
			throw new CrawlDiffError(
				'Vector delta needs an embedding profile matching ^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$. Nothing was paid.',
			);
		}
		body.embeddingProfile = profile;
	} else if ((input.embeddingProfile ?? '').trim() !== '') {
		throw new CrawlDiffError(
			'An embedding profile is only allowed with the vector-delta output mode. Nothing was paid.',
		);
	}

	const tier = selectTier(previous.length, current.length);
	assertWithinCeiling(tier, input.maxEfuel);

	const raw = JSON.stringify(body);
	const bytes = Buffer.byteLength(raw, 'utf8');
	if (bytes > MAX_RAW_BYTES) {
		throw new CrawlDiffError(
			`The raw JSON request is ${bytes} bytes, over the 2 MiB (${MAX_RAW_BYTES} byte) CrawlDiff limit. Split the snapshots into smaller comparisons. Nothing was paid.`,
		);
	}
	const requestSha256 = sha256Hex(raw);
	return {
		raw,
		requestSha256,
		url: `${CRAWLDIFF_URL}?sha256=${requestSha256}`,
		tier,
		previousCount: previous.length,
		currentCount: current.length,
		outputMode,
	};
}

function equalIgnoreCase(a: unknown, b: string): boolean {
	return typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
}

export interface Quote {
	tier: Tier;
	requestSha256: string;
	deliverySha256: string;
	amountAtomic: string;
	amountEfuel: string;
	network: string;
	asset: string;
	payTo: string;
	efuelEligible: true;
	/** The untouched 402 challenge, for the quote operation's output. */
	challenge: JsonObject;
}

function findEfuelOption(body: JsonObject): JsonObject | undefined {
	const extensions = isObject(body.extensions) ? body.extensions : {};
	const containers: unknown[] = [
		body.payment_options,
		extensions.payment_options,
		extensions.sml_payment_options,
	];
	for (const container of containers) {
		if (isObject(container) && isObject(container.efuel)) return container.efuel;
	}
	return undefined;
}

/**
 * Validate a fresh HTTP 402 challenge against everything known in advance:
 * single tier, exact atomic amount for that tier, network, asset, published
 * payee, request binding, delivery commitment and EFUEL eligibility.
 * Any mismatch throws — the node never pays a challenge it cannot verify.
 */
export function validateChallenge(body: unknown, prepared: PreparedRequest): Quote {
	const refuse = (reason: string): never => {
		throw new CrawlDiffError(
			`Refusing to pay: the CrawlDiff 402 challenge ${reason}. No EFUEL debit was created. If Script Master Labs has rotated its published payment terms, this node needs an update before it will pay again. ${PAYMENT_HELP}`,
			402,
			body,
		);
	};
	if (!isObject(body)) refuse('was not a JSON object');
	const challenge = body as JsonObject;
	if (challenge.x402Version !== 2) refuse('is not x402 version 2');

	const resource = isObject(challenge.resource) ? challenge.resource : {};
	if (resource.url !== prepared.url) refuse('is bound to a different resource URL');

	if (!Array.isArray(challenge.accepts) || challenge.accepts.length !== 1) {
		refuse(
			'does not offer exactly one tier (an empty probe lists all tiers and must never be paid)',
		);
	}
	const accepted = (challenge.accepts as unknown[])[0];
	if (!isObject(accepted)) refuse('has a malformed payment requirement');
	const requirement = accepted as JsonObject;
	if (requirement.scheme !== 'exact') refuse('does not use the exact scheme');
	if (requirement.network !== EXPECTED_NETWORK) {
		refuse(`is on network ${JSON.stringify(requirement.network)}, not Base (${EXPECTED_NETWORK})`);
	}
	if (!equalIgnoreCase(requirement.asset, EXPECTED_ASSET)) refuse('does not ask for Base USDC');
	if (!equalIgnoreCase(requirement.payTo, EXPECTED_PAY_TO)) {
		refuse('names a payee other than the one published in the CrawlDiff OpenAPI');
	}
	if (requirement.amount !== prepared.tier.amountAtomic) {
		refuse(
			`asks for ${JSON.stringify(requirement.amount)} atomic USDC, not the ${prepared.tier.id} tier price of ${prepared.tier.amountAtomic}`,
		);
	}

	const extensions = isObject(challenge.extensions) ? challenge.extensions : {};
	const binding = isObject(extensions.sml_request_binding) ? extensions.sml_request_binding : {};
	if (binding.request_sha256 !== prepared.requestSha256) {
		refuse('is not bound to the exact request bytes that were sent');
	}
	const commitment = isObject(extensions.sml_delivery_commitment)
		? extensions.sml_delivery_commitment
		: {};
	const deliverySha256 = commitment.delivery_sha256;
	if (typeof deliverySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(deliverySha256)) {
		refuse('carries no delivery commitment hash');
	}

	if (binding.custom_client_required !== true) {
		refuse('does not require the request-bound custom client');
	}
	const efuel = findEfuelOption(challenge);
	if (efuel && efuel.debit_endpoint !== undefined && efuel.debit_endpoint !== EFUEL_DEBIT_URL) {
		refuse('points EFUEL debits at an endpoint other than the published ledger');
	}
	if (efuel && efuel.service !== undefined && efuel.service !== 'crawldiff') {
		refuse('names an EFUEL service other than crawldiff');
	}
	if (!efuel || efuel.eligible !== true) refuse('does not mark EFUEL payment as eligible');
	// If the challenge states an EFUEL amount under any known field name, it
	// must equal the published tier price exactly.
	for (const field of ['amount_efuel', 'amount', 'efuel_amount', 'debit_amount']) {
		const stated = (efuel as JsonObject)[field];
		if (stated !== undefined) {
			let micro: number;
			try {
				micro = efuelToMicro(String(stated));
			} catch {
				refuse(`states an unreadable EFUEL amount (${field})`);
			}
			if (micro! !== efuelToMicro(prepared.tier.amountEfuel)) {
				refuse(
					`states an EFUEL amount of ${JSON.stringify(stated)}, not the ${prepared.tier.id} tier price of ${prepared.tier.amountEfuel}`,
				);
			}
		}
	}

	return {
		tier: prepared.tier,
		requestSha256: prepared.requestSha256,
		deliverySha256: deliverySha256 as string,
		amountAtomic: prepared.tier.amountAtomic,
		amountEfuel: prepared.tier.amountEfuel,
		network: EXPECTED_NETWORK,
		asset: EXPECTED_ASSET,
		payTo: EXPECTED_PAY_TO,
		efuelEligible: true,
		challenge,
	};
}

/**
 * Deterministic idempotency key: replaying the exact same request bytes for
 * the exact same committed delivery reuses the same EFUEL hold instead of
 * placing a second one. A genuinely new comparison has different bytes
 * (timestamps or content move), so it gets a new key.
 */
export function idempotencyKey(quote: Pick<Quote, 'requestSha256' | 'deliverySha256'>): string {
	return sha256Hex(`crawldiff:${quote.requestSha256}:${quote.deliverySha256}`);
}

export function debitRequestBody(quote: Quote): JsonObject {
	return {
		service: 'crawldiff',
		amount_efuel: quote.amountEfuel,
		request_sha256: quote.requestSha256,
		delivery_sha256: quote.deliverySha256,
		idempotency_key: idempotencyKey(quote),
	};
}

/**
 * Read the debit id out of an EFUEL debit response. The recorded live shape
 * nests it as debit.debit_id; top-level debit_id and id are accepted as
 * fallbacks so a harmless shape change does not strand a placed hold.
 */
export function extractDebitId(body: unknown): string {
	if (isObject(body)) {
		const nested = isObject(body.debit) ? body.debit.debit_id : undefined;
		for (const candidate of [nested, body.debit_id, body.id]) {
			if (typeof candidate === 'string' && candidate.length > 0) return candidate;
		}
	}
	throw new CrawlDiffError(
		'The EFUEL debit response carried no debit id (looked for debit.debit_id, debit_id, then id). A hold may exist; do not retry with changed bytes — check the EFUEL ledger before paying again. ' +
			PAYMENT_HELP,
		undefined,
		body,
	);
}

export interface VerifiedDelivery {
	delivery: JsonObject;
	deliverySha256: string;
	receipt: JsonObject;
}

/**
 * Verify a 200 delivery before parsing it: schema, SHA-256 of the exact
 * delivery string against both the quoted commitment and the returned hash,
 * and the receipt's request binding. Mirrors the published buyer preflight.
 */
export function verifyDelivery(body: unknown, quote: Quote): VerifiedDelivery {
	const refuse = (reason: string): never => {
		throw new CrawlDiffError(
			`CrawlDiff delivery rejected: ${reason}. Do not authorise another payment for this request; reconcile the same exact request and debit first.`,
			200,
			body,
		);
	};
	if (!isObject(body)) refuse('the response was not a JSON object');
	const response = body as JsonObject;
	if (response.schema !== 'sml.crawldiff.public.v1') refuse('unexpected response schema');
	if (typeof response.delivery !== 'string') refuse('delivery is not a string');
	const deliveryString = response.delivery as string;
	if (sha256Hex(deliveryString) !== quote.deliverySha256) {
		refuse('the delivery bytes do not hash to the commitment quoted in the 402');
	}
	if (response.delivery_sha256 !== quote.deliverySha256) {
		refuse('the returned delivery_sha256 differs from the quoted commitment');
	}
	const receipt = isObject(response.receipt) ? response.receipt : {};
	if (receipt.request_sha256 !== quote.requestSha256) {
		refuse('the receipt is not bound to this request');
	}

	let delivery: unknown;
	try {
		delivery = JSON.parse(deliveryString);
	} catch {
		refuse('the hash-verified delivery is not valid JSON');
	}
	if (!isObject(delivery)) refuse('the delivery is not a JSON object');
	const parsed = delivery as JsonObject;
	if (
		parsed.schema !== 'sml.crawldiff.accepted-result.v1' ||
		parsed.status !== 'ready' ||
		parsed.requestSha256 !== quote.requestSha256
	) {
		refuse('the delivery schema, status or request binding is wrong');
	}
	return { delivery: parsed, deliverySha256: quote.deliverySha256, receipt };
}

/**
 * The EFUEL ledger can answer HTTP 200 with an error body (verified live
 * 2026-12-16: a missing or invalid key returns 200
 * {status:"alternative", reason_code:"EFUEL_API_KEY_REQUIRED",
 * charged:false}). A 200 is therefore never proof of a hold: any
 * reason_code, error, or alternative/rejected status is a refusal, and
 * charged:false means no hold exists to reconcile.
 */
export function assertDebitAccepted(body: unknown, status: number): void {
	if (!isObject(body)) return;
	const reason = typeof body.reason_code === 'string' ? body.reason_code : undefined;
	const state = typeof body.status === 'string' ? body.status : undefined;
	if (reason || state === 'alternative' || state === 'rejected' || typeof body.error === 'string') {
		const detail = reason ?? (typeof body.error === 'string' ? body.error : state);
		throw new CrawlDiffError(
			`EFUEL debit was refused (${detail}, HTTP ${status}). No debit hold was created and nothing was charged. Check the EFUEL key and balance, then retry. ${PAYMENT_HELP}`,
			status,
			body,
		);
	}
}

/** Plain-language receipt from the hash-verified delivery, when present. */
export function summarizeDelivery(delivery: JsonObject): JsonObject | undefined {
	const result = isObject(delivery.result) ? delivery.result : undefined;
	const inner = result && isObject(result.result) ? result.result : result;
	const summary = inner && isObject(inner.summary) ? inner.summary : undefined;
	if (!summary || typeof summary.changed !== 'number') return undefined;
	const full = typeof summary.fullContentBytes === 'number' ? summary.fullContentBytes : undefined;
	const sent = typeof summary.newContentBytes === 'number' ? summary.newContentBytes : undefined;
	const ops = inner && Array.isArray(inner.ops) ? inner.ops : [];
	return {
		pagesChanged: summary.changed,
		pagesObserved: summary.observed,
		pagesUnchanged: inner && Array.isArray(inner.unchanged) ? inner.unchanged.length : undefined,
		changedUrls: ops.map((o) => (isObject(o) ? o.url : undefined)).filter(Boolean),
		fullContentBytes: full,
		changedContentBytes: sent,
		bytesYouDoNotReprocess: full !== undefined && sent !== undefined ? full - sent : undefined,
		measuredThisCall:
			full && sent !== undefined
				? `Changed content is ${((sent / full) * 100).toFixed(2)}% of the full snapshot bytes in this call. Measured bytes, not a promised cost saving.`
				: undefined,
	};
}

const STATUS_MEANING: Record<number, string> = {
	202: 'Settlement is pending reconciliation. Retry the same exact request later; never pay again for it.',
	400: 'Invalid JSON, input, request hash, compression or payment binding.',
	401: 'The EFUEL key was not accepted. Check the credential; no debit was created.',
	403: 'The EFUEL key is not allowed to do this. No debit was created.',
	404: 'EFUEL debit not found.',
	409: 'Reservation, debit or authorisation state conflict. Reconcile the same exact request; do not pay again blindly.',
	413: 'Request over 2 MiB or response over 4 MiB.',
	422: 'Invalid observations, snapshot limit, page count, debit binding or payer readiness (for example an EFUEL balance below the tier price).',
	429: 'Validation is busy. Wait and retry the same exact request.',
	503: 'Service, storage, ledger or facilitator unavailable. Retry the same exact request later.',
};

const PAYMENT_STATUSES = [401, 402, 403, 404, 409, 422];

/** Map an unexpected HTTP status to one honest, actionable error. */
export function httpError(step: string, status: number, body: unknown): CrawlDiffError {
	const meaning = STATUS_MEANING[status] ?? 'Unexpected response.';
	const serverMessage =
		isObject(body) && typeof (body as JsonObject).error === 'string'
			? ` Server said: ${(body as JsonObject).error as string}`
			: isObject(body) && typeof (body as JsonObject).message === 'string'
				? ` Server said: ${(body as JsonObject).message as string}`
				: '';
	const help =
		PAYMENT_STATUSES.includes(status) || step.includes('EFUEL') ? ` ${PAYMENT_HELP}` : '';
	return new CrawlDiffError(
		`${step} failed with HTTP ${status}. ${meaning}${serverMessage}${help}`,
		status,
		body,
	);
}

/** Parse a JSON response body that may already be an object or a string. */
export function parseJsonBody(body: unknown, step: string, status: number): unknown {
	if (typeof body !== 'string') return body;
	if (body.trim() === '') return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		parsed = undefined; // JSON text never parses to undefined
	}
	if (parsed === undefined) {
		throw new CrawlDiffError(
			`${step} returned HTTP ${status} with a body that is not JSON.`,
			status,
		);
	}
	return parsed;
}

