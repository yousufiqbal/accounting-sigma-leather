/**
 * Stock ledger + import batches (SPEC.md §3 "Imports", §5).
 *
 * Landed unit cost = unit price × FX (PKR: as-is)
 *                  + unit kg × transport rate/kg
 *                  + share of extra batch costs (by goods value).
 * Landing a batch:
 *   0. claims the batch (status → 'landing'; a second click is refused) and saves the
 *      pre-receipt on-hand snapshot, so a retry after a failure reuses it,
 *   1. reads live Shopify on-hand (first attempt only),
 *   2. freezes cost snapshots of everything sold so far at the old cost,
 *   3. new avg = (on_hand × old + qty × landed) / (on_hand + qty),
 *   4. pushes +qty (reason "received", idempotent per batch) and new cost to Shopify,
 *   5. writes receipt movements + cost history and marks the batch landed.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, schema } from './db/index.js';
import { gidId, shopifyGql } from './shopify.js';
import { ddpCost, goodsCost, pushWeights } from './costing.js';

const v = schema.variants;

// ─── Opening stock ─────────────────────────────────────────────────────────────

/** One-time: Shopify on-hand today becomes the opening stock (cutover). */
export async function recordOpeningStock() {
	const [{ n }] = await db
		.select({ n: sql<number>`count(*)` })
		.from(schema.stockMovements)
		.where(eq(schema.stockMovements.type, 'opening'));
	if (n > 0) throw new Error('Opening stock is already recorded.');
	const rows = await db
		.select({ id: v.id, onHand: v.shopifyOnHand, avgCost: v.avgCost })
		.from(v)
		.where(sql`${v.shopifyOnHand} > 0`);
	const at = new Date().toISOString();
	const stmts = rows.map((r) =>
		db.insert(schema.stockMovements).values({
			variantId: r.id,
			at,
			qtyDelta: r.onHand!,
			type: 'opening',
			unitCost: r.avgCost,
			reason: 'Shopify on-hand at cutover'
		})
	);
	for (let i = 0; i < stmts.length; i += 100) {
		const chunk = stmts.slice(i, i + 100);
		await db.batch(chunk as [(typeof chunk)[0], ...typeof chunk]);
	}
	return { variants: rows.length, units: rows.reduce((s, r) => s + (r.onHand ?? 0), 0) };
}

// ─── Batch maths ───────────────────────────────────────────────────────────────

type Batch = typeof schema.importBatches.$inferSelect;
type Item = typeof schema.batchItems.$inferSelect;
type Cost = typeof schema.batchCosts.$inferSelect;

/**
 * Landed cost per piece:
 *   goods  = unit price × FX (PKR: as-is)
 *   transport = either per kg (billed box weight × rate/kg — the China forwarder) or one fixed
 *               bill (e.g. local carriage); before the box weight is known, per-kg transport is
 *               estimated as unit weight × rate and the purchase is "transport pending"
 *   china     = supplier → forwarder shipping inside China (yuan, at the purchase rate),
 *               shared by weight (by value if not every item has a weight); counted in transport
 *   extra     = other shipment costs
 *   fee       = card / foreign-currency handling fee (USD × its PKR rate), shared by goods value
 *               (it is charged on the amount paid)
 * Transport and extras are split by weight (a fixed bill can choose goods value instead). When
 * not every item has a weight, by value — so no item ends up without a share; no value: by pieces.
 */
