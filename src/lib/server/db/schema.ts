/**
 * Database schema. See SPEC.md §3.
 * Conventions:
 * - Money: integer paisa (`*_paisa`). Never floats.
 * - Timestamps: ISO-8601 text with offset (Asia/Karachi where it matters).
 * - Shopify ids: numeric part of the GID, stored as text (exceeds 2^53 safely as text).
 */
import { sql } from 'drizzle-orm';
import {
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
	uniqueIndex
} from 'drizzle-orm/sqlite-core';

const id = () =>
	text('id')
		.primaryKey()
		.$defaultFn(() => crypto.randomUUID());
const createdAt = () =>
	text('created_at')
		.notNull()
		.default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);
const money = (name: string) => integer(name).notNull().default(0);

// ─── Catalog & cost ────────────────────────────────────────────────────────────

export const variants = sqliteTable(
	'variants',
	{
		id: text('id').primaryKey(), // shopify variant id
		productId: text('product_id').notNull(),
		productTitle: text('product_title').notNull(),
		variantTitle: text('variant_title'),
		sku: text('sku'),
		inventoryItemId: text('inventory_item_id'),
		status: text('status'), // ACTIVE / DRAFT / ARCHIVED (Shopify) or DELETED (gone from Shopify, set by sync)
		weightG: integer('weight_g'),
		imageUrl: text('image_url'),
		/** Shopify bundle (requiresComponents): stock/cost come from its component products. */
		/** Variant order inside its product, as in Shopify (1, 2, 3…). */
		position: integer('position'),
		/** Last "expected back" date pushed to Shopify (custom.expected_arrival), YYYY-MM-DD. */
		expectedArrival: text('expected_arrival'),
		isBundle: integer('is_bundle', { mode: 'boolean' }), // variant image, else product's main image (Shopify CDN)
		price: money('price_paisa'),
		avgCost: money('avg_cost_paisa'),
		/** none = no cost yet · estimated = China price estimate · shopify = trusted Shopify cost · batch = from a landed import */
		costSource: text('cost_source', { enum: ['none', 'estimated', 'shopify', 'batch'] })
			.notNull()
			.default('none'),
		estCnPriceMinor: integer('est_cn_price_minor'), // for opening estimate, e.g. RMB fen
		estCurrency: text('est_currency', { enum: ['RMB', 'PKR'] }),
		/** Transport per piece override (paisa). null = weight × transport rate (0 for PKR); 0 = local, none. */
		estDdp: integer('est_ddp_paisa'),
		/** Computed estimate: RMB price × FX + kg × transport rate (PKR price as-is). */
		estCost: integer('est_cost_paisa'),
		/** Owner confirmed the Shopify "cost per item" is a correct landed cost. */
		shopifyCostOk: integer('shopify_cost_ok', { mode: 'boolean' }).notNull().default(false),
		shopifyCost: integer('shopify_cost_paisa'), // "cost per item" currently set in Shopify
		shopifyOnHand: integer('shopify_on_hand'),
		shopifySyncedAt: text('shopify_synced_at'),
		updatedAt: text('updated_at')
	},
	(t) => [index('variants_product_idx').on(t.productId), index('variants_sku_idx').on(t.sku)]
);

/** Prices changed from the Pricing page (pushed to Shopify). */
export const priceChanges = sqliteTable(
	'price_changes',
	{
		id: id(),
		variantId: text('variant_id').notNull(),
		at: text('at').notNull(),
		oldPrice: money('old_price_paisa'),
		newPrice: money('new_price_paisa'),
		costAtChange: money('cost_paisa'),
		createdAt: createdAt()
	},
	(t) => [index('price_changes_variant_idx').on(t.variantId)]
);

export const costHistory = sqliteTable('cost_history', {
	id: id(),
	variantId: text('variant_id').notNull(),
	at: text('at').notNull(),
	oldCost: money('old_cost_paisa'),
	newCost: money('new_cost_paisa'),
	reason: text('reason', { enum: ['opening', 'batch', 'manual'] }).notNull(),
	refId: text('ref_id'),
	createdAt: createdAt()
});

// ─── Purchases (China imports and local buys) ──────────────────────────────────────────────────

