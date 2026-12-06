/**
 * Back in stock: storefront sign-ups → email every 2 hours when Shopify has stock again.
 *
 * Flow
 * 1. Storefront POSTs /api/back-in-stock (Bearer BACK_IN_STOCK_SECRET) → `subscribe()`:
 *    variant checked against Shopify (exists, sold out), snapshot saved, email added to
 *    Shopify email marketing when the shopper consented.
 * 2. Cron every 2 hours (/api/cron/back-in-stock, GitHub Actions) and "Send now" on the Back in stock
 *    page → `checkAllWaiting()` → `notifyVariant()`: stock read from Shopify, waiting rows
 *    claimed atomically (waiting → sending), emails sent through Resend, rows → notified.
 *    Overlapping runs find nothing left to claim, so nobody gets two emails.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { BACK_IN_STOCK_SECRET, RESEND_API_KEY, STOREFRONT_URL } from '$app/env/private';
import { db, schema } from './db/index.js';
import { gidId, shopifyGql } from './shopify.js';
import { toPaisa } from '#lib/money.js';

const t = schema.backInStockRequests;

export const SENDER = 'Sigma Leather <notifications@sigmaleather.pk>';
export const REPLY_TO = 'support@sigmaleather.pk';
const storeUrl = () => (STOREFRONT_URL || 'https://sigmaleather.vercel.app').replace(/\/$/, '');

/** A row stuck in "sending" this long (crashed sender) may be claimed again. */
const STALE_CLAIM_MS = 10 * 60 * 1000;
/** Per email, to stop one address from signing up for the whole catalogue. */
const MAX_WAITING_PER_EMAIL = 25;

// ── Secrets ──────────────────────────────────────────────────────────────────

function safeEqual(a: string, b: string) {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}

/** Storefront → here: `Authorization: Bearer <BACK_IN_STOCK_SECRET>`. */
export function storefrontAuthorized(request: Request) {
	return (
		!!BACK_IN_STOCK_SECRET &&
		safeEqual(request.headers.get('authorization') ?? '', `Bearer ${BACK_IN_STOCK_SECRET}`)
	);
}

// ── Shopify ──────────────────────────────────────────────────────────────────

type VariantInfo = {
	variantId: string;
	productId: string;
	handle: string;
	productTitle: string;
	variantTitle: string | null;
	imageUrl: string | null;
	pricePaisa: number;
	available: number;
	active: boolean;
};

const VARIANT_FIELDS = `
	id title price inventoryQuantity
	media(first: 1) { nodes { preview { image { url } } } }
	product { id handle title status featuredMedia { preview { image { url } } } }
`;

type GqlVariant = {
	id: string;
	title: string;
	price: string;
	inventoryQuantity: number | null;
	media: { nodes: { preview: { image: { url: string } | null } | null }[] };
	product: {
		id: string;
		handle: string;
		title: string;
		status: string;
		featuredMedia: { preview: { image: { url: string } | null } | null } | null;
	};
};

function toInfo(v: GqlVariant): VariantInfo {
	return {
		variantId: gidId(v.id),
		productId: gidId(v.product.id),
		handle: v.product.handle,
		productTitle: v.product.title,
		variantTitle: v.title === 'Default Title' ? null : v.title,
		imageUrl:
			v.media.nodes[0]?.preview?.image?.url ?? v.product.featuredMedia?.preview?.image?.url ?? null,
		pricePaisa: toPaisa(v.price),
		available: v.inventoryQuantity ?? 0,
		active: v.product.status === 'ACTIVE'
	};
}

export async function variantInfo(variantId: string): Promise<VariantInfo | null> {
	const data = await shopifyGql<{ productVariant: GqlVariant | null }>(
		`query ($id: ID!) { productVariant(id: $id) { ${VARIANT_FIELDS} } }`,
		{ id: `gid://shopify/ProductVariant/${variantId}` }
	);
	return data.productVariant ? toInfo(data.productVariant) : null;
}

