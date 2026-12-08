/**
 * Abandoned checkouts from the storefront's own /checkout.
 *
 * Flow
 * 1. Storefront POSTs /api/abandoned-checkout (Bearer BACK_IN_STOCK_SECRET):
 *    - `update`: the shopper typed a valid phone or email → row saved / refreshed (by token).
 *    - `complete`: they placed the order → row marked recovered.
 * 2. Cron every 2 hours (/api/cron/abandoned-checkout, GitHub Actions) and "Send reminders" on the
 *    page → `sendReminders()`: rows idle for REMIND_AFTER_MS (and not older than GIVE_UP_MS) are
 *    claimed atomically, checked against Shopify (ordered another way? → recovered), and get
 *    one reminder email with a link that restores their cart.
 * 3. Same cron: checkouts idle for EXPIRE_AFTER_MS are marked `expired`, so the follow-up list
 *    stays short. A shopper who comes back to an expired checkout reopens it.
 */
import { and, eq, inArray, lt, gt, or, isNotNull, sql } from 'drizzle-orm';
import { RESEND_API_KEY, STOREFRONT_URL } from '$app/env/private';
import { db, schema } from './db/index.js';
import { shopifyGql } from './shopify.js';
import { toPaisa } from '#lib/money.js';
import { REPLY_TO, SENDER } from './back-in-stock.js';

export { storefrontAuthorized } from './back-in-stock.js';

const t = schema.abandonedCheckouts;
type Row = typeof t.$inferSelect;

/** Remind once the shopper has been idle this long… */
export const REMIND_AFTER_MS = 60 * 60 * 1000;
/** …but not about checkouts older than this. */
const GIVE_UP_MS = 3 * 24 * 60 * 60 * 1000;
const STALE_CLAIM_MS = 10 * 60 * 1000;
/** Idle this long (still not ordered) → expired. */
export const EXPIRE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** Still waiting on us or the shopper. */
export const OPEN_STATUSES = ['open', 'sending', 'reminded', 'failed'] as const;

const storeUrl = () => (STOREFRONT_URL || 'https://sigmaleather.pk').replace(/\/$/, '');

export type Item = {
	variantId: string;
	productTitle: string;
	variantTitle: string | null;
	handle: string;
	imageUrl: string | null;
	pricePaisa: number;
	quantity: number;
};

export const parseItems = (row: Pick<Row, 'items'>): Item[] => {
	try {
		return JSON.parse(row.items) as Item[];
	} catch {
		return [];
	}
};