export function priceBatch(batch: Batch, items: Item[], costs: Cost[]) {
	const fx = batch.currency === 'PKR' ? 10_000 : batch.fxRateX10000;
	const itemWeight = items.reduce((t, it) => t + it.unitWeightG * it.qty, 0);
	const goodsTotal = items.reduce(
		(t, it) => t + goodsCost(it.unitPriceForeignMinor, batch.currency, fx) * it.qty,
		0
	);
	const billed = batch.billedWeightG ?? null;
	const fixed = batch.ddpTotal !== null;
	const ddpTotal = fixed
		? batch.ddpTotal!
		: billed !== null
			? Math.round((billed * batch.ddpRatePerKg) / 1000)
			: null;
	const ddpPending = !fixed && ddpTotal === null && batch.ddpRatePerKg > 0;
	const extraTotal = costs.reduce((t, c) => t + c.amount, 0);

	const units = items.reduce((t, it) => t + it.qty, 0);
	/** What the purchase asks for, and what is actually used (weight needs every item's weight). */
	const splitChosen: 'weight' | 'value' =
		fixed && batch.transportSplit === 'value' ? 'value' : 'weight';
	// Weight split needs every item weighed and some weight on the purchase (qty 0 lines add none).
	const allWeighed = items.length > 0 && items.every((it) => it.unitWeightG > 0) && itemWeight > 0;
	const split: 'weight' | 'value' | 'pieces' =
		splitChosen === 'weight' && allWeighed ? 'weight' : goodsTotal > 0 ? 'value' : 'pieces';
	/** One piece's share (0–1) of a shipment-wide cost; 0 when there is nothing to share over. */
	const share = (it: Item, goods: number) =>
		split === 'weight'
			? it.unitWeightG / itemWeight
			: split === 'value'
				? goods / goodsTotal
				: units > 0
					? 1 / units
					: 0;
	const safe = (n: number) => (Number.isFinite(n) ? n : 0);

	const chinaTotal =
		batch.currency === 'RMB' && batch.chinaShipMinor
			? goodsCost(batch.chinaShipMinor, 'RMB', fx)
			: 0;
	const chinaShare = (it: Item, goods: number) =>
		allWeighed
			? it.unitWeightG / itemWeight
			: goodsTotal > 0
				? goods / goodsTotal
				: units > 0
					? 1 / units
					: 0;

	const feeTotal =
		batch.cardFeeUsdCents && batch.cardFeeUsdRateX10000
			? Math.round((batch.cardFeeUsdCents * batch.cardFeeUsdRateX10000) / 10_000)
			: 0;
	const feeShare = (goods: number) =>
		goodsTotal > 0 ? goods / goodsTotal : units > 0 ? 1 / units : 0;

	const out = items.map((it) => {
		const goods = goodsCost(it.unitPriceForeignMinor, batch.currency, fx);
		const fee = Math.round(feeTotal * safe(feeShare(goods)));
		const forwarder =
			ddpTotal === null
				? ddpCost(it.unitWeightG, batch.ddpRatePerKg) // estimate until the box is weighed
				: Math.round(ddpTotal * safe(share(it, goods)));
		const china = Math.round(chinaTotal * safe(chinaShare(it, goods)));
		const ddp = forwarder + china; // the Transport column: both legs
		const extra = Math.round(extraTotal * safe(share(it, goods)));
		return { ...it, goods, china, ddp, extra, fee, landed: goods + ddp + extra + fee };
	});
	return {
		lines: out,
		totals: {
			units: out.reduce((t, l) => t + l.qty, 0),
			goods: goodsTotal,
			ddp: out.reduce((t, l) => t + l.ddp * l.qty, 0),
			/** Of which China shipping (supplier → forwarder). */
			china: out.reduce((t, l) => t + l.china * l.qty, 0),
			extra: extraTotal,
			/** Card handling fee (Rs) as shared over the items. */
			fee: out.reduce((t, l) => t + l.fee * l.qty, 0),
			landed: out.reduce((t, l) => t + l.landed * l.qty, 0),
			weightG: itemWeight
		},
		shipment: {
			billedWeightG: billed,
			ddpTotal,
			ddpPending,
			/** One fixed transport bill instead of weight × rate. */
			fixed,
			/** Transport entered (required before arrival): a fixed bill, or rate + box weight. */
			transportSet: fixed || (batch.ddpRatePerKg > 0 && billed !== null),
			/** How transport and extras are shared between items (chosen vs used). */
			splitChosen,
			split,
			/** Box weight vs item weights: cartons, packing, rounding. */
			overhead: billed !== null && itemWeight > 0 ? billed / itemWeight - 1 : null,
			itemsWithoutWeight: out.filter((l) => l.unitWeightG <= 0).length
		}
	};
}

export async function loadBatch(id: string) {
	const batch = await db.query.importBatches.findFirst({ where: eq(schema.importBatches.id, id) });
	if (!batch) return null;
	// In the order they were added (SQLite rowid grows with each insert).
	const items = await db
		.select()
		.from(schema.batchItems)
		.where(eq(schema.batchItems.batchId, id))
		.orderBy(sql`rowid`);
	const costs = await db.select().from(schema.batchCosts).where(eq(schema.batchCosts.batchId, id));
	return { batch, items, costs, ...priceBatch(batch, items, costs) };
}

// ─── Shopify helpers ───────────────────────────────────────────────────────────

async function primaryLocation() {
	const d = await shopifyGql<{ locations: { nodes: { id: string; isActive: boolean }[] } }>(
		`{ locations(first: 10) { nodes { id isActive } } }`
	);
	const loc = d.locations.nodes.find((l) => l.isActive);
	if (!loc) throw new Error('No active Shopify location.');
	return loc.id;
}

