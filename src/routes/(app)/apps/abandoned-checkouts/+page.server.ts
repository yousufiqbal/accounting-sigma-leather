import { fail } from '@sveltejs/kit';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { db, schema } from '#lib/server/db/index.js';
import {
	checkOrdered,
	expireStale,
	OPEN_STATUSES,
	parseItems,
	remindOne,
	sendReminders,
	withUtm,
	type ReminderResult
} from '#lib/server/abandoned-checkout.js';
import { BACK_IN_STOCK_SECRET, CRON_SECRET, RESEND_API_KEY } from '$app/env/private';
import type { Actions, PageServerLoad } from './$types';

const t = schema.abandonedCheckouts;
type Row = typeof t.$inferSelect;
type Status = Row['status'];

const PAGE_SIZE = 50;
/** How many recent checkouts the list looks at. */
const LIST_LIMIT = 3000;
const DAY = 24 * 60 * 60 * 1000;

const TABS = {
	follow: { label: 'To follow up', statuses: ['open', 'sending', 'failed'] },
	emailed: { label: 'Emailed', statuses: ['reminded'] },
	recovered: { label: 'Recovered', statuses: ['recovered'] },
	closed: { label: 'Dismissed / expired', statuses: ['dismissed', 'expired'] },
	all: { label: 'All', statuses: null }
} satisfies Record<string, { label: string; statuses: Status[] | null }>;
type Tab = keyof typeof TABS;

const isOpen = (s: Status) => (OPEN_STATUSES as readonly string[]).includes(s);
const contactKey = (r: Row) => r.phone ?? r.email ?? r.token;

/**
 * One shopper's checkout attempts (same phone, or email when no phone), newest first. An order
 * closes a case: attempts before it belong with it, attempts after it start a new one.
 */
function group(rows: Row[]) {
	const open = new Map<string, Row[]>();
	const cases: Row[][] = [];
	for (const r of rows) {
		const k = contactKey(r);
		let list = open.get(k);
		// newest first: reaching an order means what came after it is a separate case
		if (r.status === 'recovered' && list?.length) list = undefined;
		if (!list) {
			list = [];
			cases.push(list);
			open.set(k, list);
		}
		list.push(r);
	}
	return cases.map((attempts) => {
		const latest = attempts[0];
		return {
			key: latest.id,
			ids: attempts.map((a) => a.id),
			latest,
			status: latest.status,
			recovered: attempts.find((a) => a.status === 'recovered'),
			note: attempts.find((a) => a.note)?.note ?? null,
			attempts
		};
	});
}

export const load: PageServerLoad = async ({ url }) => {
	const tabParam = url.searchParams.get('tab') ?? 'follow';
	const tab: Tab = tabParam in TABS ? (tabParam as Tab) : 'follow';
	const q = url.searchParams.get('q')?.trim() ?? '';
	const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
	const days = url.searchParams.get('d') === '7' ? 7 : 30;

	const rows = await db.select().from(t).orderBy(desc(t.updatedAt)).limit(LIST_LIMIT);
	const groups = group(rows);

	// ── Tabs + search ────────────────────────────────────────────────────────
	const inTab = (g: (typeof groups)[number], k: Tab) => {
		const s = TABS[k].statuses as Status[] | null;
		return !s || s.includes(g.status);
	};
	const needle = q.toLowerCase();
	const digits = q.replace(/\D/g, '');
	const list = groups.filter((g) => {
		if (!inTab(g, tab)) return false;
		if (!q) return true;
		return g.attempts.some((a) => {
			const text = [a.firstName, a.lastName, a.email, a.city, a.orderName, a.note, a.items]
				.filter(Boolean)
				.join(' ')
				.toLowerCase();
			return text.includes(needle) || (digits.length >= 4 && (a.phone ?? '').includes(digits));
		});
	});

	// ── Insights: checkouts started in the last 7 / 30 days ──────────────────
	const since = new Date(Date.now() - days * DAY).toISOString();
	const inWindow = group(rows.filter((r) => r.createdAt >= since));
	const won = inWindow.filter((g) => g.recovered);
	// emailed before the order came in → counts for the email
	const afterEmail = won.filter((g) =>
		g.attempts.some((a) => a.remindedAt && g.recovered!.recoveredAt && a.remindedAt <= g.recovered!.recoveredAt)
	);
	const lost = inWindow.filter((g) => !g.recovered);

	return {
		tab,
		tabs: (Object.keys(TABS) as Tab[]).map((k) => ({
			key: k,
			label: TABS[k].label,
			count: groups.filter((g) => inTab(g, k)).length
		})),
		q,
		page,
		pageCount: Math.max(1, Math.ceil(list.length / PAGE_SIZE)),
		total: list.length,
		groups: list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((g) => ({
			key: g.key,
			ids: g.ids,
			openIds: g.attempts.filter((a) => isOpen(a.status)).map((a) => a.id),
			status: g.status,
			note: g.note,
			latest: g.latest,
			recoveredOrder: g.recovered?.orderName ?? null,
			attempts: g.attempts.map((a) => ({
				...a,
				items: parseItems(a),
				recoverUrl: withUtm(a.recoverUrl, 'email')
			}))
		})),
		insights: {
			days,
			started: inWindow.length,
			recovered: won.length,
			afterEmail: afterEmail.length,
			onOwn: won.length - afterEmail.length,
			recoveredPaisa: won.reduce((s, g) => s + g.recovered!.totalPaisa, 0),
			lostPaisa: lost.reduce((s, g) => s + g.latest.totalPaisa, 0)
		},
		setup: { resend: !!RESEND_API_KEY, secret: !!BACK_IN_STOCK_SECRET, cron: !!CRON_SECRET }
	};
};

