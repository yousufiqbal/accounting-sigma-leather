<script lang="ts">
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import { toast } from 'svelte-sonner';
	import Check from '@lucide/svelte/icons/check';
	import Copy from '@lucide/svelte/icons/copy';
	import ExternalLink from '@lucide/svelte/icons/external-link';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
	import Search from '@lucide/svelte/icons/search';
	import Send from '@lucide/svelte/icons/send';
	import X from '@lucide/svelte/icons/x';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Sheet from '#lib/components/ui/sheet/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import Stat from '#lib/components/app/stat.svelte';
	import StatusBadge from '#lib/components/app/status-badge.svelte';
	import Thumb from '#lib/components/app/thumb.svelte';
	import { formAction } from '#lib/form-action.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	type Group = (typeof data.groups)[number];

	/** Carts at or above this stand out in the list. */
	const HIGH_VALUE_PAISA = 10_000 * 100;
	const HOUR = 60 * 60 * 1000;

	// ── busy buttons ─────────────────────────────────────────────────────────
	let busy = $state<string | null>(null);
	const running = (key: string) => () => {
		busy = key;
		return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
			await update({ reset: false });
			busy = null;
		};
	};

	// ── selection (bulk) ─────────────────────────────────────────────────────
	let selected = $state<string[]>([]);
	const visibleKeys = $derived(data.groups.map((g) => g.key));
	// drop selections that left the page (after an action or a tab change)
	const picked = $derived(selected.filter((k) => visibleKeys.includes(k)));
	const pickedIds = $derived(
		data.groups.filter((g) => picked.includes(g.key)).flatMap((g) => g.ids).join(',')
	);
	const allPicked = $derived(picked.length > 0 && picked.length === visibleKeys.length);
	const toggle = (key: string) =>
		(selected = selected.includes(key) ? selected.filter((k) => k !== key) : [...selected, key]);
	const bulkDone = () => {
		busy = 'bulk';
		return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
			await update({ reset: false });
			busy = null;
			selected = [];
		};
	};

	// ── detail sheet ─────────────────────────────────────────────────────────
	let openKey = $state<string | null>(null);
	const detail = $derived(data.groups.find((g) => g.key === openKey) ?? null);

	// ── formatting ───────────────────────────────────────────────────────────
	const TONE = {
		open: 'info',
		sending: 'warning',
		reminded: 'warning',
		recovered: 'success',
		dismissed: 'muted',
		expired: 'muted',
		failed: 'danger'
	} as const;
	const LABEL: Record<string, string> = { reminded: 'emailed', open: 'new' };

	const rs = (paisa: number) => `Rs. ${Math.round(paisa / 100).toLocaleString('en-PK')}`;
	const fmtDate = (iso: string | null) =>
		iso
			? new Date(iso).toLocaleString('en-GB', {
					day: 'numeric',
					month: 'short',
					hour: '2-digit',
					minute: '2-digit',
					timeZone: 'Asia/Karachi'
				})
			: '—';
	const ago = (iso: string | null) => {
		if (!iso) return '—';
		const ms = Date.now() - new Date(iso).getTime();
		if (ms < HOUR) return `${Math.max(1, Math.round(ms / 60000))}m ago`;
		if (ms < 24 * HOUR) return `${Math.round(ms / HOUR)}h ago`;
		return `${Math.round(ms / (24 * HOUR))}d ago`;
	};
	const isOld = (iso: string | null) => !!iso && Date.now() - new Date(iso).getTime() > 24 * HOUR;
	const name = (r: { firstName: string | null; lastName: string | null }) =>
		[r.firstName, r.lastName].filter(Boolean).join(' ') || '—';
	const followUp = (s: string) => s === 'open' || s === 'sending' || s === 'failed';
	const canClose = (s: string) => followUp(s) || s === 'reminded';
	const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '—');

	async function copy(text: string, what: string) {
		try {
			await navigator.clipboard.writeText(text);
			toast.success(`${what} copied`);
		} catch {
			toast.error('Could not copy');
		}
	}

	function href(changes: Record<string, string | number | null>) {
		const p = new URLSearchParams(page.url.searchParams.toString());
		for (const [k, v] of Object.entries(changes)) {
			if (v === null || v === '') p.delete(k);
			else p.set(k, String(v));
		}
		if (!('page' in changes)) p.delete('page');
		return `?${p}`;
	}

	const needsSetup = $derived(!data.setup.resend || !data.setup.secret || !data.setup.cron);
	const ins = $derived(data.insights);
</script>