async function liveOnHand(inventoryItemIds: string[], locationId: string) {
	const out = new Map<string, number>();
	for (let i = 0; i < inventoryItemIds.length; i += 100) {
		const ids = inventoryItemIds.slice(i, i + 100).map((x) => `gid://shopify/InventoryItem/${x}`);
		const d = await shopifyGql<{
			nodes: ({
				id: string;
				inventoryLevel: { quantities: { quantity: number }[] } | null;
			} | null)[];
		}>(
			`query($ids: [ID!]!, $loc: ID!) { nodes(ids: $ids) { ... on InventoryItem {
				id inventoryLevel(locationId: $loc) { quantities(names: ["on_hand"]) { quantity } }
			} } }`,
			{ ids, loc: locationId }
		);
		for (const n of d.nodes)
			if (n) out.set(gidId(n.id), n.inventoryLevel?.quantities[0]?.quantity ?? 0);
	}
	return out;
}

async function pushReceipt(
	batchId: string,
	ref: string,
	changes: { inventoryItemId: string; delta: number }[],
	locationId: string
) {
	for (let i = 0; i < changes.length; i += 100) {
		const d = await shopifyGql<{
			inventoryAdjustQuantities: { userErrors: { field: string[]; message: string }[] };
		}>(
			`mutation($input: InventoryAdjustQuantitiesInput!, $key: String!) {
				inventoryAdjustQuantities(input: $input) @idempotent(key: $key) { userErrors { field message } }
			}`,
			{
				key: `sl-batch-${batchId}-${i / 100}`,
				input: {
					name: 'available',
					reason: 'received',
					referenceDocumentUri: `accounting-panel://import-batch/${encodeURIComponent(ref)}`,
					changes: changes.slice(i, i + 100).map((c) => ({
						inventoryItemId: `gid://shopify/InventoryItem/${c.inventoryItemId}`,
						locationId,
						delta: c.delta,
						changeFromQuantity: null
					}))
				}
			}
		);
		const errs = d.inventoryAdjustQuantities.userErrors;
		if (errs.length)
			throw new Error(`Shopify stock update: ${errs.map((e) => e.message).join('; ')}`);
	}
}

/** Set Shopify "cost per item" for many inventory items (25 per request, aliased). */
export async function pushCosts(items: { inventoryItemId: string; cost: number }[]) {
	const failed: string[] = [];
	for (let i = 0; i < items.length; i += 25) {
		const chunk = items.slice(i, i + 25);
		const body = chunk
			.map(
				(c, j) =>
					`m${j}: inventoryItemUpdate(id: "gid://shopify/InventoryItem/${c.inventoryItemId}", input: { cost: "${(c.cost / 100).toFixed(2)}" }) { userErrors { message } }`
			)
			.join('\n');
		const d = await shopifyGql<Record<string, { userErrors: { message: string }[] }>>(
			`mutation { ${body} }`
		);
		chunk.forEach((c, j) => {
			if (d[`m${j}`]?.userErrors.length) failed.push(c.inventoryItemId);
		});
	}
	return failed;
}

// ─── Land ──────────────────────────────────────────────────────────────────────

