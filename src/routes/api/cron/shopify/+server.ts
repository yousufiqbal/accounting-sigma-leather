import { error, json } from '@sveltejs/kit';
import { timingSafeEqual } from 'node:crypto';
import { CRON_SECRET } from '$app/env/private';
import { syncStock } from '#lib/server/shopify-sync.js';
import { checkAllWaiting } from '#lib/server/back-in-stock.js';
import type { RequestHandler } from './$types';

/** Vercel cron: recently updated orders, then variants + Shopify stock check, then back-in-stock. */
export const GET: RequestHandler = async ({ request }) => {
	const given = Buffer.from(request.headers.get('authorization') ?? '');
	const expected = Buffer.from(`Bearer ${CRON_SECRET ?? ''}`);
	if (!CRON_SECRET || given.length !== expected.length || !timingSafeEqual(given, expected))
		error(401, 'Unauthorized');
	const sync = await syncStock('recent');
	// Back-in-stock safety net, in case a webhook was missed.
	const backInStock = await checkAllWaiting().catch((e) => ({ error: String(e) }));
	return json({ ...sync, backInStock });
};

/** Vercel: syncs can take minutes. */
export const config = { maxDuration: 300 };
