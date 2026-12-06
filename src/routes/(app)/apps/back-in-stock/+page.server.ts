import { fail } from '@sveltejs/kit';
import { desc, eq, inArray, sql } from 'drizzle-orm';
import { db, schema } from '#lib/server/db/index.js';
import { checkAllWaiting, sendVariant, variantsInfo } from '#lib/server/back-in-stock.js';
import { BACK_IN_STOCK_SECRET, CRON_SECRET, RESEND_API_KEY } from '$app/env/private';
import type { Actions, PageServerLoad } from './$types';

const t = schema.backInStockRequests;

export const load: PageServerLoad = async () => {
	const [byVariant, history, totals] = await Promise.all([
		db
			.select({
				variantId: t.variantId,
				productTitle: sql<string>`max(${t.productTitle})`,
				variantTitle: sql<string | null>`max(${t.variantTitle})`,
				handle: sql<string>`max(${t.productHandle})`,
				imageUrl: sql<string | null>`max(${t.imageUrl})`,
				waiting: sql<number>`sum(case when ${t.status} in ('waiting','sending') then 1 else 0 end)`,
				failed: sql<number>`sum(case when ${t.status} = 'failed' then 1 else 0 end)`,
				notified: sql<number>`sum(case when ${t.status} = 'notified' then 1 else 0 end)`,
				first: sql<string>`min(${t.createdAt})`
			})
			.from(t)
			.where(inArray(t.status, ['waiting', 'sending', 'failed']))
			.groupBy(t.variantId)
			.orderBy(sql`3 desc`),
		db.select().from(t).orderBy(desc(t.createdAt)).limit(100),
		db
			.select({
				status: t.status,
				n: sql<number>`count(*)`,
				consented: sql<number>`sum(${t.marketingConsent})`
			})
			.from(t)
			.groupBy(t.status)
	]);

	// Live Shopify stock for the variants people are waiting on.
	const stock = new Map<string, number>();
	let stockError: string | null = null;
	try {
		for (const v of await variantsInfo(byVariant.map((r) => r.variantId)))
			stock.set(v.variantId, v.available);
	} catch (e) {
		stockError = e instanceof Error ? e.message : String(e);
	}

	const count = (s: string) => totals.find((r) => r.status === s)?.n ?? 0;
	return {
		variants: byVariant
			.map((r) => ({ ...r, stock: stock.get(r.variantId) ?? null }))
			.sort((a, b) => b.waiting + b.failed - (a.waiting + a.failed)),
		history,
		totals: {
			waiting: count('waiting') + count('sending'),
			notified: count('notified'),
			failed: count('failed'),
			unsubscribed: count('unsubscribed'),
			consented: totals.reduce((s, r) => s + (r.consented ?? 0), 0)
		},
		setup: {
			resend: !!RESEND_API_KEY,
			secret: !!BACK_IN_STOCK_SECRET,
			cron: !!CRON_SECRET
		},
		stockError
	};
};

const summary = (r: { inStock: number; people: number; sent: number; failed: number }) => {
	const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
	if (r.failed)
		return fail(500, {
			error: `${plural(r.sent, 'email')} sent, ${r.failed} failed. See the list below.`
		});
	if (!r.inStock)
		return fail(400, { error: 'Nothing is back in stock in Shopify yet, nothing sent' });
	return { saved: r.sent ? `${plural(r.sent, 'email')} sent` : 'Everyone was already emailed' };
};

const run = async (fn: () => Promise<Parameters<typeof summary>[0]>) => {
	try {
		return summary(await fn());
	} catch (e) {
		return fail(500, { error: e instanceof Error ? e.message : String(e) });
	}
};

export const actions: Actions = {
	/** Same as the automatic run, right now. */
	sendAll: () => run(checkAllWaiting),
	send: async ({ request }) => {
		const variantId = String((await request.formData()).get('variantId') ?? '');
		if (!variantId) return fail(400, { error: 'Missing variant' });
		return run(() => sendVariant(variantId));
	},
	remove: async ({ request }) => {
		const id = String((await request.formData()).get('id') ?? '');
		await db.delete(t).where(eq(t.id, id));
		return { saved: 'Removed' };
	}
};
