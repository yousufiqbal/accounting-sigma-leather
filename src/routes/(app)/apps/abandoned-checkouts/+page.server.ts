import { fail } from '@sveltejs/kit';
import { desc, eq, sql } from 'drizzle-orm';
import { db, schema } from '#lib/server/db/index.js';
import { parseItems, remindOne, sendReminders, withUtm, type ReminderResult } from '#lib/server/abandoned-checkout.js';
import { BACK_IN_STOCK_SECRET, CRON_SECRET, RESEND_API_KEY } from '$app/env/private';
import type { Actions, PageServerLoad } from './$types';

const t = schema.abandonedCheckouts;

/** WhatsApp chat with the shopper, message ready to send (03XXXXXXXXX → 923XXXXXXXXX). */
function whatsappUrl(row: typeof t.$inferSelect) {
	if (!row.phone) return null;
	const hi = row.firstName ? `Hi ${row.firstName}` : 'Hi';
	const text = `${hi}, this is Sigma Leather. You left some items in your cart. You can complete your order here: ${withUtm(row.recoverUrl, 'whatsapp')}`;
	return `https://wa.me/92${row.phone.slice(1)}?text=${encodeURIComponent(text)}`;
}

export const load: PageServerLoad = async () => {
	const [rows, totals] = await Promise.all([
		db.select().from(t).orderBy(desc(t.updatedAt)).limit(200),
		db
			.select({ status: t.status, n: sql<number>`count(*)`, paisa: sql<number>`sum(${t.totalPaisa})` })
			.from(t)
			.groupBy(t.status)
	]);
	const get = (s: string) => totals.find((r) => r.status === s);
	return {
		rows: rows.map((r) => ({ ...r, items: parseItems(r), whatsapp: whatsappUrl(r) })),
		totals: {
			open: (get('open')?.n ?? 0) + (get('failed')?.n ?? 0),
			reminded: get('reminded')?.n ?? 0,
			recovered: get('recovered')?.n ?? 0,
			recoveredPaisa: get('recovered')?.paisa ?? 0
		},
		setup: { resend: !!RESEND_API_KEY, secret: !!BACK_IN_STOCK_SECRET, cron: !!CRON_SECRET }
	};
};

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const summary = (r: ReminderResult) => {
	if (r.failed) return fail(500, { error: `${plural(r.sent, 'email')} sent, ${r.failed} failed. See the list.` });
	if (!r.checked) return fail(400, { error: 'Nothing to remind right now (idle 1 hour+, with an email, not yet reminded)' });
	const parts = [r.sent && plural(r.sent, 'email') + ' sent', r.recovered && `${r.recovered} already ordered`];
	return { saved: parts.filter(Boolean).join(', ') || 'Done' };
};
const run = async (fn: () => Promise<ReminderResult>) => {
	try {
		return summary(await fn());
	} catch (e) {
		return fail(500, { error: e instanceof Error ? e.message : String(e) });
	}
};

export const actions: Actions = {
	/** Same as the automatic run, right now. */
	remindAll: () => run(sendReminders),
	remind: async ({ request }) => {
		const id = String((await request.formData()).get('id') ?? '');
		if (!id) return fail(400, { error: 'Missing id' });
		return run(() => remindOne(id));
	},
	recovered: async ({ request }) => {
		const id = String((await request.formData()).get('id') ?? '');
		await db.update(t).set({ status: 'recovered', recoveredAt: new Date().toISOString() }).where(eq(t.id, id));
		return { saved: 'Marked as recovered' };
	},
	dismiss: async ({ request }) => {
		const id = String((await request.formData()).get('id') ?? '');
		await db.update(t).set({ status: 'dismissed' }).where(eq(t.id, id));
		return { saved: 'Dismissed' };
	}
};