export const importBatches = sqliteTable('import_batches', {
	id: id(),
	ref: text('ref').notNull(),
	supplier: text('supplier'),
	currency: text('currency', { enum: ['RMB', 'USD', 'PKR'] })
		.notNull()
		.default('RMB'),
	fxRateX10000: integer('fx_rate_x10000').notNull().default(0), // PKR per 1 unit × 10^4
	ddpRatePerKg: money('ddp_rate_per_kg_paisa'),
	/** Actual box weight the forwarder billed (grams). null = transport pending. */
	billedWeightG: integer('billed_weight_g'),
	/** Fixed transport bill (paisa); null = per kg (billed weight × rate). */
	ddpTotal: integer('ddp_total_paisa'),
	/** Fixed bill: share it by item weight or by goods value (null = weight). */
	transportSplit: text('transport_split', { enum: ['weight', 'value'] }),
	/** Yuan purchases: supplier → forwarder shipping inside China (fen); null = none. */
	chinaShipMinor: integer('china_ship_minor'),
	/** Card / foreign-currency handling fee charged when paying, in US cents; null = none. */
	cardFeeUsdCents: integer('card_fee_usd_cents'),
	/** PKR per 1 USD × 10^4 for the card fee. */
	cardFeeUsdRateX10000: integer('card_fee_usd_rate_x10000'),
	/** Printed on the supplier's packing list: courier tracking ID(s) and the forwarder's mark. */
	trackingId: text('tracking_id'),
	shippingMark: text('shipping_mark'),
	/** Days from "ordered on" (paid_on) to expected arrival; drives the shop's "expected back" date. */
	expectedDays: integer('expected_days'),
	status: text('status', { enum: ['draft', 'paid', 'landing', 'landed'] })
		.notNull()
		.default('draft'),
	paidOn: text('paid_on'),
	landedOn: text('landed_on'),
	notes: text('notes'),
	createdAt: createdAt()
});

export const batchItems = sqliteTable('batch_items', {
	id: id(),
	batchId: text('batch_id').notNull(),
	variantId: text('variant_id').notNull(),
	qty: integer('qty').notNull(),
	unitPriceForeignMinor: integer('unit_price_foreign_minor').notNull().default(0),
	unitWeightG: integer('unit_weight_g').notNull().default(0),
	landedUnitCost: money('landed_unit_cost_paisa'),
	// Saved at arrival so the purchase can be corrected later (average cost needs them).
	haveAtLand: integer('have_at_land'), // on hand just before this purchase arrived
	oldCostAtLand: integer('old_cost_at_land_paisa') // average cost just before it arrived
});

/** Changes made to a purchase after it arrived (what changed, as readable lines). */
export const batchCorrections = sqliteTable('batch_corrections', {
	id: id(),
	batchId: text('batch_id').notNull(),
	createdAt: createdAt(),
	summary: text('summary').notNull() // json: { lines: string[], shopifyFixed: boolean }
});

export const batchCosts = sqliteTable('batch_costs', {
	id: id(),
	batchId: text('batch_id').notNull(),
	type: text('type', { enum: ['ddp_cargo', 'local_cartage', 'other'] }).notNull(),
	amount: money('amount_paisa'),
	alloc: text('alloc', { enum: ['weight', 'value', 'qty'] })
		.notNull()
		.default('weight'),
	note: text('note')
});

// ─── Stock ledger ──────────────────────────────────────────────────────────────

export const stockMovements = sqliteTable(
	'stock_movements',
	{
		id: id(),
		variantId: text('variant_id').notNull(),
		at: text('at').notNull(),
		qtyDelta: integer('qty_delta').notNull(),
		type: text('type', {
			enum: ['opening', 'receipt', 'shipped', 'returned', 'adjust', 'variance']
		}).notNull(),
		unitCost: money('unit_cost_paisa'),
		reason: text('reason'),
		refType: text('ref_type'),
		refId: text('ref_id'),
		createdAt: createdAt()
	},
	(t) => [index('stock_variant_at_idx').on(t.variantId, t.at)]
);

// ─── Sales ─────────────────────────────────────────────────────────────────────

