<script lang="ts">
	import { formAction } from '#lib/form-action.js';
	import { ask, notice } from '#lib/confirm.svelte.js';
	import Thumb from '#lib/components/app/thumb.svelte';
	import ProductPickerDialog from '#lib/components/app/product-picker-dialog.svelte';
	import Plus from '@lucide/svelte/icons/plus';
	import { applyAction, deserialize, enhance } from '$app/forms';
	import { beforeNavigate, goto, invalidateAll } from '$app/navigation';
	import { tick } from 'svelte';
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import FileDown from '@lucide/svelte/icons/file-down';
	import Trash from '@lucide/svelte/icons/trash-2';
	import Pencil from '@lucide/svelte/icons/pencil';
	import CircleCheck from '@lucide/svelte/icons/circle-check';
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import TrendingUp from '@lucide/svelte/icons/trending-up';
	import TrendingDown from '@lucide/svelte/icons/trending-down';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Label } from '#lib/components/ui/label/index.js';
	import Money from '#lib/components/app/money.svelte';
	import Stat from '#lib/components/app/stat.svelte';
	import StatusBadge from '#lib/components/app/status-badge.svelte';
	import { formatRs } from '#lib/money.js';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();

	type Line = (typeof data.lines)[number];
	type Edit = { qty: string; price: string; weight: string };

	const b = $derived(data.batch);
	const locked = $derived(b.status === 'landed' || b.status === 'landing');
	const retrying = $derived(b.status === 'landing');
	/** Correcting an arrived purchase: the table and transport unlock, nothing saves until applied. */
	let correcting = $state(false);
	const canEdit = $derived(!locked || correcting);
	const isRmb = $derived(b.currency !== 'PKR');
	const sym = $derived(isRmb ? '¥' : 'Rs');
	const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);

	let edits = $state<Record<string, Edit>>({});
	let busy = $state<string | null>(null);
	let pickerOpen = $state(false);
	let addForm = $state<HTMLFormElement>();
	let addIds = $state('[]');
	const onPurchase = $derived(new Set(data.lines.map((l) => l.variantId)));

	/** Shipment transport inputs: saved values unless the user is editing. */
	type ShipMode = 'perkg' | 'fixed';
	const shipSaved = $derived({
		mode: (data.shipment.fixed ? 'fixed' : 'perkg') as ShipMode,
		kg: data.shipment.billedWeightG !== null ? String(data.shipment.billedWeightG / 1000) : '',
		rate: String(b.ddpRatePerKg / 100),
		bill:
			data.shipment.fixed && data.shipment.ddpTotal !== null
				? String(data.shipment.ddpTotal / 100)
				: '',
		split: data.shipment.splitChosen,
		china: b.chinaShipMinor ? String(b.chinaShipMinor / 100) : '',
		fee: b.cardFeeUsdCents ? String(b.cardFeeUsdCents / 100) : '',
		// The dollar rate: this purchase's, else the last one used (pre-filled for convenience).
		feeRate: b.cardFeeUsdRateX10000
			? String(b.cardFeeUsdRateX10000 / 10_000)
			: data.lastUsdRate
				? String(data.lastUsdRate / 10_000)
				: ''
	});
	let shipEdit = $state<{
		mode: ShipMode;
		kg: string;
		rate: string;
		bill: string;
		split: 'weight' | 'value';
		china: string;
		fee: string;
		feeRate: string;
	} | null>(null);
	const ship = $derived(shipEdit ?? shipSaved);
	/** Transport inputs show until it's applied; after that only on Edit (or while changed). */
	let shipOpen = $state(false);
	const shipForm = $derived(
		canEdit && (!data.shipment.transportSet || shipOpen || shipEdit !== null)
	);
	function closeShip() {
		shipEdit = null;
		shipOpen = false;
	}
	const num = (x: string) => (x.trim() === '' ? null : Number(x.replace(/,/g, '')));
	/** Per kg: live bill total while typing (paisa). */
	/** What the transport card shows, live from the inputs (saved or being typed). */
	const live = $derived.by(() => {
		const allWeighed = data.lines.length > 0 && data.shipment.itemsWithoutWeight === 0;
		const wantValue = ship.mode === 'fixed' && ship.split === 'value';
		let total: number | null;
		let overhead: number | null = null;
		if (ship.mode === 'fixed') total = Math.round((num(ship.bill) ?? 0) * 100);
		else {
			const kg = num(ship.kg);
			const rate = num(ship.rate) ?? 0;
			total = rate === 0 ? 0 : kg === null ? null : Math.round(kg * rate * 100);
			if (kg !== null && data.totals.weightG > 0) overhead = (kg * 1000) / data.totals.weightG - 1;
		}
		return {
			total: total !== null && Number.isFinite(total) ? total : null,
			split: wantValue || !allWeighed ? 'value' : 'weight',
			fallback: !wantValue && !allWeighed && !!total,
			overhead
		};
	});
	const shipDirty = $derived(
		shipEdit !== null &&
			(shipEdit.mode !== shipSaved.mode ||
				(num(shipEdit.china) ?? 0) !== (num(shipSaved.china) ?? 0) ||
				(num(shipEdit.fee) ?? 0) !== (num(shipSaved.fee) ?? 0) ||
				(!!num(shipEdit.fee) && num(shipEdit.feeRate) !== num(shipSaved.feeRate)) ||
				(shipEdit.mode === 'fixed'
					? num(shipEdit.bill) !== num(shipSaved.bill) || shipEdit.split !== shipSaved.split
					: num(shipEdit.kg) !== num(shipSaved.kg) || num(shipEdit.rate) !== num(shipSaved.rate)))
	);
	const dirty = $derived(Object.keys(edits).length);

	const original = (l: Line): Edit => ({
		qty: String(l.qty),
		price: String(l.unitPriceForeignMinor / 100),
		weight: String(l.unitWeightG)
	});
	const cur = (l: Line) => edits[l.id] ?? original(l);
	function set(l: Line, patch: Partial<Edit>) {
		const next = { ...cur(l), ...patch };
		const o = original(l);
		if (next.qty === o.qty && next.price === o.price && next.weight === o.weight)
			delete edits[l.id];
		else edits[l.id] = next;
	}

	/** Sale price (Shopify) per line, typed in Rs; only changed ones are kept. Not part of the purchase. */
	let salePrices = $state<Record<string, string>>({});
	const saleOriginal = (l: Line) => (l.variant?.price ? String(l.variant.price / 100) : '');
	const saleCur = (l: Line) => salePrices[l.id] ?? saleOriginal(l);
	function setSale(l: Line, value: string) {
		if (value.trim() === saleOriginal(l)) delete salePrices[l.id];
		else salePrices[l.id] = value;
	}
	/** Valid price changes, one per variant (paisa). */
	const saleChanges = $derived.by(() => {
		const out = new Map<string, number>();
		for (const l of data.lines) {
			const typed = salePrices[l.id];
			if (typed === undefined || !l.variant) continue;
			const paisa = Math.round(Number(typed.replace(/,/g, '')) * 100);
			if (Number.isInteger(paisa) && paisa > 0 && paisa !== l.variant.price)
				out.set(l.variantId, paisa);
		}
		return [...out].map(([id, price]) => ({ id, price }));
	});
	const saleInvalid = $derived(
		Object.entries(salePrices).filter(([, x]) => !(Number(x.replace(/,/g, '')) > 0)).length
	);
	async function saveSalePrices() {
		const n = saleChanges.length;
		const ok = await ask({
			title: `Change ${n} ${n === 1 ? 'price' : 'prices'} in Shopify?`,
			description: 'The selling price changes on the store straight away.',
			confirmLabel: 'Change prices'
		});
		if (!ok) return;
		busy = 'sale';
		try {
			const res = await fetch('/pricing/push', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(saleChanges)
			});
			if (!res.ok) {
				await notice({ title: 'Prices not changed', description: await res.text() });
				return;
			}
			const r = (await res.json()) as { doneIds: string[]; failedIds: string[] };
			const done = new Set(r.doneIds);
			for (const l of data.lines) if (done.has(l.variantId)) delete salePrices[l.id];
			await invalidateAll();
			if (r.failedIds.length)
				await notice({
					title: `${r.failedIds.length} ${r.failedIds.length === 1 ? 'price' : 'prices'} failed`,
					description: `${r.doneIds.length} changed in Shopify. Try the rest again.`
				});
		} finally {
			busy = null;
		}
	}

	const STATUS = {
		draft: { tone: 'muted', label: 'draft' },
		paid: { tone: 'info', label: 'purchased · incoming' },
		landing: { tone: 'warning', label: 'adding to stock…' },
		landed: { tone: 'success', label: 'arrived' }
	} as const;

	const act = (name: string, after?: () => void) => () => {
		busy = name;
		return async ({
			update,
			result
		}: {
			update: (o?: { reset?: boolean }) => Promise<void>;
			result: { type: string };
		}) => {
			await update({ reset: name === 'add' || name === 'paste' || name === 'cost' });
			busy = null;
			if (result.type === 'success') after?.();
		};
	};

	/** "Mark arrived" review: what goes into Shopify, confirmed by typing the unit count. */
	let arriveOpen = $state(false);
	let arriveTyped = $state('');
	let arriveConfirmed = false;
	let arriveForm = $state<HTMLFormElement>();
	const arriveDate = today;
	const arrivePlan = $derived(
		data.lines.map((l) => {
			const have = Math.max(0, l.variant?.onHand ?? 0);
			const old = l.variant && l.variant.avgCost > 0 ? l.variant.avgCost : null;
			const newAvg = Math.round(
				(have * (old ?? l.landed) + l.qty * l.landed) / (have + l.qty || 1)
			);
			const change = old ? (newAvg - old) / old : null;
			const weightFrom =
				l.unitWeightG > 0 && l.variant && l.variant.weightG !== l.unitWeightG
					? (l.variant.weightG ?? 0)
					: null;
			return { l, have, old, newAvg, big: change !== null && Math.abs(change) > 0.3, weightFrom };
		})
	);
	const weightUpdates = $derived(arrivePlan.filter((p) => p.weightFrom !== null).length);
	const arriveOk = $derived(arriveTyped.trim() === String(data.totals.units));
	/** Purchase details: shown as text, a form only after Edit. */
	let editingHeader = $state(false);
	/** Items total in the supplier's currency (fen / paisa). */
	/** Items summary, live while typing (unsaved quantities and prices included). */
	const liveNum = (x: string) => {
		const n = Number(x.replace(/,/g, ''));
		return Number.isFinite(n) ? n : 0;
	};
	/** Every line needs a quantity and a price; lines without them are not saved. */
	const missing = (e: Edit) => !(liveNum(e.qty) > 0) || !(liveNum(e.price) > 0);
	const incomplete = $derived(data.lines.filter((l) => missing(cur(l))).length);
	const validEdits = $derived(Object.entries(edits).filter(([, x]) => !missing(x)));
	const invalidEdits = $derived(Object.keys(edits).length - validEdits.length);
	/**
	 * Landed cost far from the cost before (≥ 30% up or down): worth a second look at the price,
	 * weight or quantity. Before arrival it compares with the current cost; after, with the cost
	 * the item had when this purchase arrived.
	 */
	function costJump(l: Line) {
		const base = locked ? l.oldCostAtLand : l.variant?.avgCost;
		if (!base || base <= 0 || !l.landed) return null;
		const pct = (l.landed - base) / base;
		return Math.abs(pct) >= 0.3 ? { pct, base } : null;
	}
	const liveUnits = $derived(data.lines.reduce((t, l) => t + liveNum(cur(l).qty), 0));
	/** Item weight in grams (unit weight × qty), live. */
	const liveGrams = $derived(
		data.lines.reduce((t, l) => t + liveNum(cur(l).weight) * liveNum(cur(l).qty), 0)
	);
	/** Supplier-currency total (fen / paisa). */
	const itemsForeign = $derived(
		Math.round(
			data.lines.reduce((t, l) => t + liveNum(cur(l).price) * 100 * liveNum(cur(l).qty), 0)
		)
	);
	const liveChina = $derived(isRmb ? (num(ship.china) ?? 0) : 0);
	/** China shipping in Rs (live). */
	const chinaRs = $derived(Math.round((liveChina * b.fxRateX10000) / 100));
	/** Card handling fee in Rs (live): USD × dollar rate. */
	const feeRs = $derived.by(() => {
		const rs = Math.round((num(ship.fee) ?? 0) * (num(ship.feeRate) ?? 0) * 100);
		return Number.isFinite(rs) ? rs : 0;
	});
	/** Items table: Enter → same column, next row (Shift+Enter → previous row). */
	function nextRow(ev: KeyboardEvent) {
		if (ev.key !== 'Enter') return;
		ev.preventDefault();
		const el = ev.currentTarget as HTMLInputElement;
		const col = el.dataset.col;
		const all = [
			...(el.closest('table')?.querySelectorAll<HTMLInputElement>(`input[data-col="${col}"]`) ?? [])
		];
		const next = all[all.indexOf(el) + (ev.shiftKey ? -1 : 1)];
		if (next) {
			next.focus();
			next.select();
		}
	}
	/**
	 * Unsaved item or transport changes: closing/reloading the tab asks first (browser prompt),
	 * and leaving to another page in the panel asks with our own dialog.
	 */
	const unsaved = $derived(!!dirty || shipDirty || Object.keys(salePrices).length > 0);

	// ─── Correct an arrived purchase ───
	type Preview = {
		blocked: string[];
		lines: {
			id: string;
			title: string;
			imageUrl: string | null;
			qty: [number, number];
			price: [number, number];
			weight: [number, number];
			avg: [number, number];
			qtyDelta: number;
			match: { reason: string | null } | null;
		}[];
		units: [number, number];
		landed: [number, number];
		ddp: [number, number];
	};
	let preview = $state<Preview | null>(null);
	let correctOpen = $state(false);
	let shopifyFixed = $state(false);
	let correctTyped = $state('');
	const moved = $derived(preview?.lines.filter((l) => l.qtyDelta !== 0) ?? []);
	const isEdited = (l: Preview['lines'][number]) =>
		l.qtyDelta !== 0 || l.price[0] !== l.price[1] || l.weight[0] !== l.weight[1];
	/** Lines you changed; the rest only shift a little (their share of transport). */
	const edited = $derived(preview?.lines.filter(isEdited) ?? []);
	const shifted = $derived(preview?.lines.filter((l) => !isEdited(l)) ?? []);
	const maxShift = $derived(Math.max(0, ...shifted.map((l) => Math.abs(l.avg[1] - l.avg[0]))));
	const split = (t: string) => {
		const i = t.lastIndexOf(' · ');
		return i < 0 ? [t, ''] : [t.slice(0, i), t.slice(i + 3)];
	};
	/**
	 * Confirm by typing the unit change (e.g. -10, +3). No unit change (price / weight / transport
	 * only): the number of lines that change.
	 */
	const unitDelta = $derived(preview ? preview.units[1] - preview.units[0] : 0);
	const confirmCode = $derived(
		!preview
			? ''
			: unitDelta !== 0
				? `${unitDelta > 0 ? '+' : ''}${unitDelta}`
				: String(preview.lines.length)
	);
	const correctOk = $derived(
		!!preview &&
			(correctTyped.trim() === confirmCode ||
				(unitDelta > 0 && correctTyped.trim() === String(unitDelta)))
	);
	function correctionData() {
		const fd = new FormData();
		fd.set('rows', JSON.stringify(Object.entries(edits).map(([id, x]) => ({ id, ...x }))));
		fd.set('ship', JSON.stringify(shipDirty ? shipEdit : null));
		return fd;
	}
	async function post(name: string, fd: FormData) {
		const res = await fetch(formAction(name), {
			method: 'POST',
			body: fd,
			headers: { 'x-sveltekit-action': 'true' }
		});
		return deserialize(await res.text());
	}
	/** Packing list: tracking ID and shipping mark are saved on the purchase, then the PDF downloads. */
	let packOpen = $state(false);
	let packTracking = $state('');
	let packMark = $state('');
	let packError = $state('');
	function openPacking() {
		if (dirty) {
			// The PDF uses what's saved.
			notice({
				title: 'Unsaved item changes',
				description: 'Save or discard your item changes first, so the packing list is right.'
			});
			return;
		}
		packTracking = b.trackingId ?? '';
		packMark = b.shippingMark ?? data.lastShippingMark ?? '';
		packError = '';
		packOpen = true;
	}
	async function exportPacking(ev: SubmitEvent) {
		ev.preventDefault();
		busy = 'packing';
		packError = '';
		try {
			const fd = new FormData();
			fd.set('trackingId', packTracking);
			fd.set('shippingMark', packMark);
			const r = await post('packing', fd);
			if (r.type !== 'success') {
				packError =
					r.type === 'failure' ? String(r.data?.error ?? 'Not saved.') : 'Not saved. Try again.';
				return;
			}
			const a = document.createElement('a');
			a.href = `/purchases/${b.id}/packing-list.pdf`;
			a.download = '';
			document.body.append(a);
			a.click();
			a.remove();
			packOpen = false;
			await invalidateAll();
		} catch {
			packError = 'Not saved. Check your connection and try again.';
		} finally {
			busy = null;
		}
	}
	async function reviewCorrection() {
		busy = 'preview';
		try {
			const r = await post('correctPreview', correctionData());
			if (r.type !== 'success') return applyAction(r);
			const p = (r.data as { preview: Preview }).preview;
			if (p.blocked.length) {
				await notice({
					title: "These lines can't be corrected",
					description: p.blocked.join('\n')
				});
				return;
			}
			if (!p.lines.length) {
				await notice({
					title: 'Nothing changed',
					description: 'Change a line or the transport first.'
				});
				return;
			}
			preview = p;
			shopifyFixed = false;
			correctTyped = '';
			correctOpen = true;
		} finally {
			busy = null;
		}
	}
	async function applyCorrection() {
		busy = 'correct';
		try {
			const fd = correctionData();
			if (shopifyFixed) fd.set('shopifyFixed', '1');
			const r = await post('correct', fd);
			if (r.type === 'success') {
				correctOpen = false;
				edits = {};
				shipEdit = null;
				shipOpen = false;
				correcting = false;
				await invalidateAll();
			}
			await applyAction(r);
		} finally {
			busy = null;
		}
	}
	function stopCorrecting() {
		edits = {};
		shipEdit = null;
		shipOpen = false;
		correcting = false;
	}
	let leaving = false;
	beforeNavigate(({ cancel, to, type }) => {
		if (!unsaved || leaving) return;
		cancel(); // on tab close / reload this shows the browser's own "Leave site?" prompt
		if (type === 'leave' || !to) return;
		ask({
			title: 'Leave without saving?',
			description: 'Your item, transport or sale price changes on this purchase are not saved yet.',
			confirmLabel: 'Leave',
			destructive: true
		}).then((ok) => {
			if (!ok) return;
			leaving = true;
			goto(to.url);
		});
	});
	/** Serial numbers before the items (remembered on this device). */
	let showSerial = $state(
		(() => {
			try {
				return localStorage.getItem('purchase-serial') === '1';
			} catch {
				return false;
			}
		})()
	);
	function toggleSerial() {
		showSerial = !showSerial;
		try {
			localStorage.setItem('purchase-serial', showSerial ? '1' : '0');
		} catch {
			/* private mode: just this visit */
		}
	}
	const productCount = $derived(
		new Set(data.lines.map((l) => l.variant?.productId ?? l.variantId)).size
	);
	/** Expected arrival = ordered on + days (drafts: from today). */
	const addDays = (d: string, n: number) => {
		const t = new Date(`${d}T12:00:00Z`);
		t.setUTCDate(t.getUTCDate() + n);
		return t.toISOString().slice(0, 10);
	};
	const fmtShort = (d: string) =>
		new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', {
			day: 'numeric',
			month: 'short',
			year: 'numeric',
			timeZone: 'UTC'
		});
	const expectedOn = $derived(
		b.expectedDays !== null && b.expectedDays !== undefined
			? addDays(b.paidOn ?? today, b.expectedDays)
			: null
	);
	const overdue = $derived(b.status === 'paid' && !!expectedOn && expectedOn < today);
	const lateDays = $derived(
		overdue && expectedOn
			? Math.round(
					(Date.parse(`${today}T12:00:00Z`) - Date.parse(`${expectedOn}T12:00:00Z`)) / 86_400_000
				)
			: 0
	);