// ── Actions ────────────────────────────────────────────────────────────────

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const summary = (r: ReminderResult) => {
	if (r.failed) return fail(500, { error: `${plural(r.sent, 'email')} sent, ${r.failed} failed. See the list.` });
	if (!r.checked) return fail(400, { error: 'Nothing to remind right now (idle 1 hour+, with an email, not yet reminded)' });
	const parts = [r.sent && plural(r.sent, 'email') + ' sent', r.recovered && `${r.recovered} already ordered`];
	return { saved: parts.filter(Boolean).join(', ') || 'Done' };
};
const run = async <T>(fn: () => Promise<T>) => {
	try {
		return await fn();
	} catch (e) {
		return fail(500, { error: e instanceof Error ? e.message : String(e) });
	}
};
/** `ids`: comma-separated row ids (one shopper's attempts, newest first, or the bulk selection). */
const idsOf = (form: FormData) =>
	String(form.get('ids') ?? '')
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean)
		.slice(0, 1000);

export const actions: Actions = {
	/** Same as the automatic run, right now. */
	remindAll: () =>
		run(async () => {
			await expireStale();
			return summary(await sendReminders());
		}),
	remind: async ({ request }) => {
		const id = String((await request.formData()).get('id') ?? '');
		if (!id) return fail(400, { error: 'Missing id' });
		return run(async () => summary(await remindOne(id)));
	},
	check: async ({ request }) => {
		const ids = idsOf(await request.formData());
		if (!ids.length) return fail(400, { error: 'Nothing selected' });
		return run(async () => {
			const r = await checkOrdered(ids);
			return {
				saved: r.recovered.length
					? `Ordered: ${r.recovered.join(', ')}. Marked recovered.`
					: 'No order in Shopify yet'
			};
		});
	},
	recovered: async ({ request }) => {
		const ids = idsOf(await request.formData());
		if (!ids.length) return fail(400, { error: 'Nothing selected' });
		await db
			.update(t)
			.set({ status: 'recovered', recoveredAt: new Date().toISOString() })
			.where(and(inArray(t.id, ids), inArray(t.status, [...OPEN_STATUSES, 'expired', 'dismissed'])));
		return { saved: 'Marked as recovered' };
	},
	dismiss: async ({ request }) => {
		const ids = idsOf(await request.formData());
		if (!ids.length) return fail(400, { error: 'Nothing selected' });
		await db
			.update(t)
			.set({ status: 'dismissed' })
			.where(and(inArray(t.id, ids), inArray(t.status, [...OPEN_STATUSES, 'expired'])));
		return { saved: 'Dismissed' };
	},
	reopen: async ({ request }) => {
		const ids = idsOf(await request.formData());
		if (!ids.length) return fail(400, { error: 'Nothing selected' });
		await db
			.update(t)
			.set({ status: 'open' })
			.where(and(inArray(t.id, ids), inArray(t.status, ['dismissed', 'expired'])));
		return { saved: 'Back in To follow up' };
	},
	note: async ({ request }) => {
		const form = await request.formData();
		const ids = idsOf(form);
		if (!ids.length) return fail(400, { error: 'Missing id' });
		const note = String(form.get('note') ?? '').trim().slice(0, 1000) || null;
		// kept on the newest attempt only, so one note shows per shopper
		if (ids.length > 1) await db.update(t).set({ note: null }).where(inArray(t.id, ids.slice(1)));
		await db.update(t).set({ note }).where(eq(t.id, ids[0]));
		return { saved: note ? 'Note saved' : 'Note cleared' };
	}
};