export async function landBatch(id: string, landedOn: string) {
	const b = await loadBatch(id);
	if (!b) throw new Error('Batch not found.');
	if (b.batch.status === 'landed') throw new Error('Already landed.');
	const retry = b.batch.status === 'landing';
	if (!b.lines.length) throw new Error('Add items first.');
	if (b.batch.currency !== 'PKR' && !b.batch.fxRateX10000)
		throw new Error('Enter the exchange rate.');
	if (b.lines.some((l) => l.qty <= 0 || l.unitPriceForeignMinor <= 0))
		throw new Error('Every item needs a quantity and a price.');
	if (!b.shipment.transportSet)
		throw new Error('Enter the transport first — per kg (rate and box weight) or a fixed bill.');
	if (!b.shipment.fixed && b.shipment.ddpTotal && b.shipment.itemsWithoutWeight)
		throw new Error(
			`${b.shipment.itemsWithoutWeight} items have no weight, so they would get no transport share. Enter their weights.`
		);

	const vars = await db
		.select()
		.from(v)
		.where(
			inArray(
				v.id,
				b.lines.map((l) => l.variantId)
			)
		);
	const byId = new Map(vars.map((x) => [x.id, x]));
	const missing = b.lines.filter((l) => !byId.get(l.variantId)?.inventoryItemId);
	if (missing.length)
		throw new Error(`${missing.length} items are not linked to Shopify — run a product sync.`);

	const { getSetting, setSetting } = await import('./settings.js');
	const snapKey = `landing:${id}`;
	if (!retry) {
		// Claim atomically: only one request can move draft/paid → landing.
		const claimed = await db
			.update(schema.importBatches)
			.set({ status: 'landing' })
			.where(
				and(
					eq(schema.importBatches.id, id),
					inArray(schema.importBatches.status, ['draft', 'paid'])
				)
			)
			.returning({ id: schema.importBatches.id });
		if (!claimed.length)
			throw new Error('This purchase is already being added — refresh the page.');
	}
	const locationId = await primaryLocation();
	// On-hand BEFORE this receipt. Saved on the first attempt; a retry must not re-read it
	// (Shopify may already include this batch's units).
	let snap = await getSetting<Record<string, number>>(snapKey);
	if (!snap) {
		try {
			snap = Object.fromEntries(
				await liveOnHand(
					vars.map((x) => x.inventoryItemId!),
					locationId
				)
			);
			await setSetting(snapKey, snap);
		} catch (e) {
			// Nothing pushed yet: release the claim so the user can simply try again.
			await db
				.update(schema.importBatches)
				.set({ status: b.batch.paidOn ? 'paid' : 'draft' })
				.where(eq(schema.importBatches.id, id));
			throw e;
		}
	}
	const onHand = new Map(Object.entries(snap));

	const at = new Date(`${landedOn}T12:00:00+05:00`).toISOString();
	const plan = b.lines.map((l) => {
		const x = byId.get(l.variantId)!;
		const have = Math.max(0, onHand.get(x.inventoryItemId!) ?? 0);
		// Unknown old cost → treat existing units as costing the same as this batch.
		const old = x.avgCost > 0 ? x.avgCost : l.landed;
		const newAvg = Math.round((have * old + l.qty * l.landed) / (have + l.qty));
		return { line: l, variant: x, have, newAvg };
	});

	// 1. Shopify first (idempotent key per batch → safe to retry if a later step fails).
	await pushReceipt(
		id,
		b.batch.ref,
		plan.map((p) => ({ inventoryItemId: p.variant.inventoryItemId!, delta: p.line.qty })),
		locationId
	);
	const costFailed = await pushCosts(
		plan.map((p) => ({ inventoryItemId: p.variant.inventoryItemId!, cost: p.newAvg }))
	);

	// 2. Local ledger.
	const now = new Date().toISOString();
	const stmts = [];
	for (const p of plan) {
		const x = p.variant;
		// Everything sold before this receipt keeps the old cost.
		stmts.push(
			db
				.update(schema.orderLines)
				.set({ costSnapshot: x.avgCost || null, costEstimated: x.costSource !== 'batch' })
				.where(and(eq(schema.orderLines.variantId, x.id), isNull(schema.orderLines.costSnapshot)))
		);
		stmts.push(
			db.insert(schema.stockMovements).values({
				variantId: x.id,
				at,
				qtyDelta: p.line.qty,
				type: 'receipt',
				unitCost: p.line.landed,
				reason: `Purchase ${b.batch.ref}`,
				refType: 'batch',
				refId: id
			}),
			db.insert(schema.costHistory).values({
				variantId: x.id,
				at,
				oldCost: x.avgCost,
				newCost: p.newAvg,
				reason: 'batch',
				refId: id
			}),
			db
				.update(v)
				.set({
					avgCost: p.newAvg,
					costSource: 'batch',
					shopifyCost: costFailed.includes(x.inventoryItemId!) ? x.shopifyCost : p.newAvg,
					// Add to the stored count, not the live one: the live count already includes
					// shipments the next stock check still has to explain (else they show as +N).
					shopifyOnHand: sql`coalesce(${v.shopifyOnHand}, 0) + ${p.line.qty}`,
					updatedAt: now
				})
				.where(eq(v.id, x.id)),
			db
				.update(schema.batchItems)
				.set({ landedUnitCost: p.line.landed, haveAtLand: p.have, oldCostAtLand: x.avgCost })
				.where(eq(schema.batchItems.id, p.line.id))
		);
	}
	stmts.push(
		db
			.update(schema.importBatches)
			.set({ status: 'landed', landedOn })
			.where(eq(schema.importBatches.id, id))
	);
	stmts.push(db.delete(schema.settings).where(eq(schema.settings.key, snapKey)));
	// One batch = one transaction: the ledger is never half-written.
	await db.batch(stmts as [(typeof stmts)[0], ...typeof stmts]);

	// The weights entered on the purchase become the products' weights (Shopify first, then here).
	// After the stock is in: a failure here never undoes the arrival.
	const weightChanges = b.lines
		.filter((l) => l.unitWeightG > 0 && byId.get(l.variantId)?.weightG !== l.unitWeightG)
		.map((l) => ({ id: l.variantId, weightG: l.unitWeightG }));
	const w = await pushWeights(weightChanges).catch(() => ({
		done: 0,
		failed: weightChanges.length
	}));
	return {
		items: plan.length,
		units: b.totals.units,
		costFailed: costFailed.length,
		weightsDone: w.done,
		weightsFailed: w.failed
	};
}

// ─── Correct an arrived purchase ──────────────────────────────────────────────

export type CorrectionInput = {
	/** Changed lines only. Price in minor units of the purchase currency, weight in grams. */
	rows: { id: string; qty: number; price: number; weight: number }[];
	/** New transport, or null to keep it. */
	ship: {
		mode: 'perkg' | 'fixed';
		billedKg: number | null;
		rate: number;
		bill: number | null;
		split: 'weight' | 'value';
		china: number | null;
		/** Card fee in USD and its PKR rate. */
		fee: number | null;
		feeRate: number | null;
	} | null;
};