<div class="grid gap-6">
	<div class="flex flex-wrap items-end justify-between gap-3">
		<div class="max-w-2xl">
			<h1 class="text-2xl font-semibold tracking-tight">Abandoned checkouts</h1>
			<p class="text-sm text-muted-foreground">
				Shoppers who typed their phone or email on the store's checkout but didn't order. Every 2 hours,
				those idle for an hour get one reminder email with a link back to their cart, and checkouts idle
				for a week expire. Orders placed any other way are found in Shopify and marked recovered.
			</p>
		</div>
		<form method="POST" action={formAction('remindAll')} use:enhance={running('remindAll')}>
			<Button type="submit" disabled={busy === 'remindAll'} title="Same as the automatic run, right now">
				{#if busy === 'remindAll'}<LoaderCircle class="animate-spin" />{:else}<Send />{/if}
				Send reminders
			</Button>
		</form>
	</div>

	{#if needsSetup}
		<Card.Root class="border-warning/40">
			<Card.Content class="grid gap-3 text-sm">
				<div class="font-medium">Setup</div>
				<ul class="grid gap-1 text-muted-foreground">
					<li>{data.setup.resend ? '✓' : '✗'} RESEND_API_KEY</li>
					<li>{data.setup.secret ? '✓' : '✗'} BACK_IN_STOCK_SECRET (same value in the storefront)</li>
					<li>{data.setup.cron ? '✓' : '✗'} CRON_SECRET (sent by the GitHub job every 2 hours)</li>
				</ul>
			</Card.Content>
		</Card.Root>
	{/if}

	<!-- ── Insights ─────────────────────────────────────────────────────── -->
	<section class="grid gap-3">
		<div class="flex items-center gap-1" data-sveltekit-reset="false">
			<span class="mr-1 text-sm font-medium">Last {ins.days} days</span>
			<Button href={href({ d: '7' })} size="xs" variant={ins.days === 7 ? 'secondary' : 'ghost'}>7 days</Button>
			<Button href={href({ d: null })} size="xs" variant={ins.days === 30 ? 'secondary' : 'ghost'}>30 days</Button>
		</div>
		<div class="grid grid-cols-2 gap-3 md:grid-cols-4">
			<Stat label="Abandoned" hint="Shoppers, repeat attempts counted once">{ins.started}</Stat>
			<Stat label="Recovered" hint="{pct(ins.recovered, ins.started)} recovery rate">{ins.recovered}</Stat>
			<Stat label="Recovered value" hint="{ins.afterEmail} after our email · {ins.onOwn} on their own">
				<span class="text-success">{rs(ins.recoveredPaisa)}</span>
			</Stat>
			<Stat label="Not recovered" hint="Cart value still left behind">{rs(ins.lostPaisa)}</Stat>
		</div>
	</section>

	<!-- ── List ─────────────────────────────────────────────────────────── -->
	<Card.Root>
		<Card.Header class="gap-3">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<div class="flex flex-wrap items-center gap-1" data-sveltekit-reset="false">
					{#each data.tabs as tb (tb.key)}
						<Button
							href={href({ tab: tb.key === 'follow' ? null : tb.key })}
							size="xs"
							variant={data.tab === tb.key ? 'secondary' : 'ghost'}
						>
							{tb.label}
							<span class="num text-muted-foreground">{tb.count}</span>
						</Button>
					{/each}
				</div>
				<form method="GET" class="relative w-full sm:w-64" data-sveltekit-keepfocus data-sveltekit-reset="false">
					{#each [...page.url.searchParams].filter(([k]) => k !== 'q' && k !== 'page') as [k, v] (k)}
						<input type="hidden" name={k} value={v} />
					{/each}
					<Search class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
					<Input name="q" value={data.q} placeholder="Name, phone, email, city, product" class="h-9 pl-8" type="search" />
				</form>
			</div>

			{#if picked.length}
				<div class="flex flex-wrap items-center gap-2 rounded-md bg-muted px-3 py-2 text-sm">
					<span class="font-medium">{picked.length} selected</span>
					<form method="POST" action={formAction('check')} use:enhance={bulkDone}>
						<input type="hidden" name="ids" value={pickedIds} />
						<Button type="submit" size="xs" variant="outline" disabled={busy === 'bulk'}>
							<Search /> Check Shopify
						</Button>
					</form>
					<form method="POST" action={formAction('recovered')} use:enhance={bulkDone}>
						<input type="hidden" name="ids" value={pickedIds} />
						<Button type="submit" size="xs" variant="outline" disabled={busy === 'bulk'}>
							<Check /> Mark recovered
						</Button>
					</form>
					<form method="POST" action={formAction('dismiss')} use:enhance={bulkDone}>
						<input type="hidden" name="ids" value={pickedIds} />
						<Button type="submit" size="xs" variant="outline" disabled={busy === 'bulk'}>
							<X /> Dismiss
						</Button>
					</form>
					{#if busy === 'bulk'}<LoaderCircle class="size-4 animate-spin" />{/if}
					<Button size="xs" variant="ghost" class="ml-auto" onclick={() => (selected = [])}>Clear</Button>
				</div>
			{/if}
		</Card.Header>

		<Card.Content class="overflow-x-auto px-0">
			{#if data.groups.length === 0}
				<p class="px-6 text-sm text-muted-foreground">
					{data.q ? `Nothing matches “${data.q}”.` : 'Nothing here.'}
				</p>
			{:else}
				<Table.Root>
					<Table.Header>
						<Table.Row>
							<Table.Head class="w-10 pl-6">
								<input
									type="checkbox"
									class="size-4 align-middle"
									aria-label="Select all on this page"
									checked={allPicked}
									onchange={() => (selected = allPicked ? [] : [...visibleKeys])}
								/>
							</Table.Head>
							<Table.Head>Customer</Table.Head>
							<Table.Head>Items</Table.Head>
							<Table.Head class="text-right">Total</Table.Head>
							<Table.Head>Status</Table.Head>
							<Table.Head>Last active</Table.Head>
							<Table.Head class="pr-6"></Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each data.groups as g (g.key)}
							{@const r = g.attempts[0]}
							{@const high = r.totalPaisa >= HIGH_VALUE_PAISA}
							<Table.Row class={picked.includes(g.key) ? 'bg-muted/50' : ''}>
								<Table.Cell class="pl-6">
									<input
										type="checkbox"
										class="size-4 align-middle"
										aria-label="Select {name(r)}"
										checked={picked.includes(g.key)}
										onchange={() => toggle(g.key)}
									/>
								</Table.Cell>
								<Table.Cell>
									<button type="button" class="text-left hover:underline" onclick={() => (openKey = g.key)}>
										<span class="font-medium">{name(r)}</span>
										{#if g.attempts.length > 1}
											<span class="ml-1 rounded-full bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
												>{g.attempts.length} attempts</span
											>
										{/if}
									</button>
									<div class="max-w-64 truncate text-xs text-muted-foreground">
										{[r.phone, r.email].filter(Boolean).join(' · ')}
									</div>
									{#if r.city}<div class="text-xs text-muted-foreground">{r.city}</div>{/if}
									{#if g.note}
										<div class="mt-1 max-w-64 truncate text-xs text-foreground/80" title={g.note}>📝 {g.note}</div>
									{/if}
								</Table.Cell>
								<Table.Cell>
									<button type="button" class="flex items-center gap-2 text-left" onclick={() => (openKey = g.key)}>
										{#each r.items.slice(0, 3) as i (i.variantId)}
											<Thumb src={i.imageUrl} alt={i.productTitle} zoom={false} />
										{/each}
										<div class="min-w-0 text-xs text-muted-foreground">
											<div class="max-w-44 truncate">{r.items[0]?.productTitle}</div>
											{#if r.itemCount > 1}<div>{r.itemCount} items</div>{/if}
										</div>
									</button>
								</Table.Cell>
								<Table.Cell class="num text-right">
									<span class={high ? 'font-semibold text-foreground' : ''}>{rs(r.totalPaisa)}</span>
									{#if high}<div class="text-xs font-medium text-warning">high value</div>{/if}
									{#if r.payment === 'advance'}<div class="text-xs text-muted-foreground">advance</div>{/if}
								</Table.Cell>
								<Table.Cell>
									<span title={r.error ?? undefined}>
										<StatusBadge tone={TONE[g.status]} label={LABEL[g.status] ?? g.status} />
									</span>
									{#if g.recoveredOrder}<div class="text-xs text-muted-foreground">{g.recoveredOrder}</div>{/if}
									{#if r.remindedAt}<div class="text-xs text-muted-foreground">emailed {ago(r.remindedAt)}</div>{/if}
								</Table.Cell>
								<Table.Cell class="text-xs whitespace-nowrap">
									<span
										class={followUp(g.status) && isOld(r.updatedAt) ? 'font-medium text-danger' : 'text-muted-foreground'}
										title={fmtDate(r.updatedAt)}>{ago(r.updatedAt)}</span
									>
								</Table.Cell>
								<Table.Cell class="pr-6 text-right">
									<div class="flex justify-end gap-1">
										{#if r.email && (r.status === 'open' || r.status === 'failed')}
											<form method="POST" action={formAction('remind')} use:enhance={running(r.id)}>
												<input type="hidden" name="id" value={r.id} />
												<Button type="submit" size="sm" variant="ghost" disabled={busy === r.id} title="Email the reminder now">
													{#if busy === r.id}<LoaderCircle class="animate-spin" />{:else}<Send />{/if}
													Email
												</Button>
											</form>
										{/if}
										{#if canClose(g.status)}
											<form method="POST" action={formAction('recovered')} use:enhance>
												<input type="hidden" name="ids" value={g.openIds.join(',')} />
												<Button type="submit" size="icon" variant="ghost" aria-label="Mark as recovered" title="Ordered (mark recovered)">
													<Check />
												</Button>
											</form>
											<form method="POST" action={formAction('dismiss')} use:enhance>
												<input type="hidden" name="ids" value={g.openIds.join(',')} />
												<Button type="submit" size="icon" variant="ghost" aria-label="Dismiss" title="Dismiss">
													<X />
												</Button>
											</form>
										{:else if g.status === 'dismissed' || g.status === 'expired'}
											<form method="POST" action={formAction('reopen')} use:enhance>
												<input type="hidden" name="ids" value={g.ids.join(',')} />
												<Button type="submit" size="sm" variant="ghost" title="Back to To follow up">
													<RotateCcw /> Reopen
												</Button>
											</form>
										{/if}
									</div>
								</Table.Cell>
							</Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			{/if}
		</Card.Content>

		{#if data.pageCount > 1}
			<Card.Footer class="flex items-center justify-between text-sm text-muted-foreground">
				<span>{data.total} shoppers · page {data.page} of {data.pageCount}</span>
				<div class="flex gap-1">
					<Button href={href({ page: data.page - 1 })} size="sm" variant="outline" disabled={data.page <= 1}>Previous</Button>
					<Button href={href({ page: data.page + 1 })} size="sm" variant="outline" disabled={data.page >= data.pageCount}>Next</Button>
				</div>
			</Card.Footer>
		{/if}
	</Card.Root>
</div>

<!-- ── Detail ─────────────────────────────────────────────────────────── -->
<Sheet.Root
	bind:open={
		() => !!detail,
		(o) => {
			if (!o) openKey = null;
		}
	}
>
	<Sheet.Content side="right" class="w-full overflow-y-auto sm:max-w-lg">
		{#if detail}
			{@const r = detail.attempts[0]}
			<Sheet.Header>
				<Sheet.Title class="flex items-center gap-2">
					{name(r)}
					<StatusBadge tone={TONE[detail.status]} label={LABEL[detail.status] ?? detail.status} />
				</Sheet.Title>
				<Sheet.Description>
					Last active {ago(r.updatedAt)}{detail.attempts.length > 1 ? ` · ${detail.attempts.length} checkout attempts` : ''}
				</Sheet.Description>
			</Sheet.Header>

			<div class="grid gap-6 px-4 pb-6 text-sm">
				<!-- contact -->
				<section class="grid gap-1.5">
					{#if r.phone}
						<div class="flex items-center justify-between gap-2">
							<span class="num">{r.phone}</span>
							<Button size="xs" variant="ghost" onclick={() => copy(r.phone!, 'Phone')}><Copy /> Copy</Button>
						</div>
					{/if}
					{#if r.email}
						<div class="flex items-center justify-between gap-2">
							<span class="truncate">{r.email}</span>
							<Button size="xs" variant="ghost" onclick={() => copy(r.email!, 'Email')}><Copy /> Copy</Button>
						</div>
					{/if}
					{#if r.address || r.city}
						<div class="text-muted-foreground">
							{[r.address, r.city, r.zip].filter(Boolean).join(', ')}
						</div>
					{/if}
					<div class="text-muted-foreground">Payment: {r.payment === 'advance' ? 'advance transfer' : 'cash on delivery'}</div>
				</section>

				<!-- items -->
				<section class="grid gap-3">
					<div class="font-medium">Cart</div>
					{#each r.items as i (i.variantId)}
						<div class="flex items-center gap-3">
							<Thumb src={i.imageUrl} alt={i.productTitle} size={48} />
							<div class="min-w-0 flex-1">
								<div class="font-medium">{i.productTitle}</div>
								{#if i.variantTitle}<div class="text-xs text-muted-foreground">{i.variantTitle}</div>{/if}
								<div class="text-xs text-muted-foreground">{i.quantity} × {rs(i.pricePaisa)}</div>
							</div>
							<div class="num">{rs(i.pricePaisa * i.quantity)}</div>
						</div>
					{/each}
					<div class="flex justify-between border-t pt-2 font-semibold">
						<span>Total</span><span class="num">{rs(r.totalPaisa)}</span>
					</div>
					<div class="flex flex-wrap gap-2">
						<Button size="sm" variant="outline" onclick={() => copy(r.recoverUrl, 'Cart link')}>
							<Copy /> Copy cart link
						</Button>
						<Button size="sm" variant="ghost" href={r.recoverUrl} target="_blank" rel="noopener">
							<ExternalLink /> Open cart
						</Button>
					</div>
				</section>

				<!-- note -->
				<section class="grid gap-2">
					<div class="font-medium">Note</div>
					{#key detail.key + (detail.note ?? '')}
						<form method="POST" action={formAction('note')} use:enhance={running('note')} class="grid gap-2">
							<input type="hidden" name="ids" value={detail.ids.join(',')} />
							<Textarea
								name="note"
								value={detail.note ?? ''}
								rows={3}
								placeholder="What the customer said, e.g. “will order on Friday”"
							/>
							<Button type="submit" size="sm" variant="outline" class="justify-self-start" disabled={busy === 'note'}>
								{#if busy === 'note'}<LoaderCircle class="animate-spin" />{/if} Save note
							</Button>
						</form>
					{/key}
				</section>

				<!-- timeline -->
				<section class="grid gap-3">
					<div class="font-medium">Timeline</div>
					<ol class="grid gap-3 border-l pl-4">
						{#each detail.attempts as a, n (a.id)}
							{#if n > 0}<li class="text-xs text-muted-foreground">Earlier attempt · {rs(a.totalPaisa)}</li>{/if}
							{#if a.recoveredAt}
								<li><span class="font-medium text-success">Ordered{a.orderName ? ` ${a.orderName}` : ''}</span> · {fmtDate(a.recoveredAt)}</li>
							{/if}
							{#if a.error && a.status === 'failed'}
								<li class="text-danger">Email failed · {a.error}</li>
							{/if}
							{#if a.remindedAt}<li>Reminder emailed · {fmtDate(a.remindedAt)}</li>{/if}
							{#if a.status === 'expired'}<li class="text-muted-foreground">Expired after a week idle</li>{/if}
							{#if a.status === 'dismissed'}<li class="text-muted-foreground">Dismissed</li>{/if}
							<li>Last active · {fmtDate(a.updatedAt)}</li>
							<li>Started checkout · {fmtDate(a.createdAt)}</li>
						{/each}
					</ol>
				</section>

				<!-- actions -->
				<section class="flex flex-wrap gap-2 border-t pt-4">
					<form method="POST" action={formAction('check')} use:enhance={running('check')}>
						<input type="hidden" name="ids" value={detail.ids.join(',')} />
						<Button type="submit" size="sm" variant="outline" disabled={busy === 'check'}>
							{#if busy === 'check'}<LoaderCircle class="animate-spin" />{:else}<Search />{/if}
							Check Shopify now
						</Button>
					</form>
					{#if r.email && (r.status === 'open' || r.status === 'failed')}
						<form method="POST" action={formAction('remind')} use:enhance={running('remind1')}>
							<input type="hidden" name="id" value={r.id} />
							<Button type="submit" size="sm" variant="outline" disabled={busy === 'remind1'}>
								{#if busy === 'remind1'}<LoaderCircle class="animate-spin" />{:else}<Send />{/if}
								Email reminder
							</Button>
						</form>
					{/if}
					{#if canClose(detail.status)}
						<form method="POST" action={formAction('recovered')} use:enhance>
							<input type="hidden" name="ids" value={detail.openIds.join(',')} />
							<Button type="submit" size="sm" variant="outline"><Check /> Mark recovered</Button>
						</form>
						<form method="POST" action={formAction('dismiss')} use:enhance>
							<input type="hidden" name="ids" value={detail.openIds.join(',')} />
							<Button type="submit" size="sm" variant="ghost"><X /> Dismiss</Button>
						</form>
					{:else if detail.status === 'dismissed' || detail.status === 'expired'}
						<form method="POST" action={formAction('reopen')} use:enhance>
							<input type="hidden" name="ids" value={detail.ids.join(',')} />
							<Button type="submit" size="sm" variant="outline"><RotateCcw /> Reopen</Button>
						</form>
					{/if}
				</section>
			</div>
		{/if}
	</Sheet.Content>
</Sheet.Root>