export const orders = sqliteTable(
	'orders',
	{
		id: text('id').primaryKey(), // shopify order id
		name: text('name').notNull(), // "2657"
		createdAt: text('created_at').notNull(),
		cancelledAt: text('cancelled_at'),
		financialStatus: text('financial_status'),
		fulfillmentStatus: text('fulfillment_status'),
		gateways: text('gateways'), // json array
		isPrepaid: integer('is_prepaid', { mode: 'boolean' }).notNull().default(false),
		/** Σ original unit price × current qty (before any discount). */
		grossSales: money('gross_sales_paisa'),
		/** Shopify current subtotal (after line discounts, before shipping). */
		subtotal: money('subtotal_paisa'),
		totalDiscounts: money('total_discounts_paisa'), // line-item discounts (prepaid + other)
		prepaidDiscount: money('prepaid_discount_paisa'), // the 5% advance-payment discount
		shippingCharged: money('shipping_charged_paisa'), // after shipping discounts
		total: money('total_paisa'), // current total (after edits/removals)
		refunded: money('refunded_paisa'),
		outstanding: money('outstanding_paisa'), // still to collect (COD part)
		discountCodes: text('discount_codes'), // json [{kind,label,value,amount}]
		tags: text('tags'), // json array
		fulfilledAt: text('fulfilled_at'),
		/** First tracking number on any fulfilment; null = shipped without tracking (pickup, TCS…). */
		fulfillmentTracking: text('fulfillment_tracking'),
		/** Shopify customer (numeric id); null = no customer on the order. */
		customerId: text('customer_id'),
		test: integer('test', { mode: 'boolean' }).notNull().default(false),
		shopifyUpdatedAt: text('shopify_updated_at'),
		updatedAt: text('updated_at')
	},
	(t) => [
		uniqueIndex('orders_name_idx').on(t.name),
		index('orders_created_idx').on(t.createdAt),
		index('orders_customer_idx').on(t.customerId)
	]
);

/** What a Shopify bundle (requiresComponents variant) is made of. Its cost = Σ component cost × qty. */
export const bundleComponents = sqliteTable(
	'bundle_components',
	{
		bundleId: text('bundle_id').notNull(),
		componentId: text('component_id').notNull(),
		qty: integer('qty').notNull()
	},
	(t) => [primaryKey({ columns: [t.bundleId, t.componentId] })]
);

/** Shopify customers (only what's needed: name, phone, city). */
export const customers = sqliteTable('customers', {
	id: text('id').primaryKey(), // shopify customer id
	name: text('name'),
	phone: text('phone'),
	city: text('city'),
	updatedAt: text('updated_at')
});

export const orderLines = sqliteTable(
	'order_lines',
	{
		id: text('id').primaryKey(), // shopify line item id
		orderId: text('order_id').notNull(),
		variantId: text('variant_id'),
		sku: text('sku'),
		title: text('title').notNull(),
		qty: integer('qty').notNull(), // current quantity (after edits/removals)
		orderedQty: integer('ordered_qty'), // as originally ordered (cancelled orders have qty 0)
		unitPrice: money('unit_price_paisa'),
		lineDiscount: money('line_discount_paisa'),
		costSnapshot: integer('cost_snapshot_paisa'), // avg cost at fulfillment
		costEstimated: integer('cost_estimated', { mode: 'boolean' }).notNull().default(false)
	},
	(t) => [index('order_lines_order_idx').on(t.orderId)]
);

/**
 * Each Shopify fulfillment's lines: stock left the shelf at `createdAt`, and came back at
 * `cancelledAt` if the fulfillment was cancelled. Used to explain on-hand changes
 * (order_lines.qty can't: an item removed after a cancelled fulfillment shows qty 0).
 */
export const fulfillmentLines = sqliteTable(
	'fulfillment_lines',
	{
		id: text('id').primaryKey(), // shopify fulfillment line item id
		fulfillmentId: text('fulfillment_id').notNull(),
		orderId: text('order_id').notNull(),
		variantId: text('variant_id'),
		qty: integer('qty').notNull(),
		status: text('status').notNull(), // SUCCESS | CANCELLED | ERROR | FAILURE | …
		createdAt: text('created_at').notNull(),
		cancelledAt: text('cancelled_at') // first seen cancelled (Shopify's updatedAt then)
	},
	(t) => [index('fulfillment_lines_order_idx').on(t.orderId)]
);

