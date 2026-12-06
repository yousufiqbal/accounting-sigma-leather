import { error, json } from '@sveltejs/kit';
import { storefrontAuthorized, subscribe } from '#lib/server/back-in-stock.js';
import type { RequestHandler } from './$types';

/** Storefront "Email me when available" sign-up. Auth: Bearer BACK_IN_STOCK_SECRET. */
export const POST: RequestHandler = async ({ request }) => {
	if (!storefrontAuthorized(request)) error(401, 'Unauthorized');
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body) error(400, 'Bad request');
	const result = await subscribe({
		email: String(body.email ?? ''),
		variantId: String(body.variantId ?? ''),
		marketingConsent: body.marketingConsent === true,
		consentText: typeof body.consentText === 'string' ? body.consentText : undefined
	});
	if (!result.ok) return json({ error: result.error }, { status: result.status });
	return json(result);
};
