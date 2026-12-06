import { error, json } from '@sveltejs/kit';
import {
	notifyVariant,
	variantForInventoryItem,
	webhookAuthorized
} from '#lib/server/back-in-stock.js';
import type { RequestHandler } from './$types';

/**
 * Shopify webhooks: variants/in_stock (variant payload) and inventory_levels/update
 * ({ inventory_item_id, available, … }). Emails go out right away; notifyVariant re-reads stock
 * from Shopify and claims rows atomically, so retries and duplicate topics never double-send.
 */
export const POST: RequestHandler = async ({ request, url }) => {
	const raw = await request.text();
	if (!webhookAuthorized(url, request, raw)) error(401, 'Unauthorized');

	let payload: Record<string, unknown>;
	try {
		payload = JSON.parse(raw);
	} catch {
		error(400, 'Bad JSON');
	}

	const topic = request.headers.get('x-shopify-topic') ?? '';
	let variantId: string | null = null;
	if (topic === 'inventory_levels/update' || 'inventory_item_id' in payload) {
		if (typeof payload.available === 'number' && payload.available <= 0)
			return json({ skipped: 'no stock' });
		const item = String(payload.inventory_item_id ?? '');
		if (item) variantId = await variantForInventoryItem(item);
	} else {
		const gid = String(payload.admin_graphql_api_id ?? payload.id ?? '');
		variantId = gid.slice(gid.lastIndexOf('/') + 1) || null;
	}
	if (!variantId) return json({ skipped: 'no variant' });

	try {
		return json(await notifyVariant(variantId));
	} catch (e) {
		console.error('back-in-stock webhook', topic, e);
		// 500 → Shopify retries later; already-claimed rows are not sent twice.
		error(500, 'Failed');
	}
};

export const config = { maxDuration: 60 };