const avgOf = (have: number, old: number, qty: number, landed: number) =>
	have + qty > 0 ? Math.round((have * old + qty * landed) / (have + qty)) : old;

/**
 * Purchases that arrived before `have_at_land` was saved: the stock on hand at arrival is the
 * whole number that reproduces the average cost recorded then. null = can't tell.
 */
function deriveHave(qty: number, landed: number, oldEff: number, newAvg: number) {
	const guess = newAvg !== oldEff ? (qty * (landed - newAvg)) / (newAvg - oldEff) : 0;
	let have: number | null = null;
	let best = Infinity;
	for (let n = 0; n <= 5000; n++)
		if (avgOf(n, oldEff, qty, landed) === newAvg && Math.abs(n - guess) < best) {
			best = Math.abs(n - guess);
			have = n;
		}
	return have;
}

/**
 * What correcting an arrived purchase would change: per line the stock difference and the
 * average cost before → after. Lines bought again in a later arrived purchase can't change
 * (their later averages would all need redoing).
 */
export async function planCorrection(id: string, input: CorrectionInput) {
	const b = await loadBatch(id);
	if (!b) throw new Error('Purchase not found.');
	if (b.batch.status !== 'landed') throw new Error('Only arrived purchases can be corrected.');
	const rowsBy = new Map(input.rows.map((r) => [r.id, r]));
	const items2 = b.items.map((i) => {
		const r = rowsBy.get(i.id);
		return r ? { ...i, qty: r.qty, unitPriceForeignMinor: r.price, unitWeightG: r.weight } : i;
	});
	const s = input.ship;
	const batch2 = !s
		? b.batch
		: {
				...b.batch,
				chinaShipMinor: s.china ? Math.round(s.china * 100) : null,
				cardFeeUsdCents: s.fee ? Math.round(s.fee * 100) : null,
				cardFeeUsdRateX10000: s.fee && s.feeRate ? Math.round(s.feeRate * 10_000) : null,
				...(s.mode === 'fixed'
					? { ddpTotal: Math.round((s.bill ?? 0) * 100), transportSplit: s.split }
					: {
							ddpTotal: null,
							billedWeightG: s.billedKg === null ? null : Math.round(s.billedKg * 1000),
							ddpRatePerKg: Math.round(s.rate * 100)
						})
			};
	if (batch2.cardFeeUsdCents && !batch2.cardFeeUsdRateX10000)
		throw new Error('Enter the dollar rate for the card fee.');
	const after = priceBatch(batch2, items2, b.costs);
	if (!after.shipment.transportSet)
		throw new Error('Enter the transport — per kg (rate and box weight) or a fixed bill.');
	if (!after.shipment.fixed && after.shipment.ddpTotal && after.shipment.itemsWithoutWeight)
		throw new Error(
			`${after.shipment.itemsWithoutWeight} items have no weight. Enter their weights.`
		);

	const variantIds = b.items.map((i) => i.variantId);
	const [landed] = (await db.all(sql`
		select min(created_at) as at from stock_movements
		where type = 'receipt' and ref_id = ${id}`)) as { at: string | null }[];
	const landedAt = landed?.at ?? '';
	const list = JSON.stringify(variantIds);
	const later = new Set(
		(
			(await db.all(sql`
				select distinct variant_id as id from stock_movements
				where type = 'receipt' and ref_id != ${id} and created_at > ${landedAt}
					and variant_id in (select value from json_each(${list}))`)) as { id: string }[]
		).map((r) => r.id)
	);
	const hist = new Map(
		(await db.select().from(schema.costHistory).where(eq(schema.costHistory.refId, id))).map(
			(h) => [h.variantId, h]
		)
	);
	const vars = new Map(
		(await db.select().from(v).where(inArray(v.id, variantIds))).map((x) => [x.id, x])
	);
	// Stock changes recorded since arrival (cleared when Shopify was already fixed by hand).
	const changes = (await db.all(sql`
		select id, variant_id as variantId, qty_delta as qty, reason from stock_movements
		where type = 'variance' and created_at > ${landedAt}
			and variant_id in (select value from json_each(${list}))
		order by created_at desc`)) as {
		id: string;
		variantId: string;
		qty: number;
		reason: string | null;
	}[];

	const blocked: string[] = [];
	const lines = after.lines.map((l2) => {
		const l = b.lines.find((x) => x.id === l2.id)!;
		const x = vars.get(l.variantId);
		const h = hist.get(l.variantId);
		const title = x
			? `${x.productTitle}${x.variantTitle ? ` · ${x.variantTitle}` : ''}`
			: 'Deleted product';
		const old = l.oldCostAtLand ?? h?.oldCost ?? 0;
		const oldEff = old > 0 ? old : l.landedUnitCost;
		const have =
			l.haveAtLand ?? (h ? deriveHave(l.qty, l.landedUnitCost, oldEff, h.newCost) : null);
		const prevAvg = have === null ? null : avgOf(have, oldEff, l.qty, l.landedUnitCost);
		const newAvg = have === null ? null : avgOf(have, old > 0 ? old : l2.landed, l2.qty, l2.landed);
		const qtyDelta = l2.qty - l.qty;
		const touched =
			qtyDelta !== 0 ||
			l2.unitPriceForeignMinor !== l.unitPriceForeignMinor ||
			l2.unitWeightG !== l.unitWeightG ||
			l2.landed !== l.landedUnitCost;
		const avgNow = x?.avgCost ?? 0;
		if (touched) {
			if (!x?.inventoryItemId) blocked.push(`${title}: not linked to Shopify`);
			else if (later.has(l.variantId))
				blocked.push(`${title}: bought again in a later purchase that has arrived`);
			else if (have === null || prevAvg === null)
				blocked.push(`${title}: can't work out the stock it was added to`);
			else if (avgNow !== prevAvg) blocked.push(`${title}: its cost changed after this purchase`);
		}
		const match =
			qtyDelta !== 0
				? (changes.find((c) => c.variantId === l.variantId && c.qty === qtyDelta) ?? null)
				: null;
		return {
			id: l.id,
			variantId: l.variantId,
			inventoryItemId: x?.inventoryItemId ?? null,
			title,
			imageUrl: x?.imageUrl ?? null,
			touched,
			qty: [l.qty, l2.qty] as [number, number],
			price: [l.unitPriceForeignMinor, l2.unitPriceForeignMinor] as [number, number],
			weight: [l.unitWeightG, l2.unitWeightG] as [number, number],
			landed: [l.landedUnitCost, l2.landed] as [number, number],
			avg: [avgNow, newAvg ?? avgNow] as [number, number],
			qtyDelta,
			have,
			old,
			shopifyWeight: x?.weightG ?? null,
			shopifyCostSynced: x ? x.shopifyCost === x.avgCost : false,
			match
		};
	});
	return {
		batch: b.batch,
		batch2,
		lines,
		changed: lines.filter((l) => l.touched),
		blocked,
		totals: { before: b.totals, after: after.totals }
	};
}