export async function variantsInfo(variantIds: string[]): Promise<VariantInfo[]> {
	const out: VariantInfo[] = [];
	for (let i = 0; i < variantIds.length; i += 50) {
		const ids = variantIds.slice(i, i + 50).map((id) => `gid://shopify/ProductVariant/${id}`);
		const data = await shopifyGql<{ nodes: (GqlVariant | null)[] }>(
			`query ($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { ${VARIANT_FIELDS} } } }`,
			{ ids }
		);
		for (const n of data.nodes) if (n?.id) out.push(toInfo(n));
	}
	return out;
}

/** Add the email to Shopify email marketing (single opt-in) with a back-in-stock tag. */
async function shopifyMarketingConsent(
	email: string,
	at: string
): Promise<'subscribed' | 'already' | 'failed'> {
	const consent = {
		marketingState: 'SUBSCRIBED',
		marketingOptInLevel: 'SINGLE_OPT_IN',
		consentUpdatedAt: at
	};
	try {
		const found = await shopifyGql<{
			customers: {
				nodes: { id: string; defaultEmailAddress: { marketingState: string } | null }[];
			};
		}>(
			`query ($q: String!) { customers(first: 1, query: $q) { nodes { id defaultEmailAddress { marketingState } } } }`,
			{ q: `email:"${email.replace(/"/g, '')}"` }
		);
		const customer = found.customers.nodes[0];
		if (!customer) {
			const res = await shopifyGql<{ customerCreate: { userErrors: { message: string }[] } }>(
				`mutation ($input: CustomerInput!) { customerCreate(input: $input) { userErrors { message } } }`,
				{ input: { email, emailMarketingConsent: consent, tags: ['back-in-stock'] } }
			);
			if (res.customerCreate.userErrors.length)
				throw new Error(res.customerCreate.userErrors[0].message);
			return 'subscribed';
		}
		await shopifyGql(
			`mutation ($id: ID!) { tagsAdd(id: $id, tags: ["back-in-stock"]) { userErrors { message } } }`,
			{ id: customer.id }
		);
		const state = customer.defaultEmailAddress?.marketingState;
		if (state === 'SUBSCRIBED') return 'already';
		// Someone who unsubscribed before is only re-subscribed by their own new consent (this form).
		const res = await shopifyGql<{
			customerEmailMarketingConsentUpdate: { userErrors: { message: string }[] };
		}>(
			`mutation ($input: CustomerEmailMarketingConsentUpdateInput!) {
				customerEmailMarketingConsentUpdate(input: $input) { userErrors { message } }
			}`,
			{ input: { customerId: customer.id, emailMarketingConsent: consent } }
		);
		const err = res.customerEmailMarketingConsentUpdate.userErrors[0];
		if (err) throw new Error(err.message);
		return 'subscribed';
	} catch (e) {
		console.error('back-in-stock: Shopify marketing consent failed', e);
		return 'failed';
	}
}

// ── Sign-up ──────────────────────────────────────────────────────────────────

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export type SubscribeInput = {
	email: string;
	variantId: string;
	marketingConsent: boolean;
	consentText?: string;
};

export type SubscribeResult =
	| { ok: true; status: 'created' | 'exists' | 'in_stock' }
	| { ok: false; error: string; status: number };

export async function subscribe(input: SubscribeInput): Promise<SubscribeResult> {
	const email = input.email.trim().toLowerCase();
	const variantId = gidId(String(input.variantId)).replace(/\D/g, '');
	if (!EMAIL_RE.test(email) || email.length > 254)
		return { ok: false, error: 'Enter a valid email address.', status: 400 };
	if (!variantId) return { ok: false, error: 'Unknown product.', status: 400 };

	const existing = await db.query.backInStockRequests.findFirst({
		where: and(
			eq(t.email, email),
			eq(t.variantId, variantId),
			inArray(t.status, ['waiting', 'sending'])
		)
	});
	if (existing) return { ok: true, status: 'exists' };

	const [{ n }] = await db
		.select({ n: sql<number>`count(*)` })
		.from(t)
		.where(and(eq(t.email, email), eq(t.status, 'waiting')));
	if (n >= MAX_WAITING_PER_EMAIL)
		return { ok: false, error: 'Too many alerts for this email.', status: 429 };

	const info = await variantInfo(variantId);
	if (!info || !info.active) return { ok: false, error: 'Unknown product.', status: 404 };
	if (info.available > 0) return { ok: true, status: 'in_stock' };

	const now = new Date().toISOString();
	const shopifyConsent = input.marketingConsent ? await shopifyMarketingConsent(email, now) : null;

	await db
		.insert(t)
		.values({
			email,
			variantId,
			productId: info.productId,
			productHandle: info.handle,
			productTitle: info.productTitle,
			variantTitle: info.variantTitle,
			imageUrl: info.imageUrl,
			pricePaisa: info.pricePaisa,
			marketingConsent: input.marketingConsent,
			consentText: input.marketingConsent ? (input.consentText ?? '').slice(0, 300) || null : null,
			shopifyConsent
		})
		.onConflictDoNothing();
	return { ok: true, status: 'created' };
}