// ─── Courier ───────────────────────────────────────────────────────────────────

export const statements = sqliteTable(
	'statements',
	{
		id: id(),
		courier: text('courier', { enum: ['postex', 'dex', 'manual'] }).notNull(),
		number: text('number').notNull(), // CPR-… / …NETOFF-…
		periodStart: text('period_start'),
		periodEnd: text('period_end'),
		statementDate: text('statement_date'),
		totalCod: money('total_cod_paisa'),
		totalPayable: money('total_payable_paisa'),
		createdAt: createdAt()
	},
	(t) => [uniqueIndex('statements_courier_number_idx').on(t.courier, t.number)]
);

export const shipments = sqliteTable(
	'shipments',
	{
		id: id(),
		courier: text('courier', { enum: ['postex', 'dex', 'manual'] }).notNull(),
		trackingNo: text('tracking_no').notNull(),
		originalTrackingNo: text('original_tracking_no'),
		orderRefRaw: text('order_ref_raw'),
		orderName: text('order_name'), // normalized Shopify order number, e.g. "2657"
		extraParcel: integer('extra_parcel', { mode: 'boolean' }).notNull().default(false), // "1326-2"
		orderId: text('order_id'),
		matchStatus: text('match_status', { enum: ['auto', 'manual', 'unmatched', 'excluded'] })
			.notNull()
			.default('unmatched'),
		status: text('status', {
			enum: ['booked', 'in_transit', 'delivered', 'returned', 'cancelled']
		}).notNull(),
		courierStatus: text('courier_status'), // raw status text
		bookedAt: text('booked_at'),
		pickupAt: text('pickup_at'),
		finalAt: text('final_at'), // delivered / returned date
		weightKg: text('weight_kg'),
		province: text('province'),
		city: text('city'),
		cod: money('cod_paisa'),
		fee: money('fee_paisa'),
		feeTax: money('fee_tax_paisa'),
		returnFee: money('return_fee_paisa'),
		returnFeeTax: money('return_fee_tax_paisa'),
		otherFees: money('other_fees_paisa'),
		itwh: money('itwh_paisa'),
		stwh: money('stwh_paisa'),
		netPayable: money('net_payable_paisa'),
		feesEstimated: integer('fees_estimated', { mode: 'boolean' }).notNull().default(false),
		taxesEstimated: integer('taxes_estimated', { mode: 'boolean' }).notNull().default(false),
		statementId: text('statement_id'),
		settledAt: text('settled_at'),
		cprCheckedAt: text('cpr_checked_at'), // last PostEx payment-status check
		conflictNote: text('conflict_note'), // set when a source disagrees; needs review
		raw: text('raw'), // json of last source row
		createdAt: createdAt(),
		updatedAt: text('updated_at')
	},
	(t) => [
		uniqueIndex('shipments_courier_tracking_idx').on(t.courier, t.trackingNo),
		index('shipments_order_idx').on(t.orderId),
		index('shipments_order_name_idx').on(t.orderName),
		index('shipments_final_idx').on(t.finalAt),
		index('shipments_statement_idx').on(t.statementId)
	]
);

export const shipmentChanges = sqliteTable('shipment_changes', {
	id: id(),
	shipmentId: text('shipment_id').notNull(),
	at: createdAt(),
	source: text('source').notNull(), // api | file:<id> | manual
	diff: text('diff').notNull() // json { field: [old, new] }
});

export const payouts = sqliteTable('payouts', {
	id: id(),
	courier: text('courier', { enum: ['postex', 'dex', 'manual'] }).notNull(),
	receivedOn: text('received_on').notNull(),
	amount: money('amount_paisa'),
	bankRef: text('bank_ref'),
	note: text('note'),
	createdAt: createdAt()
});

export const payoutStatements = sqliteTable(
	'payout_statements',
	{
		payoutId: text('payout_id').notNull(),
		statementId: text('statement_id').notNull()
	},
	(t) => [primaryKey({ columns: [t.payoutId, t.statementId] })]
);

