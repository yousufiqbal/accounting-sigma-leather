<script lang="ts">
	import { enhance } from '$app/forms';
	import Check from '@lucide/svelte/icons/check';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import MessageCircle from '@lucide/svelte/icons/message-circle';
	import Send from '@lucide/svelte/icons/send';
	import X from '@lucide/svelte/icons/x';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import Stat from '#lib/components/app/stat.svelte';
	import StatusBadge from '#lib/components/app/status-badge.svelte';
	import Thumb from '#lib/components/app/thumb.svelte';
	import { formAction } from '#lib/form-action.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	let busy = $state<string | null>(null);
	const running = (key: string) => () => {
		busy = key;
		return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
			await update({ reset: false });
			busy = null;
		};
	};

	const TONE = {
		open: 'info',
		sending: 'warning',
		reminded: 'warning',
		recovered: 'success',
		dismissed: 'muted',
		failed: 'danger'
	} as const;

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

	const needsSetup = $derived(!data.setup.resend || !data.setup.secret || !data.setup.cron);
</script>

<div class="grid gap-6">
	<div class="flex flex-wrap items-end justify-between gap-3">
		<div>
			<h1 class="text-2xl font-semibold tracking-tight">Abandoned checkouts</h1>
			<p class="text-sm text-muted-foreground">
				Shoppers who typed their phone or email on the store's checkout but didn't order. Every 2 hours,
				those idle for an hour get one reminder email with a link back to their cart. Orders placed any
				other way (WhatsApp, Shopify checkout) are found in Shopify and marked recovered.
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

	<div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
		<Stat label="Open">{data.totals.open}</Stat>
		<Stat label="Reminded">{data.totals.reminded}</Stat>
		<Stat label="Recovered">{data.totals.recovered}</Stat>
		<Stat label="Recovered value">{rs(data.totals.recoveredPaisa)}</Stat>
	</div>

	<Card.Root>
		<Card.Header>
			<Card.Title>Checkouts</Card.Title>
			<Card.Description>Last 200, most recent activity first.</Card.Description>
		</Card.Header>
		<Card.Content>
			{#if data.rows.length === 0}
				<p class="text-sm text-muted-foreground">No abandoned checkouts yet.</p>
			{:else}
				<Table.Root>
					<Table.Header>
						<Table.Row>
							<Table.Head>Customer</Table.Head>
							<Table.Head>Items</Table.Head>
							<Table.Head class="text-right">Total</Table.Head>
							<Table.Head>Status</Table.Head>
							<Table.Head>Last active</Table.Head>
							<Table.Head></Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each data.rows as r (r.id)}
							{@const open = r.status === 'open' || r.status === 'failed' || r.status === 'reminded'}
							<Table.Row>
								<Table.Cell>
									<div class="font-medium">{[r.firstName, r.lastName].filter(Boolean).join(' ') || '—'}</div>
									<div class="text-xs text-muted-foreground">
										{[r.phone, r.email].filter(Boolean).join(' · ')}
									</div>
									{#if r.city}<div class="text-xs text-muted-foreground">{r.city}</div>{/if}
								</Table.Cell>
								<Table.Cell>
									<div class="flex items-center gap-2">
										{#each r.items.slice(0, 3) as i (i.variantId)}
											<Thumb src={i.imageUrl} alt={i.productTitle} />
										{/each}
										<div class="min-w-0 text-xs text-muted-foreground">
											<div class="max-w-56 truncate">{r.items[0]?.productTitle}</div>
											{#if r.itemCount > 1}<div>{r.itemCount} items</div>{/if}
										</div>
									</div>
								</Table.Cell>
								<Table.Cell class="num text-right">
									{rs(r.totalPaisa)}
									{#if r.payment === 'advance'}<div class="text-xs text-muted-foreground">advance</div>{/if}
								</Table.Cell>
								<Table.Cell>
									<span title={r.error ?? undefined}>
										<StatusBadge tone={TONE[r.status]} label={r.status} />
									</span>
									{#if r.orderName}<div class="text-xs text-muted-foreground">{r.orderName}</div>{/if}
									{#if r.remindedAt}<div class="text-xs text-muted-foreground">emailed {fmtDate(r.remindedAt)}</div>{/if}
								</Table.Cell>
								<Table.Cell class="text-xs text-muted-foreground">{fmtDate(r.updatedAt)}</Table.Cell>
								<Table.Cell class="text-right">
									<div class="flex justify-end gap-1">
										{#if r.whatsapp && open}
											<Button href={r.whatsapp} target="_blank" rel="noopener" size="sm" variant="ghost" title="Message on WhatsApp">
												<MessageCircle /> WhatsApp
											</Button>
										{/if}
										{#if r.email && (r.status === 'open' || r.status === 'failed')}
											<form method="POST" action={formAction('remind')} use:enhance={running(r.id)}>
												<input type="hidden" name="id" value={r.id} />
												<Button type="submit" size="sm" variant="ghost" disabled={busy === r.id} title="Email the reminder now">
													{#if busy === r.id}<LoaderCircle class="animate-spin" />{:else}<Send />{/if}
													Email
												</Button>
											</form>
										{/if}
										{#if open}
											<form method="POST" action={formAction('recovered')} use:enhance>
												<input type="hidden" name="id" value={r.id} />
												<Button type="submit" size="icon" variant="ghost" aria-label="Mark as recovered" title="Ordered (mark recovered)">
													<Check />
												</Button>
											</form>
											<form method="POST" action={formAction('dismiss')} use:enhance>
												<input type="hidden" name="id" value={r.id} />
												<Button type="submit" size="icon" variant="ghost" aria-label="Dismiss" title="Dismiss">
													<X />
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
	</Card.Root>
</div>
