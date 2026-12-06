import { error, json } from '@sveltejs/kit';
import { receive, storefrontAuthorized } from '#lib/server/abandoned-checkout.js';
import type { RequestHandler } from './$types';

/** Storefront /checkout: contact typed (`update`) or order placed (`complete`). Auth: Bearer BACK_IN_STOCK_SECRET. */
export const POST: RequestHandler = async ({ request }) => {
	if (!storefrontAuthorized(request)) error(401, 'Unauthorized');
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body) error(400, 'Bad request');
	const result = await receive(body);
	return json(result, { status: result.ok ? 200 : 400 });
};