export const importFiles = sqliteTable('import_files', {
	id: id(),
	sha256: text('sha256').notNull().unique(),
	filename: text('filename').notNull(),
	courier: text('courier').notNull(),
	counts: text('counts'), // json
	importedAt: createdAt()
});

/** Parsed file awaiting the admin's confirm on the preview screen. */
export const pendingImports = sqliteTable('pending_imports', {
	id: id(),
	sha256: text('sha256').notNull(),
	filename: text('filename').notNull(),
	courier: text('courier').notNull(),
	payload: text('payload').notNull(), // json ParsedFile
	createdAt: createdAt()
});

// ─── Expenses ──────────────────────────────────────────────────────────────────

export const expenseCategories = sqliteTable('expense_categories', {
	id: id(),
	name: text('name').notNull().unique(),
	group: text('group', { enum: ['marketing', 'operating', 'other'] }).notNull(),
	archived: integer('archived', { mode: 'boolean' }).notNull().default(false)
});

export const expenses = sqliteTable(
	'expenses',
	{
		id: id(),
		date: text('date').notNull(), // YYYY-MM-DD
		categoryId: text('category_id').notNull(),
		amount: money('amount_paisa'), // PKR actually paid (what the P&L uses)
		usdCents: integer('usd_cents'), // optional: original USD amount (card payments)
		fxRateX10000: integer('fx_rate_x10000'), // optional: PKR per 1 USD × 10^4
		note: text('note'),
		recurringId: text('recurring_id'),
		createdAt: createdAt()
	},
	(t) => [index('expenses_date_idx').on(t.date)]
);

export const recurringExpenses = sqliteTable('recurring_expenses', {
	id: id(),
	categoryId: text('category_id').notNull(),
	amount: money('amount_paisa'),
	dayOfMonth: integer('day_of_month').notNull().default(1),
	note: text('note'),
	active: integer('active', { mode: 'boolean' }).notNull().default(true)
});

// ─── System ────────────────────────────────────────────────────────────────────

export const monthLocks = sqliteTable('month_locks', {
	month: text('month').primaryKey(), // YYYY-MM
	lockedAt: createdAt()
});

export const syncRuns = sqliteTable('sync_runs', {
	id: id(),
	kind: text('kind').notNull(), // postex | shopify_products | shopify_orders | reconcile
	startedAt: createdAt(),
	finishedAt: text('finished_at'),
	ok: integer('ok', { mode: 'boolean' }),
	summary: text('summary') // json
});

export const settings = sqliteTable('settings', {
	key: text('key').primaryKey(),
	value: text('value').notNull() // json
});

export const loginAttempts = sqliteTable('login_attempts', {
	ip: text('ip').primaryKey(),
	count: integer('count').notNull().default(0),
	windowStart: integer('window_start').notNull() // epoch ms
});

// ─── Restock ───────────────────────────────────────────────────────────────────
// A session is one pass through the catalogue (start → enter quantities product by product or in
// a table → finish), then a restock list grouped by air / sea shipment.

export const restockSessions = sqliteTable('restock_sessions', {
	id: id(),
	startedAt: text('started_at')
		.notNull()
		.$defaultFn(() => new Date().toISOString()),
	completedAt: text('completed_at'),
	totalProducts: integer('total_products').notNull().default(0)
});

export const restockItems = sqliteTable(
	'restock_items',
	{
		id: id(),
		sessionId: text('session_id').notNull(),
		productId: text('product_id').notNull(),
		variantId: text('variant_id').notNull(),
		productTitle: text('product_title').notNull(),
		variantTitle: text('variant_title'),
		sku: text('sku'),
		productImageUrl: text('product_image_url'),
		variantImageUrl: text('variant_image_url'),
		sales30: integer('sales_30').notNull().default(0),
		sales60: integer('sales_60').notNull().default(0),
		sales90: integer('sales_90').notNull().default(0),
		/** Snapshot at session start, for the record — views recompute from current stock. */
		currentStock: integer('current_stock').notNull().default(0),
		recAir: integer('rec_air').notNull().default(0),
		recSea: integer('rec_sea').notNull().default(0),
		actualRestock: integer('actual_restock'),
		restockMode: text('restock_mode', { enum: ['air', 'sea'] }),
		position: integer('position').notNull().default(0),
		variantPosition: integer('variant_position').notNull().default(0),
		orderedAt: text('ordered_at')
	},
	(t) => [index('restock_items_session_idx').on(t.sessionId, t.position)]
);

