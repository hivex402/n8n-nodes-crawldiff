import type {
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

/**
 * EFUEL is Script Master Labs' closed-loop prepaid credit
 * (1 USDC = 100 EFUEL, non-transferable, no redemption, no yield).
 * The key is a bearer credential for a prepaid balance — it is not a wallet
 * private key, it cannot sign blockchain transactions, and the most it can
 * ever spend is the EFUEL already loaded onto it.
 */
export class EfuelApi implements ICredentialType {
	name = 'efuelApi';

	displayName = 'EFUEL API';

	icon = { light: 'file:efuel.svg', dark: 'file:efuel.dark.svg' } as const;

	documentationUrl = 'https://scriptmasterlabs.com/pay-any-way';

	properties: INodeProperties[] = [
		{
			displayName: 'EFUEL Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description:
				'Your EFUEL prepaid credit key, sent as the X-EFUEL-KEY header when a debit hold is placed. Top up first: 1 USDC = 100 EFUEL, $1 to $100 of Base USDC per top-up at https://squeezeos-api.onrender.com/api/efuel/credits (terms: https://squeezeos-api.onrender.com/api/efuel/info). Whatever coin or chain you hold, fund EFUEL or swap it in via Pay Any Way: https://scriptmasterlabs.com/pay-any-way (machine mirror: https://squeezeos-api.onrender.com/.well-known/efuel.json). This is a prepaid balance key, never a wallet private key.',
		},
	];

	// Deliberately NO generic `authenticate`: n8n injects a "Custom API
	// Call" operation into nodes whose credential declares it, which would
	// offer raw authenticated calls around this node's verified-quote,
	// bound-hold and hash checks. The node sends X-EFUEL-KEY itself, only to
	// the pinned EFUEL debit endpoint; the test below sets it explicitly.

	// A real authenticated test: the balance endpoint requires X-EFUEL-KEY.
	// Verified live 2026-12-16: a missing or invalid key still returns
	// HTTP 200 with {status:"alternative", reason_code:
	// "EFUEL_API_KEY_REQUIRED", charged:false}, so status alone would call
	// every key valid. The body rules below fail the test on that shape.
	test: ICredentialTestRequest = {
		request: {
			baseURL: 'https://squeezeos-api.onrender.com',
			url: '/api/efuel/balance',
			method: 'GET',
			headers: { 'X-EFUEL-KEY': '={{$credentials.apiKey}}' },
		},
		rules: [
			{
				type: 'responseSuccessBody',
				properties: {
					key: 'reason_code',
					value: 'EFUEL_API_KEY_REQUIRED',
					message:
						'The EFUEL key was not accepted. Check the key, or fund EFUEL via Pay Any Way: https://scriptmasterlabs.com/pay-any-way',
				},
			},
			{
				type: 'responseSuccessBody',
				properties: {
					key: 'status',
					value: 'alternative',
					message:
						'The EFUEL key was not accepted. Check the key, or fund EFUEL via Pay Any Way: https://scriptmasterlabs.com/pay-any-way',
				},
			},
		],
	};
}