/**
 * Apply a correction. Shopify gets only the stock differences (unless it was already fixed by
 * hand — then the matching stock changes in the inbox are cleared instead) and the new costs.
 */
export async function applyCorrection(id: string, input: CorrectionInput, shopifyFixed: boolean) {
	const p = await planCorrection(id, input);
	if (p.blocked.length) throw new Error(p.blocked.join('\n'));
	if (!p.changed.length && !input.ship) throw new Error('Nothing changed.');
	const moved = p.changed.filter((l) => l.qtyDelta !== 0);

	// 1. Shopify stock: only the differences.
	if (!shopifyFixed && moved.length) {
		const locationId = await primaryLocation();
		const d = await shopifyGql<{
			inventoryAdjustQuantities: { userErrors: { message: string }[] };
		}>(
			`mutation($input: InventoryAdjustQuantitiesInput!, $key: String!) {
				inventoryAdjustQuantities(input: $input) @idempotent(key: $key) { userErrors { message } }
			}`,
			{
				key: `sl-correct-${id}-${crypto.randomUUID()}`,
				input: {
					name: 'available',
					reason: 'correction',
					referenceDocumentUri: `accounting-panel://import-batch/${encodeURIComponent(p.batch.ref)}`,
					changes: moved.map((l) => ({
						inventoryItemId: `gid://shopify/InventoryItem/${l.inventoryItemId}`,
						locationId,
						delta: l.qtyDelta,
						changeFromQuantity: null
					}))
				}
			}
		);
		const errs = d.inventoryAdjustQuantities.userErrors;
		if (errs.length)
			throw new Error(`Shopify stock update: ${errs.map((e) => e.message).join('; ')}`);
	}
	// 2. Costs in Shopify.
	const costMoved = p.changed.filter((l) => l.avg[1] !== l.avg[0] && l.inventoryItemId);
	const costFailed = new Set(
		await pushCosts(costMoved.map((l) => ({ inventoryItemId: l.inventoryItemId!, cost: l.avg[1] })))
	);

	// 3. Local ledger, in one transaction.
	const now = new Date().toISOString();
	const fmt = (n: number) => (n / 100).toLocaleString('en-PK', { maximumFractionDigits: 2 });
	const sym = p.batch.currency === 'PKR' ? 'Rs ' : '¥';
	const summary: string[] = [];
	const stmts = [];
	for (const l of p.lines) {
		stmts.push(
			db
				.update(schema.batchItems)
				.set({
					qty: l.qty[1],
					unitPriceForeignMinor: l.price[1],
					unitWeightG: l.weight[1],
					landedUnitCost: l.landed[1],
					...(l.have !== null ? { haveAtLand: l.have, oldCostAtLand: l.old } : {})
				})
				.where(eq(schema.batchItems.id, l.id))
		);
		if (!l.touched) continue;
		const bits: string[] = [];
		if (l.qtyDelta) bits.push(`qty ${l.qty[0]} → ${l.qty[1]}`);
		if (l.price[0] !== l.price[1])
			bits.push(`price ${sym}${fmt(l.price[0])} → ${sym}${fmt(l.price[1])}`);
		if (l.weight[0] !== l.weight[1]) bits.push(`weight ${l.weight[0]} g → ${l.weight[1]} g`);
		if (l.avg[0] !== l.avg[1]) bits.push(`cost Rs ${fmt(l.avg[0])} → Rs ${fmt(l.avg[1])}`);
		if (bits.length) summary.push(`${l.title}: ${bits.join(', ')}`);
		stmts.push(
			db
				.update(schema.stockMovements)
				.set({ qtyDelta: l.qty[1], unitCost: l.landed[1] })
				.where(
					and(
						eq(schema.stockMovements.refId, id),
						eq(schema.stockMovements.type, 'receipt'),
						eq(schema.stockMovements.variantId, l.variantId)
					)
				),
			db
				.update(schema.costHistory)
				.set({ newCost: l.avg[1] })
				.where(
					and(eq(schema.costHistory.refId, id), eq(schema.costHistory.variantId, l.variantId))
				),
			db
				.update(v)
				.set({
					avgCost: l.avg[1],
					...(l.shopifyCostSynced && !costFailed.has(l.inventoryItemId!)
						? { shopifyCost: l.avg[1] }
						: {}),
					// Keep the stored count in step with Shopify so the next stock check doesn't flag
					// it. (Fixed by hand and already seen by a check: that inbox row is cleared instead.)
					...(l.qtyDelta && !(shopifyFixed && l.match)
						? { shopifyOnHand: sql`coalesce(${v.shopifyOnHand}, 0) + ${l.qtyDelta}` }
						: {}),
					updatedAt: now
				})
				.where(eq(v.id, l.variantId))
		);
		if (shopifyFixed && l.match)
			stmts.push(db.delete(schema.stockMovements).where(eq(schema.stockMovements.id, l.match.id)));
	}
	if (input.ship) {
		const b2 = p.batch2;
		stmts.push(
			db
				.update(schema.importBatches)
				.set({
					ddpTotal: b2.ddpTotal,
					billedWeightG: b2.billedWeightG,
					ddpRatePerKg: b2.ddpRatePerKg,
					transportSplit: b2.transportSplit,
					chinaShipMinor: b2.chinaShipMinor,
					cardFeeUsdCents: b2.cardFeeUsdCents,
					cardFeeUsdRateX10000: b2.cardFeeUsdRateX10000
				})
				.where(eq(schema.importBatches.id, id))
		);
		if (p.totals.before.ddp !== p.totals.after.ddp)
			summary.unshift(`Transport: Rs ${fmt(p.totals.before.ddp)} → Rs ${fmt(p.totals.after.ddp)}`);
		if (p.totals.before.fee !== p.totals.after.fee)
			summary.unshift(`Card fee: Rs ${fmt(p.totals.before.fee)} → Rs ${fmt(p.totals.after.fee)}`);
	}
	stmts.push(
		db.insert(schema.batchCorrections).values({
			batchId: id,
			summary: JSON.stringify({ lines: summary, shopifyFixed: shopifyFixed && moved.length > 0 })
		})
	);
	await db.batch(stmts as [(typeof stmts)[0], ...typeof stmts]);
	const { updateBundleCosts } = await import('./costing.js');
	await updateBundleCosts();

	// 4. Weights entered on the purchase become the products' weights (as on arrival).
	const weightChanges = p.changed
		.filter(
			(l) => l.weight[1] > 0 && l.weight[0] !== l.weight[1] && l.shopifyWeight !== l.weight[1]
		)
		.map((l) => ({ id: l.variantId, weightG: l.weight[1] }));
	const w = await pushWeights(weightChanges).catch(() => ({
		done: 0,
		failed: weightChanges.length
	}));
	return {
		lines: p.changed.length,
		stockSent: shopifyFixed ? 0 : moved.length,
		cleared: shopifyFixed ? moved.filter((l) => l.match).length : 0,
		costFailed: costFailed.size,
		weightsFailed: w.failed
	};
}