// ─── Back in stock ─────────────────────────────────────────────────────────────
// Storefront "Email me when available" sign-ups, one row per email + variant.
// waiting → sending (claimed by one sender, so a repeated webhook can't email twice)
// → notified | failed (back to waiting on retry) · unsubscribed.

export const backInStockRequests = sqliteTable(
	'back_in_stock_requests',
	{
		id: id(),
		email: text('email').notNull(), // lower-cased
		variantId: text('variant_id').notNull(), // shopify variant id (numeric part)
		productId: text('product_id').notNull(),
		productHandle: text('product_handle').notNull(),
		productTitle: text('product_title').notNull(),
		variantTitle: text('variant_title'),
		imageUrl: text('image_url'),
		pricePaisa: integer('price_paisa'),
		/** Marketing consent as given on the form (checkbox), with the exact wording shown. */
		marketingConsent: integer('marketing_consent', { mode: 'boolean' }).notNull().default(false),
		consentText: text('consent_text'),
		/** Result of adding the email to Shopify email marketing: subscribed | already | failed | null (no consent). */
		shopifyConsent: text('shopify_consent'),
		status: text('status', {
			enum: ['waiting', 'sending', 'notified', 'failed', 'unsubscribed']
		})
			.notNull()
			.default('waiting'),
		/** Secret for the unsubscribe link in the email. */
		token: text('token')
			.notNull()
			.$defaultFn(() => crypto.randomUUID().replaceAll('-', '')),
		createdAt: createdAt(),
		claimedAt: text('claimed_at'),
		notifiedAt: text('notified_at'),
		emailId: text('email_id'), // Resend id
		error: text('error')
	},
	(t) => [
		index('bis_variant_status_idx').on(t.variantId, t.status),
		index('bis_email_idx').on(t.email),
		uniqueIndex('bis_token_idx').on(t.token),
		uniqueIndex('bis_waiting_uq')
			.on(t.email, t.variantId)
			.where(sql`status in ('waiting', 'sending')`)
	]
);

// ─── Abandoned checkouts (storefront /checkout) ───────────────────────────────

/**
 * One row per checkout attempt on the storefront (its `co_token` cookie), saved once the
 * shopper has typed a valid phone or email. One reminder email; recovered when the order comes in.
 */
export const abandonedCheckouts = sqliteTable(
	'abandoned_checkouts',
	{
		id: id(),
		/** Storefront checkout token (32 hex). */
		token: text('token').notNull(),
		phone: text('phone'), // 03XXXXXXXXX
		email: text('email'),
		firstName: text('first_name'),
		lastName: text('last_name'),
		address: text('address'),
		city: text('city'),
		zip: text('zip'),
		payment: text('payment'), // cod | advance
		cartId: text('cart_id').notNull(),
		recoverUrl: text('recover_url').notNull(),
		/** JSON: { variantId, productTitle, variantTitle, handle, imageUrl, pricePaisa, quantity }[] */
		items: text('items').notNull(),
		itemCount: integer('item_count').notNull().default(0),
		totalPaisa: integer('total_paisa').notNull().default(0),
		status: text('status', {
			enum: ['open', 'sending', 'reminded', 'recovered', 'dismissed', 'expired', 'failed']
		})
			.notNull()
			.default('open'),
		createdAt: createdAt(),
		/** Last time the shopper typed (always set by the code). */
		updatedAt: text('updated_at'),
		claimedAt: text('claimed_at'),
		remindedAt: text('reminded_at'),
		recoveredAt: text('recovered_at'),
		orderName: text('order_name'),
		emailId: text('email_id'), // Resend id
		error: text('error'),
		/** Free-text note from the team (what the customer said, etc.). */
		note: text('note')
	},
	(t) => [
		uniqueIndex('ac_token_idx').on(t.token),
		index('ac_status_updated_idx').on(t.status, t.updatedAt)
	]
);