/** Unsubscribe link: stops every waiting alert for that email. */
export async function unsubscribe(token: string): Promise<boolean> {
	if (!/^[a-f0-9]{32}$/.test(token)) return false;
	const row = await db.query.backInStockRequests.findFirst({ where: eq(t.token, token) });
	if (!row) return false;
	await db
		.update(t)
		.set({ status: 'unsubscribed' })
		.where(and(eq(t.email, row.email), inArray(t.status, ['waiting', 'failed'])));
	return true;
}

// ── Sending ──────────────────────────────────────────────────────────────────

const esc = (s: string) =>
	s.replace(
		/[&<>"']/g,
		(c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!
	);

const rs = (paisa: number) => `Rs. ${Math.round(paisa / 100).toLocaleString('en-PK')}`;

type Row = typeof t.$inferSelect;

const productLink = (info: VariantInfo) =>
	`${storeUrl()}/products/${info.handle}?variant=${info.variantId}&utm_source=back-in-stock&utm_medium=email`;

const sized = (url: string, w: number) => `${url}${url.includes('?') ? '&' : '?'}width=${w}`;

/** One email per person, listing every item of theirs that is back (1 item → big photo). */
export function renderEmail(token: string, items: VariantInfo[]) {
	const base = storeUrl();
	const unsubscribeUrl = `${base}/back-in-stock/unsubscribe?t=${token}`;
	const name = (i: VariantInfo) =>
		i.variantTitle ? `${i.productTitle} (${i.variantTitle})` : i.productTitle;
	const single = items.length === 1;
	const first = items[0];

	const subject = single
		? `Back in stock: ${first.productTitle}`
		: `${items.length} items you wanted are back in stock`;
	const preheader = single
		? `${name(first)} is back in stock. Get yours before it sells out again.`
		: `${items.map(name).join(', ')} are back in stock.`;

	const text = [
		single
			? `Good news, ${name(first)} is back in stock.`
			: `Good news, these items are back in stock:`,
		``,
		...items.flatMap((i) => [
			`${name(i)} · ${rs(i.pricePaisa)}`,
			`Shop now: ${productLink(i)}`,
			``
		]),
		`Cash on Delivery across Pakistan. Stocks are limited, so they may sell out again.`,
		``,
		`You asked us to email you when ${single ? 'this was' : 'these were'} available. Stop these alerts: ${unsubscribeUrl}`
	].join('\n');

	const button = (href: string, label: string) =>
		`<a href="${href}" style="display:block;background:#1c1917;color:#ffffff;text-align:center;text-decoration:none;font-size:16px;font-weight:600;padding:15px 20px;border-radius:999px">${label}</a>`;

	const singleBody = `
<tr><td style="padding:28px 28px 8px">
<p style="margin:0 0 6px;font-size:13px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#9a6b3f">Back in stock</p>
<h1 style="margin:0;font-size:22px;line-height:1.3">${esc(first.productTitle)}</h1>
${first.variantTitle ? `<p style="margin:6px 0 0;font-size:15px;color:#57534e">${esc(first.variantTitle)}</p>` : ''}
</td></tr>
${first.imageUrl ? `<tr><td style="padding:16px 28px 0"><a href="${productLink(first)}"><img src="${esc(sized(first.imageUrl, 600))}" alt="${esc(name(first))}" width="464" style="display:block;width:100%;max-width:464px;height:auto;border-radius:12px;background:#f4f2ee"></a></td></tr>` : ''}
<tr><td style="padding:20px 28px 0;font-size:20px;font-weight:700">${rs(first.pricePaisa)}</td></tr>
<tr><td style="padding:6px 28px 0;font-size:14px;color:#57534e">Cash on Delivery across Pakistan</td></tr>
<tr><td style="padding:22px 28px 6px">${button(productLink(first), 'Shop now')}</td></tr>`;

	const listBody = `
<tr><td style="padding:28px 28px 4px">
<p style="margin:0 0 6px;font-size:13px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#9a6b3f">Back in stock</p>
<h1 style="margin:0;font-size:22px;line-height:1.3">${items.length} items you wanted are back</h1>
</td></tr>
${items
	.map(
		(i) => `<tr><td style="padding:16px 28px 0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
${i.imageUrl ? `<td width="88" valign="top" style="padding-right:14px"><a href="${productLink(i)}"><img src="${esc(sized(i.imageUrl, 200))}" alt="${esc(name(i))}" width="88" height="88" style="display:block;width:88px;height:88px;object-fit:cover;border-radius:10px;background:#f4f2ee"></a></td>` : ''}
<td valign="top">
<a href="${productLink(i)}" style="color:#1c1917;text-decoration:none;font-size:16px;font-weight:600;line-height:1.35">${esc(i.productTitle)}</a>
${i.variantTitle ? `<div style="margin-top:3px;font-size:14px;color:#57534e">${esc(i.variantTitle)}</div>` : ''}
<div style="margin-top:6px;font-size:15px;font-weight:700">${rs(i.pricePaisa)}</div>
<a href="${productLink(i)}" style="display:inline-block;margin-top:8px;font-size:14px;font-weight:600;color:#9a6b3f">Shop now →</a>
</td></tr></table>
</td></tr>`
	)
	.join('')}
<tr><td style="padding:20px 28px 0;font-size:14px;color:#57534e">Cash on Delivery across Pakistan</td></tr>`;

	const html = `<!doctype html>
<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>
<body style="margin:0;background:#f4f2ee;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1c1917">
<div style="display:none;max-height:0;overflow:hidden">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f2ee;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="padding:22px 28px;border-bottom:1px solid #eee;font-size:18px;font-weight:700;letter-spacing:.02em">
<a href="${base}" style="color:#1c1917;text-decoration:none">Sigma Leather</a></td></tr>
${single ? singleBody : listBody}
<tr><td style="padding:10px 28px 26px;font-size:13px;color:#78716c;text-align:center">Stocks are limited, so ${single ? 'it' : 'they'} may sell out again.</td></tr>
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px">
<tr><td style="padding:18px 28px;font-size:12px;line-height:1.6;color:#78716c;text-align:center">
You asked us to email you when ${single ? 'this was' : 'these were'} available.<br>
Questions? Just reply to this email.<br>
<a href="${unsubscribeUrl}" style="color:#78716c">Stop back-in-stock alerts</a>
</td></tr>
</table>
</td></tr></table>
</body></html>`;

	return { subject, html, text, unsubscribeUrl };
}

type ResendEmail = {
	from: string;
	to: string[];
	reply_to: string;
	subject: string;
	html: string;
	text: string;
	headers: Record<string, string>;
	tags: { name: string; value: string }[];
};

/** Resend batch API (max 100 per call). Returns Resend ids in the same order. */
async function sendBatch(emails: ResendEmail[], idempotencyKey: string): Promise<string[]> {
	if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY is not set');
	const res = await fetch('https://api.resend.com/emails/batch', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${RESEND_API_KEY}`,
			'Content-Type': 'application/json',
			'Idempotency-Key': idempotencyKey
		},
		body: JSON.stringify(emails)
	});
	const body = await res.text();
	if (!res.ok) throw new Error(`Resend HTTP ${res.status}: ${body.slice(0, 300)}`);
	const parsed = JSON.parse(body) as { data?: { id: string }[] };
	return (parsed.data ?? []).map((d) => d.id);
}

/**
 * Claim waiting rows for these variants (atomic: only one caller gets each row).
 * Whole people at a time, so someone waiting on 2 items gets both in one email.
 */
async function claim(variantIds: string[], people = 100): Promise<Row[]> {
	if (!variantIds.length) return [];
	const now = new Date();
	const stale = new Date(now.getTime() - STALE_CLAIM_MS).toISOString();
	const ids = sql.join(
		variantIds.map((v) => sql`${v}`),
		sql`, `
	);
	const claimable = sql`variant_id in (${ids}) and (status = 'waiting' or (status = 'sending' and claimed_at < ${stale}))`;
	return db
		.update(t)
		.set({ status: 'sending', claimedAt: now.toISOString() })
		.where(
			sql`${claimable} and email in (
				select email from back_in_stock_requests where ${claimable}
				group by email order by min(created_at) limit ${people})`
		)
		.returning();
}

export type SendResult = { inStock: number; people: number; sent: number; failed: number };

/**
 * Email everyone waiting on any of these variants: one email per person with all their items.
 * Only variants in stock in Shopify right now are used. Safe to run concurrently (cron + manual).
 */
export async function sendFor(infos: VariantInfo[]): Promise<SendResult> {
	const ready = infos.filter((i) => i.active && i.available > 0);
	const result: SendResult = { inStock: ready.length, people: 0, sent: 0, failed: 0 };
	const byVariant = new Map(ready.map((i) => [i.variantId, i]));

	for (;;) {
		const rows = await claim([...byVariant.keys()]);
		if (!rows.length) break;

		const groups = new Map<string, Row[]>();
		for (const r of rows) {
			const g = groups.get(r.email);
			if (g) g.push(r);
			else groups.set(r.email, [r]);
		}

		const people = [...groups.values()];
		const emails = people.map((g) => {
			const items = g.map((r) => byVariant.get(r.variantId)!);
			const m = renderEmail(g[0].token, items);
			return {
				from: SENDER,
				to: [g[0].email],
				reply_to: REPLY_TO,
				subject: m.subject,
				html: m.html,
				text: m.text,
				headers: { 'List-Unsubscribe': `<${m.unsubscribeUrl}>` },
				tags: [{ name: 'type', value: 'back_in_stock' }]
			};
		});
		result.people += people.length;

		try {
			// Same claim resent = same key (no duplicate); a later retry = new claim = new key.
			const key = createHash('sha256')
				.update(rows.map((r) => `${r.id}@${r.claimedAt}`).join(','))
				.digest('hex');
			const ids = await sendBatch(emails, `bis-${key}`);
			const at = new Date().toISOString();
			for (const [i, g] of people.entries())
				await db
					.update(t)
					.set({ status: 'notified', notifiedAt: at, emailId: ids[i] ?? null, error: null })
					.where(
						inArray(
							t.id,
							g.map((r) => r.id)
						)
					);
			result.sent += people.length;
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			console.error('back-in-stock: send failed', msg);
			await db
				.update(t)
				.set({ status: 'failed', error: msg.slice(0, 500) })
				.where(
					inArray(
						t.id,
						rows.map((r) => r.id)
					)
				);
			result.failed += people.length;
			break;
		}
	}
	return result;
}

async function waitingVariantIds(statuses: Row['status'][] = ['waiting', 'sending']) {
	return (
		await db.selectDistinct({ v: t.variantId }).from(t).where(inArray(t.status, statuses))
	).map((r) => r.v);
}

/** Cron every 2 hours + "Send now": everything in stock that someone is waiting on. */
export async function checkAllWaiting(): Promise<SendResult> {
	return sendFor(await variantsInfo(await waitingVariantIds()));
}

/** Manual send for one variant (failed rows are retried too). */
export async function sendVariant(variantId: string): Promise<SendResult> {
	await db
		.update(t)
		.set({ status: 'waiting', error: null })
		.where(and(eq(t.variantId, variantId), eq(t.status, 'failed')));
	return sendFor(await variantsInfo([variantId]));
}