// ─── Shopify stock check (SPEC.md §5) ──────────────────────────────────────────

export const VARIANCE_REASONS = ['returned', 'damaged', 'missing', 'count', 'ignore'] as const;
export type VarianceReason = (typeof VARIANCE_REASONS)[number];
/** Reasons that cost money (go to "Inventory write-offs"). */
export const WRITE_OFF_REASONS: VarianceReason[] = ['damaged', 'missing', 'count'];

/**
 * Compare Shopify on-hand before/after a sync. Changes not explained by orders fulfilled
 * in (lastCheck, anchor] land in the stock-changes inbox (type "variance", reason null).
 * `anchor` = when the orders sync that preceded this started.
 */
export async function recordStockChanges(
	before: Map<string, number | null>,
	after: Map<string, number>,
	anchor: string
) {
	const { getSetting, setSetting } = await import('./settings.js');
	const last = await getSetting<string>('stock_checked_at');
	await setSetting('stock_checked_at', anchor);
	if (!last) return { baseline: true, changes: 0 };

	// Shipped = fulfillment lines created in the window, minus ones cancelled in it (stock back).
	// Orders synced before fulfillment lines were stored fall back to their current line qty.
	const shipped = (await db.all(sql`
		select id, sum(qty) as qty from (
			select f.variant_id as id, f.qty as qty
			from fulfillment_lines f join orders o on o.id = f.order_id
			where f.created_at > ${last} and f.created_at <= ${anchor}
				and f.status not in ('ERROR', 'FAILURE') and o.test = 0 and f.variant_id is not null
			union all
			select f.variant_id, -f.qty
			from fulfillment_lines f join orders o on o.id = f.order_id
			where f.cancelled_at > ${last} and f.cancelled_at <= ${anchor}
				and o.test = 0 and f.variant_id is not null
			union all
			select l.variant_id, l.qty
			from order_lines l join orders o on o.id = l.order_id
			where o.fulfilled_at > ${last} and o.fulfilled_at <= ${anchor}
				and o.cancelled_at is null and o.test = 0 and l.variant_id is not null
				and not exists (select 1 from fulfillment_lines f where f.order_id = o.id)
		) group by id`)) as { id: string; qty: number }[];
	const shippedBy = new Map(shipped.map((s) => [s.id, s.qty]));

	const vrows = await db.select({ id: v.id, avgCost: v.avgCost, status: v.status }).from(v);
	const costs = new Map(vrows.map((x) => [x.id, x.avgCost]));
	const inactive = new Set(vrows.filter((x) => x.status !== 'ACTIVE').map((x) => x.id));
	const rows = [];
	for (const [id, now] of after) {
		const was = before.get(id);
		if (was === undefined || was === null) continue; // new variant
		if (inactive.has(id)) continue; // draft/archived leftovers: not tracked
		const unexplained = now - was + (shippedBy.get(id) ?? 0);
		if (unexplained === 0) continue;
		rows.push({
			variantId: id,
			at: anchor,
			qtyDelta: unexplained,
			type: 'variance' as const,
			unitCost: costs.get(id) ?? 0,
			refType: 'shopify_check',
			refId: `${last}..${anchor}`
		});
	}
	for (let i = 0; i < rows.length; i += 100)
		await db.insert(schema.stockMovements).values(rows.slice(i, i + 100));
	return { baseline: false, changes: rows.length };
}

