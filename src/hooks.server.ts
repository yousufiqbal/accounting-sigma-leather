import { redirect } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { SESSION_COOKIE, isValidSession } from '#lib/server/auth.js';

/** Browsers ask for /favicon.ico on their own — answer it (404) instead of redirecting to login. */
const PUBLIC_PATHS = ['/login', '/favicon.ico'];

export const handle: Handle = async ({ event, resolve }) => {
	const path = event.url.pathname;
	event.locals.authed = isValidSession(event.cookies.get(SESSION_COOKIE));

	// These authenticate inside the route: cron (CRON_SECRET), storefront back-in-stock calls
	// (BACK_IN_STOCK_SECRET) and Shopify webhooks (signed URL token).
	const isCron =
		path.startsWith('/api/cron/') ||
		path.startsWith('/api/back-in-stock') ||
		path.startsWith('/api/webhooks/');

	if (!event.locals.authed && !isCron && !PUBLIC_PATHS.includes(path)) {
		if (path.startsWith('/api/')) return new Response('Unauthorized', { status: 401 });
		redirect(303, `/login?next=${encodeURIComponent(path + event.url.search)}`);
	}

	const response = await resolve(event);
	response.headers.set('X-Frame-Options', 'DENY');
	response.headers.set('Referrer-Policy', 'same-origin');
	response.headers.set('X-Content-Type-Options', 'nosniff');
	return response;
};
