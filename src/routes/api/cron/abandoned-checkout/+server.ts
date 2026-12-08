import { error, json } from '@sveltejs/kit';
import { timingSafeEqual } from 'node:crypto';
import { CRON_SECRET } from '$app/env/private';
import { expireStale, sendReminders } from '#lib/server/abandoned-checkout.js';
import type { RequestHandler } from './$types';

/** Every 2 hours (GitHub Actions, .github/workflows/back-in-stock.yml): one reminder per abandoned checkout, then week-old ones expire. */
export const GET: RequestHandler = async ({ request }) => {
	const given = Buffer.from(request.headers.get('authorization') ?? '');
	const expected = Buffer.from(`Bearer ${CRON_SECRET ?? ''}`);
	if (!CRON_SECRET || given.length !== expected.length || !timingSafeEqual(given, expected))
		error(401, 'Unauthorized');
	const expired = await expireStale();
	return json({ ...(await sendReminders()), expired });
};

export const config = { maxDuration: 300 };
