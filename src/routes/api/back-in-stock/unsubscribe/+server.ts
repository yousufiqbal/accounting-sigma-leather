import { error, json } from '@sveltejs/kit';
import { storefrontAuthorized, unsubscribe } from '#lib/server/back-in-stock.js';
import type { RequestHandler } from './$types';

/** Storefront unsubscribe page → here. Auth: Bearer BACK_IN_STOCK_SECRET. */
export const POST: RequestHandler = async ({ request }) => {
	if (!storefrontAuthorized(request)) error(401, 'Unauthorized');
	const body = (await request.json().catch(() => null)) as { token?: unknown } | null;
	const ok = await unsubscribe(String(body?.token ?? ''));
	return json({ ok }, { status: ok ? 200 : 404 });
};
