import { fail } from '@sveltejs/kit';
import { desc, eq, inArray, sql } from 'drizzle-orm';
import { db, schema } from '#lib/server/db/index.js';
import {
	checkAllWaiting,
	registerWebhooks,
	retryFailed,
	variantsInfo,
	webhookStatus
} from '#lib/server/back-in-stock.js';
import { RESEND_API_KEY, BACK_IN_STOCK_SECRET } from '$app/env/private';
import type { Actions, PageServerLoad } from './$types';

const t = schema.backInStockRequests;

export const load: PageServerLoad = async ({ url }) => {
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

	let webhooks: { topic: string; ok: boolean }[] | null = null;
	try {
		webhooks = (await webhookStatus(url.origin)).map(({ topic, ok }) => ({ topic, ok }));
	} catch {
		webhooks = null;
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
			https: url.origin.startsWith('https://'),
			webhooks
		},
		stockError
	};
};

export const actions: Actions = {
	check: async () => {
		try {
			const results = await checkAllWaiting();
			const sent = results.reduce((s, r) => s + r.sent, 0);
			const failed = results.reduce((s, r) => s + r.failed, 0);
			if (failed)
				return fail(500, { error: `${sent} sent, ${failed} failed. See the list below.` });
			return {
				saved: sent ? `${sent} email${sent === 1 ? '' : 's'} sent` : 'Nothing back in stock yet'
			};
		} catch (e) {
			return fail(500, { error: e instanceof Error ? e.message : String(e) });
		}
	},
	send: async ({ request }) => {
		const variantId = String((await request.formData()).get('variantId') ?? '');
		if (!variantId) return fail(400, { error: 'Missing variant' });
		try {
			const r = await retryFailed(variantId);
			if (r.failed) return fail(500, { error: `${r.sent} sent, ${r.failed} failed` });
			if (r.available <= 0)
				return fail(400, { error: 'Still out of stock in Shopify, nothing sent' });
			return { saved: `${r.sent} email${r.sent === 1 ? '' : 's'} sent` };
		} catch (e) {
			return fail(500, { error: e instanceof Error ? e.message : String(e) });
		}
	},
	remove: async ({ request }) => {
		const id = String((await request.formData()).get('id') ?? '');
		await db.delete(t).where(eq(t.id, id));
		return { saved: 'Removed' };
	},
	webhooks: async ({ url }) => {
		try {
			await registerWebhooks(url.origin);
			return { saved: 'Shopify webhooks connected' };
		} catch (e) {
			return fail(500, { error: e instanceof Error ? e.message : String(e) });
		}
	}
};