export async function classifyStockChanges(ids: string[], reason: VarianceReason) {
	if (!ids.length) return 0;
	const r = await db
		.update(schema.stockMovements)
		.set({ reason })
		.where(and(inArray(schema.stockMovements.id, ids), eq(schema.stockMovements.type, 'variance')))
		.returning({ id: schema.stockMovements.id });
	return r.length;
}

/** Value of goods out of the warehouse but not final yet, and paid purchases not arrived. */
export async function stockElsewhere() {
	const [withCourier] = (await db.all(sql`
		select coalesce(sum(l.qty * coalesce(l.cost_snapshot_paisa, v.avg_cost_paisa, 0)), 0) as value,
			coalesce(sum(l.qty), 0) as units
		from order_lines l
		left join variants v on v.id = l.variant_id
		where l.order_id in (
			select order_id from shipments
			where status in ('booked', 'in_transit') and order_id is not null and match_status != 'excluded'
		) and l.qty > 0`)) as { value: number; units: number }[];
	const paid = await db
		.select({ id: schema.importBatches.id })
		.from(schema.importBatches)
		.where(eq(schema.importBatches.status, 'paid'));
	let onTheWay = 0,
		onTheWayUnits = 0;
	for (const b of paid) {
		const x = await loadBatch(b.id);
		if (x) {
			onTheWay += x.totals.landed;
			onTheWayUnits += x.totals.units;
		}
	}
	return { withCourier, onTheWay: { value: onTheWay, units: onTheWayUnits } };
}