</script>

<div class="grid gap-6 pb-20">
	<div class="flex flex-wrap items-end justify-between gap-3">
		<div class="min-w-0 flex-1">
			<a
				href="/purchases"
				class="mb-1 inline-flex items-center gap-1 text-sm text-muted-foreground hover:underline"
				><ArrowLeft class="size-3.5" /> Purchases</a
			>
			<h1 class="flex items-center gap-2 text-2xl font-semibold tracking-tight">
				{b.ref}
				<StatusBadge tone={STATUS[b.status].tone} label={STATUS[b.status].label} />
				{#if data.shipment.ddpPending && !locked}<StatusBadge
						tone="warning"
						label="Transport pending"
					/>{/if}
			</h1>
		</div>
		{#if data.lines.length}
			<Button
				variant="outline"
				title="PDF for the supplier: items, quantities and weights — no prices"
				onclick={openPacking}><FileDown /> Export packing slip</Button
			>
		{/if}
		{#if retrying}
			<form
				method="POST"
				action={formAction('land')}
				use:enhance={act('land')}
				class="flex items-end gap-2"
			>
				<input type="hidden" name="date" value={today} />
				<Button type="submit" disabled={!!busy}
					>{busy === 'land' ? 'Retrying…' : 'Retry adding to stock'}</Button
				>
			</form>
		{/if}
		{#if b.status === 'landed'}
			{#if correcting}
				<Button variant="ghost" onclick={stopCorrecting}>Cancel correction</Button>
			{:else}
				<Button variant="outline" onclick={() => (correcting = true)}><Pencil /> Correct</Button>
			{/if}
		{/if}
		{#if !locked}
			<div class="ml-auto flex flex-wrap items-end gap-2">
				{#if b.status === 'draft'}
					<form method="POST" action={formAction('paid')} use:enhance={act('paid')}>
						<Button
							type="submit"
							disabled={!!busy || !data.lines.length || incomplete > 0}
							title={incomplete ? `${incomplete} items need a quantity and price` : undefined}
							>{busy === 'paid' ? 'Saving…' : 'Mark purchased'}</Button
						>
					</form>
				{:else}
					<form
						method="POST"
						action={formAction('land')}
						class="flex items-end gap-2"
						bind:this={arriveForm}
						use:enhance={async ({ cancel }) => {
							if (dirty) {
								cancel();
								await notice({
									title: 'Unsaved item changes',
									description: 'Save or discard your item changes first.'
								});
								return;
							}
							if (!arriveConfirmed) {
								cancel();
								arriveTyped = '';
								arriveOpen = true;
								return;
							}
							arriveConfirmed = false;
							arriveOpen = false;
							return act('land')();
						}}
					>
						<!-- Arrived on = the day the button is clicked. -->
						<input type="hidden" name="date" value={today} />
						<Button
							type="submit"
							class="bg-success text-white hover:bg-success/90 dark:text-background"
							disabled={!!busy ||
								!data.lines.length ||
								!data.shipment.transportSet ||
								incomplete > 0}
							title={incomplete
								? `${incomplete} items need a quantity and price`
								: !data.shipment.transportSet
									? 'Enter the transport first (per kg or fixed bill)'
									: undefined}
						>
							{busy === 'land' ? 'Adding to stock…' : 'Mark arrived — add to stock'}
						</Button>
					</form>
				{/if}
			</div>
		{/if}
	</div>

	{#if overdue && expectedOn}
		<div class="rounded-lg border border-warning/40 bg-warning-soft px-4 py-3 text-sm">
			<span class="font-medium text-warning"
				>{lateDays} {lateDays === 1 ? 'day' : 'days'} past the expected arrival</span
			>
			({fmtShort(expectedOn)}). Contact the forwarder / supplier{b.supplier
				? ` (${b.supplier})`
				: ''}
			— if it's just delayed, update “Expected in (days)” under Edit so the shop shows the new date.
		</div>
	{/if}

	{#if correcting}
		<div class="rounded-lg border border-info/40 bg-info-soft px-4 py-3 text-sm">
			<span class="font-medium">Correcting this arrived purchase.</span> Change quantities, prices,
			weights or the transport, then <b>Review correction</b> — you'll see the stock and cost changes
			before anything is saved. Shopify only gets the differences.
		</div>
	{/if}

	<Card.Root size="sm">
		<Card.Content>
			{#if !editingHeader}
				<div class="flex flex-wrap items-start gap-x-8 gap-y-3 text-sm">
					{#each [['Name', b.ref], ['Supplier', b.supplier], ...(isRmb ? [['Rs per 1 yuan', String(b.fxRateX10000 / 10_000)]] : []), ...(b.paidOn ? [['Ordered on', fmtShort(b.paidOn)]] : []), ...(b.landedOn ? [['Arrived on', fmtShort(b.landedOn)]] : []), ['Expected', expectedOn ? `${fmtShort(expectedOn)} (${b.expectedDays} days)${overdue ? ' — overdue' : ''}` : null], ['Notes', b.notes]] as [label, value] (label)}
						<div class={['grid gap-0.5', label === 'Notes' && 'min-w-0 flex-1']}>
							<span class="text-xs text-muted-foreground">{label}</span>
							<span class={['font-medium', !value && 'text-muted-foreground']}>{value || '—'}</span>
						</div>
					{/each}
					{#if !locked}
						<Button variant="ghost" size="sm" class="ml-auto" onclick={() => (editingHeader = true)}
							><Pencil /> Edit</Button
						>
					{/if}
				</div>
			{:else}
				<form
					method="POST"
					action={formAction('header')}
					use:enhance={act('header', () => (editingHeader = false))}
					class="flex flex-wrap items-end gap-3"
				>
					<fieldset disabled={locked} class="contents">
						<div class="grid gap-1.5">
							<Label for="ref">Name</Label><Input id="ref" name="ref" value={b.ref} class="w-48" />
						</div>
						<div class="grid gap-1.5">
							<Label for="supplier">Supplier</Label><Input
								id="supplier"
								name="supplier"
								value={b.supplier ?? ''}
								class="w-44"
							/>
						</div>
						{#if isRmb}
							<div class="grid gap-1.5">
								<Label for="fx">Rs per 1 yuan</Label><Input
									id="fx"
									name="fx"
									inputmode="decimal"
									value={b.fxRateX10000 / 10_000}
									class="w-28"
								/>
							</div>
						{/if}
						<div class="grid gap-1.5">
							<Label for="expectedDays">Expected in (days)</Label><Input
								id="expectedDays"
								name="expectedDays"
								inputmode="numeric"
								value={b.expectedDays ?? ''}
								class="w-28"
							/>
						</div>
						<div class="grid gap-1.5">
							<Label for="orderedOnEdit">Ordered on</Label><Input
								id="orderedOnEdit"
								name="orderedOn"
								type="date"
								value={b.paidOn ?? ''}
								class="w-40"
							/>
						</div>
						<div class="grid min-w-48 flex-1 gap-1.5">
							<Label for="notes">Notes</Label><Input
								id="notes"
								name="notes"
								value={b.notes ?? ''}
							/>
						</div>
						{#if !locked}
							<div class="flex gap-2">
								<Button type="button" variant="ghost" onclick={() => (editingHeader = false)}
									>Cancel</Button
								>
								<Button type="submit" disabled={!!busy}>Save</Button>
							</div>
						{/if}
					</fieldset>
				</form>
			{/if}
		</Card.Content>
	</Card.Root>

	{#if data.corrections.length}
		<Card.Root size="sm" class="border-info/40">
			<Card.Header><Card.Title>Corrections after arrival</Card.Title></Card.Header>
			<Card.Content class="grid gap-3 text-sm">
				{#each data.corrections as c (c.at)}
					<div>
						<div class="text-xs text-muted-foreground">
							{new Date(c.at).toLocaleString('en-GB', {
								day: 'numeric',
								month: 'short',
								year: 'numeric',
								hour: '2-digit',
								minute: '2-digit'
							})}{c.shopifyFixed ? ' · Shopify stock had been fixed by hand' : ''}
						</div>
						<ul class="mt-0.5 list-disc pl-5">
							{#each c.lines as line, i (i)}<li>{line}</li>{/each}
						</ul>
					</div>
				{/each}
			</Card.Content>
		</Card.Root>
	{/if}

	<Card.Root>
		<Card.Header class="flex flex-row flex-wrap items-center justify-between gap-2">
			<div class="grid gap-1">
				<div class="flex items-center gap-2">
					<Card.Title>Items</Card.Title>
					<Button
						size="xs"
						variant={showSerial ? 'secondary' : 'ghost'}
						aria-pressed={showSerial}
						title={showSerial ? 'Hide serial numbers' : 'Show serial numbers'}
						onclick={toggleSerial}>#</Button
					>
				</div>
				<Card.Description>
					{#if data.lines.length}
						{productCount}
						{productCount === 1 ? 'product' : 'products'} ·
						{data.lines.length}
						{data.lines.length === 1 ? 'variant' : 'variants'}
					{:else}
						No items yet — add products to start.
					{/if}
				</Card.Description>
			</div>
			{#if saleChanges.length || saleInvalid}
				<div class="ml-auto flex items-center gap-2">
					{#if saleInvalid}<span class="text-xs text-danger"
							>{saleInvalid} sale {saleInvalid === 1 ? 'price' : 'prices'} not a number</span
						>{/if}
					<Button variant="ghost" size="sm" onclick={() => (salePrices = {})}>Discard</Button>
					<Button
						variant="secondary"
						disabled={!saleChanges.length || !!busy}
						onclick={saveSalePrices}
						>{busy === 'sale' ? 'Updating…' : `Update prices (${saleChanges.length})`}</Button
					>
				</div>
			{/if}
			{#if !locked}
				<Button onclick={() => (pickerOpen = true)}><Plus /> Add products</Button>
				<form
					method="POST"
					action={formAction('addMany')}
					bind:this={addForm}
					use:enhance={act('addMany', () => (pickerOpen = false))}
					class="hidden"
				>
					<input type="hidden" name="ids" value={addIds} />
				</form>
			{/if}
		</Card.Header>
		<Card.Content class="overflow-x-auto px-0">
			<Table.Root sticky>
				<Table.Header>
					<Table.Row>
						{#if showSerial}<Table.Head class="w-10 pr-0 pl-6 text-right">#</Table.Head>{/if}
						<Table.Head class={showSerial ? 'pl-3' : 'pl-6'}>Product</Table.Head>
						<Table.Head class="text-right">Qty</Table.Head>
						<Table.Head class="text-right">Price ({sym})</Table.Head>
						<Table.Head class="text-right">Weight (g)</Table.Head>
						<Table.Head class="text-right">Goods</Table.Head>
						<Table.Head class="text-right">Transport</Table.Head>
						<Table.Head class="text-right">Landed / pc</Table.Head>
						<Table.Head class="text-right">{locked ? 'Cost before' : 'Current cost'}</Table.Head>
						<Table.Head
							class={['text-right', locked ? 'pr-6' : 'pr-2']}
							title="Selling price in Shopify — change it here to update the store"
							>Price</Table.Head
						>
						{#if !locked}<Table.Head class="w-10 pr-6 pl-0"
								><span class="sr-only">Remove</span></Table.Head
							>{/if}
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each data.lines as l, n (l.id)}
						{@const e = cur(l)}
						<Table.Row class={edits[l.id] ? 'bg-warning-soft/40' : ''}>
							{#if showSerial}<Table.Cell
									class="num w-10 pr-0 pl-6 text-right text-muted-foreground">{n + 1}</Table.Cell
								>{/if}
							<Table.Cell class={['max-w-64', showSerial ? 'pl-3' : 'pl-6']}>
								<div class="flex items-center gap-3">
									<Thumb
										src={l.variant?.imageUrl}
										alt={`${l.variant?.productTitle ?? ''}${l.variant?.variantTitle ? ` · ${l.variant.variantTitle}` : ''}`}
										caption="Qty {l.qty}"
									/>
									<div class="min-w-0">
										<div class="truncate font-medium">
											{l.variant?.productTitle ?? 'Deleted product'}
										</div>
										{#if l.variant?.status === 'DELETED'}
											<div class="text-xs text-danger">Deleted in Shopify — remove or replace</div>
										{/if}
										<div class="truncate text-xs text-muted-foreground">
											{l.variant?.variantTitle ?? ''}{l.variant?.variantTitle && l.variant?.sku
												? ' · '
												: ''}{l.variant?.sku ?? ''}
										</div>
									</div>
								</div>
							</Table.Cell>
							{#if !canEdit}
								<Table.Cell class="num text-right">{l.qty}</Table.Cell>
								<Table.Cell class="num text-right"
									>{(l.unitPriceForeignMinor / 100).toLocaleString('en-PK')}</Table.Cell
								>
								<Table.Cell class="num text-right">{l.unitWeightG}</Table.Cell>
							{:else}
								<Table.Cell class="text-right">
									<Input
										value={e.qty}
										oninput={(ev) => {
											// Whole pieces only: drop anything that isn't a digit.
											const clean = ev.currentTarget.value.replace(/[^0-9]/g, '');
											if (clean !== ev.currentTarget.value) ev.currentTarget.value = clean;
											set(l, { qty: clean });
										}}
										inputmode="numeric"
										class={[
											'ml-auto h-8 w-16 text-right',
											!(liveNum(e.qty) > 0) && 'border-danger'
										]}
										aria-label="Quantity"
										data-col="qty"
										onkeydown={nextRow}
									/>
								</Table.Cell>
								<Table.Cell class="text-right">
									<Input
										value={e.price}
										oninput={(ev) => set(l, { price: ev.currentTarget.value })}
										inputmode="decimal"
										class={[
											'ml-auto h-8 w-20 text-right',
											!(liveNum(e.price) > 0) && 'border-danger'
										]}
										aria-label="Price"
										data-col="price"
										onkeydown={nextRow}
									/>
								</Table.Cell>
								<Table.Cell class="text-right">
									<Input
										value={e.weight}
										oninput={(ev) => set(l, { weight: ev.currentTarget.value })}
										inputmode="decimal"
										class={['ml-auto h-8 w-20 text-right', !l.unitWeightG && 'border-danger']}
										aria-label="Weight in grams"
										data-col="weight"
										onkeydown={nextRow}
									/>
								</Table.Cell>
							{/if}
							<Table.Cell class="text-right"><Money paisa={l.goods} /></Table.Cell>
							<Table.Cell class="text-right"
								><Money paisa={l.ddp} muted />
								{#if l.fee}<div
										class="text-xs text-muted-foreground"
										title="Share of the card handling fee (by price)"
									>
										+ {formatRs(l.fee)} card fee
									</div>{/if}</Table.Cell
							>
							<Table.Cell class="text-right font-medium">
								<Money paisa={l.landed} />
								{@const jump = costJump(l)}
								{#if jump}
									<div
										class={[
											'flex items-center justify-end gap-0.5 text-xs font-normal',
											jump.pct > 0 ? 'text-danger' : 'text-info'
										]}
										title="{jump.pct > 0 ? 'Up' : 'Down'} {Math.round(
											Math.abs(jump.pct) * 100
										)}% from {formatRs(jump.base)} — check price, weight and quantity"
									>
										{#if jump.pct > 0}<TrendingUp class="size-3" />{:else}<TrendingDown
												class="size-3"
											/>{/if}
										{jump.pct > 0 ? '+' : '−'}{Math.round(Math.abs(jump.pct) * 100)}%
									</div>
								{/if}
							</Table.Cell>
							<Table.Cell class="text-right text-muted-foreground">
								{#if !locked && l.variant}<Money
										paisa={l.variant.avgCost}
										muted
									/>{:else if locked && l.oldCostAtLand}<Money
										paisa={l.oldCostAtLand}
										muted
									/>{:else}—{/if}
							</Table.Cell>
							<Table.Cell class={['text-right', locked ? 'pr-6' : 'pr-2']}>
								<div class="flex items-start justify-end gap-1">
									{#if l.variant && l.variant.status !== 'DELETED'}
										{@const sv = saleCur(l)}
										<div class="grid justify-items-end gap-0.5">
											<Input
												value={sv}
												oninput={(ev) => setSale(l, ev.currentTarget.value)}
												inputmode="decimal"
												placeholder={l.suggested ? String(l.suggested / 100) : 'Rs'}
												class={[
													'h-8 w-24 text-right',
													salePrices[l.id] !== undefined && 'border-warning',
													salePrices[l.id] !== undefined && !(liveNum(sv) > 0) && 'border-danger'
												]}
												aria-label="Selling price in Shopify"
												data-col="sale"
												onkeydown={nextRow}
											/>
											{#if l.suggested && l.suggested !== l.variant.price && String(l.suggested / 100) !== sv}
												<button
													type="button"
													class="text-xs text-muted-foreground hover:text-foreground hover:underline"
													title="Landed cost × your Pricing markup, ending in 99"
													onclick={() => setSale(l, String(l.suggested! / 100))}
													>suggested {formatRs(l.suggested)}</button
												>
											{/if}
										</div>
									{:else}—{/if}
								</div>
							</Table.Cell>
							{#if !locked}
								<Table.Cell class="w-10 pr-6 pl-0 text-right">
									<form
										method="POST"
										action={formAction('remove')}
										use:enhance={async (input) => {
											const ok = await ask({
												title: 'Remove this item?',
												description: `${l.variant?.productTitle ?? 'Item'}${l.variant?.variantTitle ? ` — ${l.variant.variantTitle}` : ''} · ${l.qty} pcs`,
												confirmLabel: 'Remove',
												destructive: true
											});
											if (!ok) return input.cancel();
											return act('remove')();
										}}
									>
										<input type="hidden" name="itemId" value={l.id} />
										<Button type="submit" size="icon-sm" variant="ghost" aria-label="Remove"
											><Trash /></Button
										>
									</form>
								</Table.Cell>
							{/if}
						</Table.Row>
					{:else}
						<Table.Row>
							<Table.Cell
								colspan={10 + (showSerial ? 1 : 0) + (locked ? 0 : 1)}
								class="py-10 text-center text-muted-foreground">No items yet.</Table.Cell
							>
						</Table.Row>
					{/each}
				</Table.Body>
				{#if data.lines.length}
					<!-- Column totals (quantity, price and weight follow unsaved edits). -->
					<Table.Footer>
						<Table.Row class="font-medium hover:bg-transparent">
							{#if showSerial}<Table.Cell class="pl-6"></Table.Cell>{/if}
							<Table.Cell></Table.Cell>
							<Table.Cell class="num text-right">{liveUnits.toLocaleString('en-PK')}</Table.Cell>
							<Table.Cell class="num text-right"
								>{isRmb ? '¥' : 'Rs '}{(itemsForeign / 100).toLocaleString('en-PK', {
									maximumFractionDigits: 2
								})}</Table.Cell
							>
							<Table.Cell class="num text-right"
								>{liveGrams.toLocaleString('en-PK', { maximumFractionDigits: 1 })} g</Table.Cell
							>
							<Table.Cell></Table.Cell>
							<Table.Cell></Table.Cell>
							<Table.Cell></Table.Cell>
							<Table.Cell></Table.Cell>
							<Table.Cell></Table.Cell>
							{#if !locked}<Table.Cell></Table.Cell>{/if}
						</Table.Row>
					</Table.Footer>
				{/if}
			</Table.Root>
		</Card.Content>
	</Card.Root>

	<Card.Root class={!data.shipment.transportSet && canEdit ? 'border-warning/40' : ''}>
		<Card.Header>
			<div class="flex flex-wrap items-center justify-between gap-2">
				<Card.Title>Transport</Card.Title>
				<div class="flex items-center gap-3">
					{#if correcting && shipDirty}
						<StatusBadge tone="warning" label="Part of the correction" />
					{:else if !locked}
						{#if shipDirty}
							<StatusBadge tone="warning" label="Not applied yet" />
						{:else if data.shipment.ddpPending}
							<StatusBadge tone="warning" label="Pending — enter box weight" />
						{:else if !data.shipment.transportSet}
							<StatusBadge tone="warning" label="Required before arrival" />
						{:else}
							<span class="flex items-center gap-1.5 text-sm text-success"
								><CircleCheck class="size-4" /> Applied to items</span
							>
						{/if}
					{/if}
					{#if canEdit && !shipForm}
						<Button variant="ghost" size="sm" onclick={() => (shipOpen = true)}
							><Pencil /> Edit</Button
						>
					{/if}
				</div>
			</div>
		</Card.Header>
		<Card.Content>
			<form
				method="POST"
				action={formAction('shipment')}
				use:enhance={act('shipment', closeShip)}
				class="grid gap-5"
			>
				<fieldset disabled={!canEdit} class="contents">
					<input type="hidden" name="mode" value={ship.mode} />
					<input type="hidden" name="split" value={ship.split} />

					{#if !shipForm}
						<!-- Applied: the figures only; Edit opens the form. -->
						<input type="hidden" name="china" value={ship.china} />
						<input type="hidden" name="fee" value={ship.fee} />
						<input type="hidden" name="feeRate" value={ship.feeRate} />
						<div class="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3 lg:grid-cols-5">
							{@render fact('Charged', data.shipment.fixed ? 'Fixed bill' : 'Per kg')}
							{#if data.shipment.fixed}
								{@render fact('Bill', formatRs(data.shipment.ddpTotal ?? 0))}
								{@render fact('Shared by', data.shipment.split === 'value' ? 'Price' : 'Weight')}
							{:else}
								{@render fact('Billed box weight', `${ship.kg} kg`)}
								{@render fact('Rate', `${formatRs(b.ddpRatePerKg)} / kg`)}
							{/if}
							{#if isRmb}
								{@render fact(
									'China shipping',
									num(ship.china) ? `¥${num(ship.china)} · ${formatRs(chinaRs)}` : '—'
								)}
							{/if}
							{#if num(ship.fee)}
								{@render fact(
									'Card fee',
									`$${num(ship.fee)} × ${num(ship.feeRate)} · ${formatRs(feeRs)}`
								)}
							{/if}
							{@render fact('Transport total', formatRs((live.total ?? 0) + chinaRs), true)}
						</div>
						{@render notes()}
					{:else}
						<div class="grid gap-1.5">
							<span class="text-sm font-medium">How was transport charged?</span>
							<div class="flex flex-wrap items-center gap-3">
								{@render segmented(
									[
										['perkg', 'Per kg'],
										['fixed', 'Fixed bill']
									],
									ship.mode,
									(m) => (shipEdit = { ...ship, mode: m as ShipMode })
								)}
								<span class="text-xs text-muted-foreground">
									{ship.mode === 'fixed'
										? 'e.g. local carriage — one amount for the whole purchase'
										: 'billed box weight × rate, shared by item weight'}
								</span>
							</div>
						</div>

						<div class="flex flex-wrap items-end gap-x-4 gap-y-4">
							{#if ship.mode === 'fixed'}
								<div class="grid gap-1.5">
									<Label for="bill">Bill amount (Rs)</Label>
									<Input
										id="bill"
										name="bill"
										inputmode="decimal"
										class="w-36"
										value={ship.bill}
										oninput={(ev) => (shipEdit = { ...ship, bill: ev.currentTarget.value })}
										placeholder="e.g. 1500"
									/>
								</div>
								<div class="grid gap-1.5">
									<span class="text-sm font-medium">Share it by</span>
									{@render segmented(
										[
											['weight', 'Weight'],
											['value', 'Price']
										],
										ship.split,
										(m) => (shipEdit = { ...ship, split: m as 'weight' | 'value' })
									)}
								</div>
							{:else}
								<div class="grid gap-1.5">
									<Label for="billedKg">Billed box weight (kg)</Label>
									<Input
										id="billedKg"
										name="billedKg"
										inputmode="decimal"
										class="w-36"
										value={ship.kg}
										oninput={(ev) => (shipEdit = { ...ship, kg: ev.currentTarget.value })}
										placeholder="when boxes arrive"
									/>
								</div>
								<span class="pb-2 text-muted-foreground">×</span>
								<div class="grid gap-1.5">
									<Label for="ddp">Rate per kg (Rs)</Label>
									<Input
										id="ddp"
										name="ddp"
										inputmode="decimal"
										class="w-32"
										value={ship.rate}
										oninput={(ev) => (shipEdit = { ...ship, rate: ev.currentTarget.value })}
									/>
								</div>
							{/if}
							<span class="num pb-2 text-sm">
								=
								{#if live.total === null}
									<span class="text-warning"
										>~{formatRs(data.totals.ddp - data.totals.china)} estimated</span
									>
								{:else}
									<b>{formatRs(live.total)}</b>
								{/if}
							</span>
						</div>

						{#if isRmb}
							<div class="grid gap-1.5 border-t pt-4">
								<Label for="china"
									>China shipping (¥) <span class="font-normal text-muted-foreground"
										>— supplier → forwarder, optional</span
									></Label
								>
								<div class="flex items-center gap-3">
									<Input
										id="china"
										name="china"
										inputmode="decimal"
										class="w-32"
										value={ship.china}
										oninput={(ev) => (shipEdit = { ...ship, china: ev.currentTarget.value })}
										placeholder="e.g. 25"
									/>
									{#if num(ship.china)}
										<span class="num text-sm text-muted-foreground">= {formatRs(chinaRs)}</span>
									{/if}
								</div>
							</div>
						{:else}
							<input type="hidden" name="china" value="" />
						{/if}

						{#if isRmb || num(ship.fee)}
							<div class="grid gap-1.5 border-t pt-4">
								<span class="text-sm font-medium"
									>Card fee <span class="font-normal text-muted-foreground"
										>— foreign-currency handling fee when paid by card, optional</span
									></span
								>
								<div class="flex flex-wrap items-end gap-x-4 gap-y-3">
									<div class="grid gap-1.5">
										<Label for="fee" class="text-xs text-muted-foreground">Fee ($)</Label>
										<Input
											id="fee"
											name="fee"
											inputmode="decimal"
											class="w-28"
											value={ship.fee}
											oninput={(ev) => (shipEdit = { ...ship, fee: ev.currentTarget.value })}
											placeholder="e.g. 3.5"
										/>
									</div>
									<span class="pb-2 text-muted-foreground">×</span>
									<div class="grid gap-1.5">
										<Label for="feeRate" class="text-xs text-muted-foreground">Rs per $1</Label>
										<Input
											id="feeRate"
											name="feeRate"
											inputmode="decimal"
											class={['w-28', num(ship.fee) && !num(ship.feeRate) && 'border-danger']}
											value={ship.feeRate}
											oninput={(ev) => (shipEdit = { ...ship, feeRate: ev.currentTarget.value })}
											placeholder="e.g. 285"
										/>
									</div>
									{#if feeRs}
										<span class="num pb-2 text-sm text-muted-foreground"
											>= {formatRs(feeRs)}, shared by price</span
										>
									{/if}
								</div>
							</div>
						{:else}
							<input type="hidden" name="fee" value="" />
							<input type="hidden" name="feeRate" value="" />
						{/if}

						<div
							class="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted/50 px-4 py-3 text-sm"
						>
							<div class="grid gap-0.5">
								<div>
									{#if live.total === null}
										<span class="text-warning"
											>Enter the billed box weight when the boxes arrive.</span
										>
									{:else if live.total === 0 && !chinaRs}
										No transport on this purchase.
									{:else}
										<b class="num text-base">{formatRs((live.total ?? 0) + chinaRs)}</b> shared
										across the items by <b>{live.split === 'value' ? 'price' : 'weight'}</b>
										{#if chinaRs}<span class="text-muted-foreground"
												>(incl. {formatRs(chinaRs)} China shipping)</span
											>{/if}
									{/if}
									{#if feeRs}<span class="text-muted-foreground">
											· card fee {formatRs(feeRs)} shared by price</span
										>
									{/if}
								</div>
								{@render notes()}
							</div>
							{#if shipDirty || (shipOpen && data.shipment.transportSet)}
								<div class="flex items-center gap-2">
									<Button type="button" variant="ghost" onclick={closeShip}
										>{shipDirty ? 'Undo' : 'Cancel'}</Button
									>
									{#if !locked && shipDirty}
										<Button type="submit" disabled={!!busy}
											>{busy === 'shipment' ? 'Applying…' : 'Save & apply'}</Button
										>
									{/if}
								</div>
							{/if}
						</div>
					{/if}
				</fieldset>
			</form>
		</Card.Content>
	</Card.Root>

	{#snippet fact(label: string, value: string, strong = false)}
		<div class="grid gap-0.5">
			<span class="text-xs text-muted-foreground">{label}</span>
			<span class={['num', strong ? 'font-semibold' : 'font-medium']}>{value}</span>
		</div>
	{/snippet}

	{#snippet notes()}
		{#if live.fallback}
			<div class="text-xs text-warning">
				{data.shipment.itemsWithoutWeight} items have no weight, so it's shared by price.
			</div>
		{/if}
		{#if live.overhead !== null}
			<div class={['text-xs', live.overhead < 0 ? 'text-danger' : 'text-muted-foreground']}>
				{live.overhead < 0
					? "Billed weight is less than the items' weights — check the item weights."
					: `Box is ${(live.overhead * 100).toFixed(0)}% heavier than the items (cartons, packing).`}
			</div>
		{/if}
	{/snippet}

	<Dialog.Root bind:open={packOpen}>
		<Dialog.Content class="sm:max-w-md">
			<Dialog.Header>
				<Dialog.Title>Export packing slip</Dialog.Title>
				<Dialog.Description>
					Both are optional and print at the top of the PDF. Empty ones are left out.
				</Dialog.Description>
			</Dialog.Header>
			<form class="grid gap-4" onsubmit={exportPacking}>
				<div class="grid gap-1.5">
					<Label for="packTracking">Tracking ID</Label>
					<Input id="packTracking" bind:value={packTracking} maxlength={200} autocomplete="off" />
				</div>
				<div class="grid gap-1.5">
					<Label for="packMark">Shipping mark</Label>
					<Input id="packMark" bind:value={packMark} maxlength={200} autocomplete="off" />
				</div>
				{#if packError}<p class="text-sm text-danger" role="alert">{packError}</p>{/if}
				<Dialog.Footer>
					<Button type="button" variant="ghost" onclick={() => (packOpen = false)}>Cancel</Button>
					<Button type="submit" disabled={!!busy}
						><FileDown /> {busy === 'packing' ? 'Exporting…' : 'Download PDF'}</Button
					>
				</Dialog.Footer>
			</form>
		</Dialog.Content>
	</Dialog.Root>

	<Dialog.Root bind:open={arriveOpen}>
		<Dialog.Content class="sm:max-w-xl">
			<Dialog.Header>
				<Dialog.Title>Mark “{b.ref}” arrived?</Dialog.Title>
				<Dialog.Description>
					Adds the stock to Shopify and updates costs in Shopify. <span
						class="font-medium text-warning">This can't be undone from here.</span
					>
				</Dialog.Description>
			</Dialog.Header>
			<div class="grid gap-3 text-sm">
				<div
					class="grid grid-cols-2 gap-x-6 gap-y-1 rounded-lg bg-muted/50 px-3 py-2 sm:grid-cols-4"
				>
					<div>
						<div class="text-xs text-muted-foreground">Arrived on</div>
						<div class="font-medium">{fmtShort(arriveDate)} (today)</div>
					</div>
					<div>
						<div class="text-xs text-muted-foreground">Units</div>
						<div class="num font-medium">
							{data.totals.units}
							<span class="text-xs font-normal text-muted-foreground"
								>· {productCount}
								{productCount === 1 ? 'product' : 'products'} · {data.lines.length} variants</span
							>
						</div>
					</div>
					<div>
						<div class="text-xs text-muted-foreground">Transport</div>
						<div class="num font-medium">
							{formatRs(data.totals.ddp)}
							<span class="text-xs font-normal text-muted-foreground"
								>{data.shipment.fixed ? 'fixed bill' : 'per kg'}</span
							>
						</div>
					</div>
					<div>
						<div class="text-xs text-muted-foreground">Landed total</div>
						<div class="num font-medium">{formatRs(data.totals.landed)}</div>
					</div>
				</div>

				<div class="max-h-64 overflow-auto rounded-lg border">
					<table class="w-full text-sm">
						<thead class="sticky top-0 bg-background text-xs text-muted-foreground">
							<tr>
								<th class="px-3 py-1.5 text-left font-normal">Product</th>
								<th class="px-2 py-1.5 text-right font-normal">Stock</th>
								<th class="px-3 py-1.5 text-right font-normal">Cost</th>
							</tr>
						</thead>
						<tbody>
							{#each arrivePlan as p (p.l.id)}
								<tr class={['border-t', p.big && 'bg-warning-soft/50']}>
									<td class="max-w-64 px-3 py-1.5">
										<div class="flex items-center gap-2">
											<Thumb
												src={p.l.variant?.imageUrl ?? null}
												alt={p.l.variant?.productTitle ?? ''}
												size={32}
											/>
											<div class="min-w-0">
												<div class="truncate">{p.l.variant?.productTitle ?? '—'}</div>
												{#if p.l.variant?.variantTitle}<div
														class="truncate text-xs text-muted-foreground"
													>
														{p.l.variant.variantTitle}
													</div>{/if}
												{#if p.weightFrom !== null}<div class="text-xs text-info">
														Weight {p.weightFrom || '—'} g → {p.l.unitWeightG} g in Shopify
													</div>{/if}
											</div>
										</div>
									</td>
									<td class="num px-2 py-1.5 text-right whitespace-nowrap"
										>{p.have} <span class="text-success">+{p.l.qty}</span></td
									>
									<td class="num px-3 py-1.5 text-right whitespace-nowrap">
										{p.old ? formatRs(p.old) : 'none'} → <b>{formatRs(p.newAvg)}</b>
										{#if p.big}<div class="text-xs text-warning">
												big change — check price/weight
											</div>{/if}
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				{#if weightUpdates}
					<p class="text-xs text-info">
						{weightUpdates}
						{weightUpdates === 1 ? 'product weight' : 'product weights'} will be updated in Shopify to
						the weights on this purchase.
					</p>
				{/if}
				<p class="text-xs text-muted-foreground">
					New cost = average of the stock you have and this purchase (approximate until it's saved).
				</p>

				<div class="grid gap-1.5">
					<Label for="arriveCheck">Type the total units ({data.totals.units}) to confirm</Label>
					<Input
						id="arriveCheck"
						bind:value={arriveTyped}
						inputmode="numeric"
						autocomplete="off"
						class="w-40"
						onkeydown={(ev) => {
							if (ev.key === 'Enter' && arriveOk) {
								ev.preventDefault();
								arriveConfirmed = true;
								arriveForm?.requestSubmit();
							}
						}}
					/>
				</div>
			</div>
			<Dialog.Footer>
				<Button variant="ghost" onclick={() => (arriveOpen = false)}>Cancel</Button>
				<Button
					disabled={!arriveOk || !!busy}
					onclick={() => {
						arriveConfirmed = true;
						arriveForm?.requestSubmit();
					}}>Add {data.totals.units} units to stock</Button
				>
			</Dialog.Footer>
		</Dialog.Content>
	</Dialog.Root>

	<Dialog.Root bind:open={correctOpen}>
		<Dialog.Content class="sm:max-w-2xl">
			<Dialog.Header>
				<Dialog.Title>Correct “{b.ref}”?</Dialog.Title>
				<Dialog.Description>
					Updates this purchase, the stock and the costs. <span class="font-medium text-warning"
						>Check the changes below carefully.</span
					>
				</Dialog.Description>
			</Dialog.Header>
			{#if preview}
				<div class="grid gap-3 text-sm">
					<div class="grid grid-cols-3 gap-x-6 rounded-lg bg-muted/50 px-3 py-2">
						{#each [['Units', String(preview.units[0]), String(preview.units[1])], ['Transport', formatRs(preview.ddp[0]), formatRs(preview.ddp[1])], ['Landed total', formatRs(preview.landed[0]), formatRs(preview.landed[1])]] as [label, from, to] (label)}
							<div>
								<div class="text-xs text-muted-foreground">{label}</div>
								<div class="num font-medium">
									{#if from === to}{to}{:else}<span class="text-muted-foreground line-through"
											>{from}</span
										>
										{to}{/if}
								</div>
							</div>
						{/each}
					</div>
					<div class="max-h-72 overflow-auto rounded-lg border">
						<table class="w-full text-sm">
							<thead class="sticky top-0 bg-background text-xs text-muted-foreground">
								<tr>
									<th class="px-3 py-1.5 text-left font-normal">Product</th>
									<th class="px-2 py-1.5 text-right font-normal">Qty</th>
									<th class="px-3 py-1.5 text-right font-normal">Cost</th>
								</tr>
							</thead>
							<tbody>
								{#each edited.length ? edited : preview.lines as l (l.id)}
									{@const [product, variant] = split(l.title)}
									<tr class="border-t">
										<td class="max-w-72 px-3 py-1.5">
											<div class="flex items-center gap-2">
												<Thumb src={l.imageUrl} alt={l.title} size={32} />
												<div class="min-w-0">
													<div class="truncate" title={l.title}>{product}</div>
													{#if variant}<div class="truncate text-xs text-muted-foreground">
															{variant}
														</div>{/if}
													{#if l.price[0] !== l.price[1]}<div class="text-xs text-muted-foreground">
															Price {sym}{l.price[0] / 100} → {sym}{l.price[1] / 100}
														</div>{/if}
													{#if l.weight[0] !== l.weight[1]}<div class="text-xs text-info">
															Weight {l.weight[0]} g → {l.weight[1]} g (also in Shopify)
														</div>{/if}
												</div>
											</div>
										</td>
										<td class="num px-2 py-1.5 text-right whitespace-nowrap">
											{#if l.qtyDelta}
												{l.qty[0]} → <b>{l.qty[1]}</b>
												{#if shopifyFixed}<div class="text-xs text-muted-foreground">
														Shopify already done
													</div>{:else}<div
														class={['text-xs', l.qtyDelta > 0 ? 'text-success' : 'text-danger']}
													>
														{l.qtyDelta > 0 ? '+' : ''}{l.qtyDelta} in Shopify
													</div>{/if}
											{:else}{l.qty[1]}{/if}
										</td>
										<td class="num px-3 py-1.5 text-right whitespace-nowrap">
											{#if l.avg[0] !== l.avg[1]}{formatRs(l.avg[0])} →
												<b>{formatRs(l.avg[1])}</b>{:else}<span class="text-muted-foreground"
													>no change</span
												>{/if}
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
					{#if edited.length && shifted.length}
						<p class="text-xs text-muted-foreground">
							{shifted.length} other {shifted.length === 1 ? 'line' : 'lines'}: cost moves by at
							most {formatRs(maxShift)} each — their share of the transport changes with the new weights
							/ values.
						</p>
					{/if}

					{#if moved.length}
						<label class="flex items-start gap-2 rounded-lg border px-3 py-2">
							<input type="checkbox" bind:checked={shopifyFixed} class="mt-0.5 size-4" />
							<span>
								<span class="font-medium">I already fixed the stock in Shopify by hand</span>
								<span class="block text-xs text-muted-foreground">
									{#if shopifyFixed}
										Shopify stock is left alone.
										{#each moved as l (l.id)}
											<span class="block"
												>{l.title}: {l.match
													? `the matching stock change (${l.qtyDelta > 0 ? '+' : ''}${l.qtyDelta}${l.match.reason ? `, marked ${l.match.reason}` : ''}) will be removed`
													: 'no matching stock change found yet — fine if the panel has not synced since'}</span
											>
										{/each}
									{:else}
										Shopify stock will change by the differences shown above.
									{/if}
								</span>
							</span>
						</label>
					{/if}

					<div class="grid gap-1.5">
						<Label for="correctCheck"
							>{unitDelta !== 0
								? `Type the unit change (${confirmCode}) to confirm`
								: `Type the number of lines changing (${confirmCode}) to confirm`}</Label
						>
						<Input
							id="correctCheck"
							bind:value={correctTyped}
							inputmode="numeric"
							autocomplete="off"
							class="w-40"
							onkeydown={(ev) => {
								if (ev.key === 'Enter' && correctOk && !busy) {
									ev.preventDefault();
									applyCorrection();
								}
							}}
						/>
					</div>
				</div>
			{/if}
			<Dialog.Footer>
				<Button variant="ghost" onclick={() => (correctOpen = false)}>Back</Button>
				<Button disabled={!correctOk || !!busy} onclick={applyCorrection}
					>{busy === 'correct' ? 'Correcting…' : 'Apply correction'}</Button
				>
			</Dialog.Footer>
		</Dialog.Content>
	</Dialog.Root>

	<ProductPickerDialog
		bind:open={pickerOpen}
		options={data.options}
		existing={onPurchase}
		busy={busy === 'addMany'}
		onadd={async (ids) => {
			addIds = JSON.stringify(ids);
			await tick();
			addForm?.requestSubmit();
		}}
	/>

	{#snippet segmented(options: [string, string][], value: string, pick: (v: string) => void)}
		<div class="flex h-9 items-center rounded-md border p-0.5">
			{#each options as [v, label] (v)}
				<button
					type="button"
					class={[
						'h-full rounded px-3 text-sm',
						value === v ? 'bg-secondary font-medium' : 'text-muted-foreground hover:bg-accent'
					]}
					aria-pressed={value === v}
					onclick={() => pick(v)}>{label}</button
				>
			{/each}
		</div>
	{/snippet}

	{#if !locked}
		<form
			method="POST"
			action={formAction('delete')}
			class="flex justify-end"
			use:enhance={async ({ cancel }) => {
				const ok = await ask({
					title: `Delete purchase “${b.ref}”?`,
					description: `Its ${data.lines.length} items are removed too.`,
					confirmLabel: 'Delete',
					destructive: true
				});
				if (!ok) return cancel();
			}}
		>
			<Button type="submit" variant="ghost" size="sm" class="text-danger">Delete purchase</Button>
		</form>
	{/if}
</div>

{#if correcting && (dirty || shipDirty)}
	<div
		class="fixed inset-x-0 bottom-0 z-20 flex items-center justify-end gap-3 border-t bg-background/95 px-6 py-3 backdrop-blur md:left-(--sidebar-width)"
	>
		<span class="text-sm text-muted-foreground"
			>{dirty} changed line{dirty === 1 ? '' : 's'}{shipDirty ? ' · transport changed' : ''}</span
		>
		<Button variant="ghost" onclick={stopCorrecting}>Discard</Button>
		<Button disabled={!!busy} onclick={reviewCorrection}
			>{busy === 'preview' ? 'Checking…' : 'Review correction'}</Button
		>
	</div>
{:else if dirty}
	<form
		method="POST"
		action={formAction('items')}
		use:enhance={act('items', () => {
			// Lines still missing a quantity or price stay unsaved (and highlighted).
			edits = Object.fromEntries(Object.entries(edits).filter(([, x]) => missing(x)));
		})}
		class="fixed inset-x-0 bottom-0 z-20 flex items-center justify-end gap-3 border-t bg-background/95 px-6 py-3 backdrop-blur md:left-(--sidebar-width)"
	>
		<input
			type="hidden"
			name="rows"
			value={JSON.stringify(validEdits.map(([id, x]) => ({ id, ...x })))}
		/>
		<span class="text-sm text-muted-foreground">
			{dirty} unsaved line{dirty === 1 ? '' : 's'}
			{#if invalidEdits}<span class="text-danger"
					>· {invalidEdits} missing qty or price — won't be saved</span
				>{/if}
		</span>
		<Button type="button" variant="ghost" onclick={() => (edits = {})}>Discard</Button>
		<Button type="submit" disabled={!!busy || !validEdits.length}
			>{busy === 'items' ? 'Saving…' : 'Save items'}</Button
		>
	</form>
{/if}
