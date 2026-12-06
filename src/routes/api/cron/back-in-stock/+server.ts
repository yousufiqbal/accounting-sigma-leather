import { error, json } from '@sveltejs/kit';
import { timingSafeEqual } from 'node:crypto';
import { CRON_SECRET } from '$app/env/private';
import { checkAllWaiting } from '#lib/server/back-in-stock.js';
import type { RequestHandler } from './$types';

/**
 * Every 2 hours (GitHub Actions, .github/workflows/back-in-stock.yml): email everyone waiting on a
 * variant that is in stock again. One email per person, all their items in it.
 */
export const GET: RequestHandler = async ({ request }) => {
	const given = Buffer.from(request.headers.get('authorization') ?? '');
	const expected = Buffer.from(`Bearer ${CRON_SECRET ?? ''}`);
	if (!CRON_SECRET || given.length !== expected.length || !timingSafeEqual(given, expected))
		error(401, 'Unauthorized');
	return json(await checkAllWaiting());
};

export const config = { maxDuration: 300 };