// ── From the storefront ──────────────────────────────────────────────────────

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export async function receive(body: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
	const token = str(body.token, 64);
	if (!/^[a-f0-9]{32}$/.test(token)) return { ok: false, error: 'Bad token' };
	const now = new Date().toISOString();

	if (body.event === 'complete') {
		await db
			.update(t)
			.set({ status: 'recovered', recoveredAt: now, orderName: str(body.orderName, 20) || null })
			.where(eq(t.token, token));
		return { ok: true };
	}

	const phone = /^03\d{9}$/.test(str(body.phone, 20)) ? str(body.phone, 20) : null;
	const email = EMAIL_RE.test(str(body.email, 254)) ? str(body.email, 254).toLowerCase() : null;
	if (!phone && !email) return { ok: false, error: 'No contact' };
	const cartId = str(body.cartId, 300);
	const recoverUrl = str(body.recoverUrl, 600);
	if (!cartId.startsWith('gid://shopify/Cart/') || !/^https:\/\//.test(recoverUrl))
		return { ok: false, error: 'Bad cart' };

	const items: Item[] = (Array.isArray(body.items) ? body.items : []).slice(0, 50).map((raw) => {
		const i = raw as Record<string, unknown>;
		return {
			variantId: str(i.variantId, 30),
			productTitle: str(i.productTitle, 200),
			variantTitle: str(i.variantTitle, 120) || null,
			handle: str(i.handle, 200),
			imageUrl: /^https:\/\//.test(str(i.imageUrl, 600)) ? str(i.imageUrl, 600) : null,
			pricePaisa: toPaisa(Number(i.price) || 0),
			quantity: Math.max(1, Math.min(999, Math.floor(Number(i.quantity) || 1)))
		};
	});
	if (!items.length) return { ok: false, error: 'Empty cart' };

	const values = {
		phone,
		email,
		firstName: str(body.firstName, 60) || null,
		lastName: str(body.lastName, 60) || null,
		address: str(body.address, 300) || null,
		city: str(body.city, 60) || null,
		zip: str(body.zip, 10) || null,
		payment: body.payment === 'advance' ? 'advance' : 'cod',
		cartId,
		recoverUrl,
		items: JSON.stringify(items),
		itemCount: items.reduce((s, i) => s + i.quantity, 0),
		totalPaisa: toPaisa(Number(body.total) || 0),
		updatedAt: now
	};
	await db
		.insert(t)
		.values({ token, ...values })
		.onConflictDoUpdate({
			target: t.token,
			// back on an expired checkout → open again
			set: { ...values, status: sql`case when ${t.status} = 'expired' then 'open' else ${t.status} end` },
			// a recovered / dismissed checkout stays as it is
			setWhere: sql`${t.status} in ('open', 'reminded', 'failed', 'expired')`
		});
	return { ok: true };
}

// ── Shopify: did they order anyway (WhatsApp, Shopify checkout, …)? ─────────────

const ORDER_SINCE = `query ($q: String!) {
	customers(first: 1, query: $q) {
		nodes { orders(first: 1, reverse: true, sortKey: CREATED_AT) { nodes { name createdAt } } }
	}
}`;

async function orderedSince(row: Row): Promise<string | null> {
	const queries = [
		row.email && `email:"${row.email.replace(/"/g, '')}"`,
		row.phone && `phone:"+92${row.phone.slice(1)}"`
	].filter(Boolean) as string[];
	for (const q of queries) {
		const d = await shopifyGql<{
			customers: { nodes: { orders: { nodes: { name: string; createdAt: string }[] } }[] };
		}>(ORDER_SINCE, { q });
		const last = d.customers.nodes[0]?.orders.nodes[0];
		if (last && last.createdAt >= row.createdAt) return last.name;
	}
	return null;
}

// ── Email ────────────────────────────────────────────────────────────────────

const esc = (s: string) =>
	s.replace(
		/[&<>"']/g,
		(c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!
	);
const rs = (paisa: number) => `Rs. ${Math.round(paisa / 100).toLocaleString('en-PK')}`;
const sized = (url: string, w: number) => `${url}${url.includes('?') ? '&' : '?'}width=${w}`;

export const withUtm = (url: string, medium: 'email') =>
	`${url}${url.includes('?') ? '&' : '?'}utm_source=abandoned-checkout&utm_medium=${medium}`;

export function renderReminder(row: Row) {
	const items = parseItems(row);
	const link = withUtm(row.recoverUrl, 'email');
	const hi = row.firstName ? `Hi ${row.firstName},` : 'Hi,';
	const name = (i: Item) => (i.variantTitle ? `${i.productTitle} (${i.variantTitle})` : i.productTitle);
	const subject = 'You left something in your cart';
	const preheader = `${items.map(name).slice(0, 3).join(', ')}: your order is one step away.`;

	const text = [
		hi,
		'',
		'You were about to place an order with Sigma Leather. Your items are still saved:',
		'',
		...items.map((i) => `${i.quantity} × ${name(i)} · ${rs(i.pricePaisa * i.quantity)}`),
		'',
		`Total: ${rs(row.totalPaisa)}`,
		'',
		`Complete your order: ${link}`,
		'',
		'Cash on Delivery across Pakistan, or 5% off with advance payment.',
		'Questions? Just reply to this email.'
	].join('\n');

	const html = `<!doctype html>
<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>
<body style="margin:0;background:#f4f2ee;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1c1917">
<div style="display:none;max-height:0;overflow:hidden">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f2ee;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="padding:22px 28px;border-bottom:1px solid #eee;font-size:18px;font-weight:700;letter-spacing:.02em">
<a href="${storeUrl()}" style="color:#1c1917;text-decoration:none">Sigma Leather</a></td></tr>
<tr><td style="padding:28px 28px 4px">
<p style="margin:0 0 6px;font-size:13px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#9a6b3f">Your cart is saved</p>
<h1 style="margin:0;font-size:22px;line-height:1.3">${esc(hi)} your order is one step away</h1>
</td></tr>
${items
	.map(
		(i) => `<tr><td style="padding:16px 28px 0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
${i.imageUrl ? `<td width="72" valign="top" style="padding-right:14px"><img src="${esc(sized(i.imageUrl, 160))}" alt="" width="72" height="72" style="display:block;width:72px;height:72px;object-fit:cover;border-radius:10px;background:#f4f2ee"></td>` : ''}
<td valign="top">
<div style="font-size:15px;font-weight:600;line-height:1.35">${esc(i.productTitle)}</div>
${i.variantTitle ? `<div style="margin-top:3px;font-size:13px;color:#57534e">${esc(i.variantTitle)}</div>` : ''}
<div style="margin-top:4px;font-size:14px;color:#57534e">Qty ${i.quantity} · <strong style="color:#1c1917">${rs(i.pricePaisa * i.quantity)}</strong></div>
</td></tr></table>
</td></tr>`
	)
	.join('')}
<tr><td style="padding:20px 28px 0;font-size:16px;font-weight:700">Total ${rs(row.totalPaisa)}</td></tr>
<tr><td style="padding:22px 28px 6px"><a href="${esc(link)}" style="display:block;background:#1c1917;color:#ffffff;text-align:center;text-decoration:none;font-size:16px;font-weight:600;padding:15px 20px;border-radius:999px">Complete your order</a></td></tr>
<tr><td style="padding:10px 28px 26px;font-size:13px;color:#78716c;text-align:center">Cash on Delivery across Pakistan, or 5% off with advance payment.</td></tr>
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px">
<tr><td style="padding:18px 28px;font-size:12px;line-height:1.6;color:#78716c;text-align:center">
You're getting this once because you started a checkout at sigmaleather.pk.<br>Questions? Just reply to this email.
</td></tr>
</table>
</td></tr></table>
</body></html>`;

	return { subject, html, text };
}

async function sendEmail(row: Row): Promise<string> {
	if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY is not set');
	if (!row.email) throw new Error('No email');
	const { subject, html, text } = renderReminder(row);
	const res = await fetch('https://api.resend.com/emails', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${RESEND_API_KEY}`,
			'Content-Type': 'application/json',
			'Idempotency-Key': `abandoned-${row.id}`
		},
		body: JSON.stringify({
			from: SENDER,
			to: [row.email],
			reply_to: REPLY_TO,
			subject,
			html,
			text,
			tags: [{ name: 'type', value: 'abandoned-checkout' }]
		})
	});
	const body = await res.text();
	if (!res.ok) throw new Error(`Resend HTTP ${res.status}: ${body.slice(0, 300)}`);
	return (JSON.parse(body) as { id?: string }).id ?? '';
}

// ── Reminders ────────────────────────────────────────────────────────────────

export type ReminderResult = { checked: number; sent: number; recovered: number; failed: number };

/** Claim rows (atomic), then per row: ordered already → recovered; else one email. */
async function remind(where: ReturnType<typeof and>): Promise<ReminderResult> {
	const now = new Date();
	const claimed = await db
		.update(t)
		.set({ status: 'sending', claimedAt: now.toISOString() })
		.where(where)
		.returning();
	const r: ReminderResult = { checked: claimed.length, sent: 0, recovered: 0, failed: 0 };
	for (const row of claimed) {
		try {
			const order = await orderedSince(row);
			if (order) {
				await db
					.update(t)
					.set({ status: 'recovered', orderName: order, recoveredAt: new Date().toISOString() })
					.where(eq(t.id, row.id));
				r.recovered++;
				continue;
			}
			const emailId = await sendEmail(row);
			await db
				.update(t)
				.set({ status: 'reminded', remindedAt: new Date().toISOString(), emailId, error: null })
				.where(eq(t.id, row.id));
			r.sent++;
		} catch (e) {
			await db
				.update(t)
				.set({ status: 'failed', error: e instanceof Error ? e.message : String(e) })
				.where(eq(t.id, row.id));
			r.failed++;
		}
	}
	return r;
}

/** The automatic run: idle ≥ 1 hour, not older than 3 days, has an email, never reminded. */
export function sendReminders(): Promise<ReminderResult> {
	const now = Date.now();
	const idle = new Date(now - REMIND_AFTER_MS).toISOString();
	const oldest = new Date(now - GIVE_UP_MS).toISOString();
	const stale = new Date(now - STALE_CLAIM_MS).toISOString();
	return remind(
		and(
			isNotNull(t.email),
			lt(t.updatedAt, idle),
			gt(t.createdAt, oldest),
			or(eq(t.status, 'open'), and(eq(t.status, 'sending'), lt(t.claimedAt, stale)))
		)
	);
}

/** Idle for a week and still not ordered → expired. Returns how many. */
export async function expireStale(): Promise<number> {
	const cutoff = new Date(Date.now() - EXPIRE_AFTER_MS).toISOString();
	const rows = await db
		.update(t)
		.set({ status: 'expired' })
		.where(and(inArray(t.status, ['open', 'reminded', 'failed']), lt(t.updatedAt, cutoff)))
		.returning({ id: t.id });
	return rows.length;
}

/** "Check Shopify now": did any of these checkouts' shoppers order another way? */
export async function checkOrdered(ids: string[]): Promise<{ checked: number; recovered: string[] }> {
	if (!ids.length) return { checked: 0, recovered: [] };
	const rows = await db
		.select()
		.from(t)
		.where(and(inArray(t.id, ids), inArray(t.status, [...OPEN_STATUSES, 'expired'])));
	const recovered: string[] = [];
	for (const row of rows) {
		const order = await orderedSince(row);
		if (!order) continue;
		await db
			.update(t)
			.set({ status: 'recovered', orderName: order, recoveredAt: new Date().toISOString() })
			.where(eq(t.id, row.id));
		recovered.push(order);
	}
	return { checked: rows.length, recovered: [...new Set(recovered)] };
}

/** "Email now" on one row, whatever its age (still checks Shopify for an order first). */
export function remindOne(id: string): Promise<ReminderResult> {
	return remind(and(eq(t.id, id), isNotNull(t.email), inArray(t.status, ['open', 'failed'])));
}
