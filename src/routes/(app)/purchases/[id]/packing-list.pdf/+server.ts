import { error } from '@sveltejs/kit';
import { eq, inArray, sql } from 'drizzle-orm';
import { db, schema } from '#lib/server/db/index.js';
import { newestFirst } from '#lib/server/line-order.js';
import { packingListPdf } from '#lib/server/packing-list.js';
import type { RequestHandler } from './$types';

const v = schema.variants;
const bi = schema.batchItems;

/** Packing list to share with the supplier (saved quantities and weights, same order as the page). */
export const GET: RequestHandler = async ({ params }) => {
	const batch = await db.query.importBatches.findFirst({
		where: eq(schema.importBatches.id, params.id),
		columns: { trackingId: true, shippingMark: true }
	});
	if (!batch) error(404, 'Purchase not found');
	const items = await db
		.select()
		.from(bi)
		.where(eq(bi.batchId, params.id))
		.orderBy(sql`rowid`);
	if (!items.length) error(400, 'No items on this purchase yet.');
	const vars = await db
		.select({
			id: v.id,
			productId: v.productId,
			productTitle: v.productTitle,
			variantTitle: v.variantTitle,
			position: v.position,
			imageUrl: v.imageUrl
		})
		.from(v)
		.where(
			inArray(
				v.id,
				items.map((i) => i.variantId)
			)
		);
	const byId = new Map(vars.map((x) => [x.id, x]));
	const lines = newestFirst(items.map((i) => ({ ...i, variant: byId.get(i.variantId) ?? null })));

	const now = new Date(Date.now() + 5 * 3600_000); // Pakistan time
	const date = now.toLocaleDateString('en-GB', {
		day: 'numeric',
		month: 'long',
		year: 'numeric',
		timeZone: 'UTC'
	});
	const pdf = await packingListPdf(
		lines.map((l) => ({
			title: l.variant?.productTitle ?? 'Item',
			variant: l.variant?.variantTitle ?? null,
			imageUrl: l.variant?.imageUrl ?? null,
			qty: l.qty,
			weightG: l.unitWeightG
		})),
		{ date, trackingId: batch.trackingId, shippingMark: batch.shippingMark }
	);
	return new Response(new Uint8Array(pdf), {
		headers: {
			'content-type': 'application/pdf',
			'content-disposition': `attachment; filename="packing-list-${now.toISOString().slice(0, 10)}.pdf"`,
			'cache-control': 'no-store'
		}
	});
};

export const config = { maxDuration: 60 };
