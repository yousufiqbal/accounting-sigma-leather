<script lang="ts">
	import { enhance } from '$app/forms';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import Send from '@lucide/svelte/icons/send';
	import Trash from '@lucide/svelte/icons/trash-2';
	import Webhook from '@lucide/svelte/icons/webhook';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import Stat from '#lib/components/app/stat.svelte';
	import StatusBadge from '#lib/components/app/status-badge.svelte';
	import Thumb from '#lib/components/app/thumb.svelte';
	import { ask } from '#lib/confirm.svelte.js';
	import { formAction } from '#lib/form-action.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	let busy = $state<string | null>(null);

	/** enhance() that shows a spinner on the button named `key` while running. */
	const running = (key: string) => () => {
		busy = key;
		return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
			await update({ reset: false });
			busy = null;
		};
	};

	const TONE = {
		waiting: 'info',
		sending: 'warning',
		notified: 'success',
		failed: 'danger',
		unsubscribed: 'muted'
	} as const;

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

	const needsSetup = $derived(
		!data.setup.resend ||
			!data.setup.secret ||
			(data.setup.https && !!data.setup.webhooks?.some((w) => !w.ok))
	);
</script>

<div class="grid gap-6">
	<div class="flex flex-wrap items-end justify-between gap-3">
		<div>
			<h1 class="text-2xl font-semibold tracking-tight">Back in stock</h1>
			<p class="text-sm text-muted-foreground">
				"Email me when available" sign-ups from the store. Emails go out as soon as Shopify has
				stock.
			</p>
		</div>
		<form method="POST" action={formAction('check')} use:enhance={running('check')}>
			<Button type="submit" variant="outline" disabled={busy === 'check'}>
				{#if busy === 'check'}<LoaderCircle class="animate-spin" />{:else}<RefreshCw />{/if}
				Check stock now
			</Button>
		</form>
	</div>

	{#if needsSetup}
		<Card.Root class="border-warning/40">
			<Card.Content class="grid gap-3 text-sm">
				<div class="font-medium">Setup</div>
				<ul class="grid gap-1 text-muted-foreground">
					<li>{data.setup.resend ? '✓' : '✗'} RESEND_API_KEY</li>
					<li>
						{data.setup.secret ? '✓' : '✗'} BACK_IN_STOCK_SECRET (same value in the storefront)
					</li>
					{#if data.setup.webhooks}
						{#each data.setup.webhooks as w (w.topic)}
							<li>{w.ok ? '✓' : '✗'} Shopify webhook {w.topic.toLowerCase()}</li>
						{/each}
					{/if}
				</ul>
				{#if data.setup.https && data.setup.secret && data.setup.webhooks?.some((w) => !w.ok)}
					<form method="POST" action={formAction('webhooks')} use:enhance={running('webhooks')}>
						<Button type="submit" size="sm" disabled={busy === 'webhooks'}>
							{#if busy === 'webhooks'}<LoaderCircle class="animate-spin" />{:else}<Webhook />{/if}
							Connect Shopify webhooks
						</Button>
					</form>
				{:else if !data.setup.https}
					<p class="text-xs text-muted-foreground">
						Connect webhooks from the deployed (https) app, not localhost.
					</p>
				{/if}
			</Card.Content>
		</Card.Root>
	{/if}

	<div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
		<Stat label="Waiting">{data.totals.waiting}</Stat>
		<Stat label="Emails sent">{data.totals.notified}</Stat>
		<Stat label="Marketing consent" hint="Added to Shopify email marketing">
			{data.totals.consented}
		</Stat>
		<Stat label="Unsubscribed">{data.totals.unsubscribed}</Stat>
	</div>

	<Card.Root>
		<Card.Header>
			<Card.Title>Waiting by variant</Card.Title>
			{#if data.stockError}
				<Card.Description class="text-danger"
					>Shopify stock unavailable: {data.stockError}</Card.Description
				>
			{/if}
		</Card.Header>
		<Card.Content>
			{#if data.variants.length === 0}
				<p class="text-sm text-muted-foreground">Nobody is waiting right now.</p>
			{:else}
				<Table.Root>
					<Table.Header>
						<Table.Row>
							<Table.Head>Product</Table.Head>
							<Table.Head class="text-right">Waiting</Table.Head>
							<Table.Head class="text-right">Stock</Table.Head>
							<Table.Head>Since</Table.Head>
							<Table.Head></Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each data.variants as v (v.variantId)}
							<Table.Row>
								<Table.Cell>
									<div class="flex items-center gap-3">
										<Thumb src={v.imageUrl} alt={v.productTitle} />
										<div class="min-w-0">
											<div class="truncate font-medium">{v.productTitle}</div>
											{#if v.variantTitle}
												<div class="truncate text-xs text-muted-foreground">{v.variantTitle}</div>
											{/if}
										</div>
									</div>
								</Table.Cell>
								<Table.Cell class="num text-right">
									{v.waiting}
									{#if v.failed}<span class="text-danger"> +{v.failed} failed</span>{/if}
								</Table.Cell>
								<Table.Cell class="num text-right">
									{#if v.stock === null}—{:else if v.stock > 0}
										<span class="text-success">{v.stock}</span>
									{:else}{v.stock}{/if}
								</Table.Cell>
								<Table.Cell class="text-xs text-muted-foreground">{fmtDate(v.first)}</Table.Cell>
								<Table.Cell class="text-right">
									<form
										method="POST"
										action={formAction('send')}
										use:enhance={running(v.variantId)}
									>
										<input type="hidden" name="variantId" value={v.variantId} />
										<Button
											type="submit"
											size="sm"
											variant={v.stock && v.stock > 0 ? 'default' : 'ghost'}
											disabled={busy === v.variantId || !v.stock || v.stock <= 0}
											title={v.stock && v.stock > 0
												? 'Email everyone waiting now'
												: 'Out of stock in Shopify'}
										>
											{#if busy === v.variantId}<LoaderCircle class="animate-spin" />{:else}<Send
												/>{/if}
											Send
										</Button>
									</form>
								</Table.Cell>
							</Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			{/if}
		</Card.Content>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<Card.Title>Latest sign-ups</Card.Title>
			<Card.Description>Last 100, newest first.</Card.Description>
		</Card.Header>
		<Card.Content>
			{#if data.history.length === 0}
				<p class="text-sm text-muted-foreground">No sign-ups yet.</p>
			{:else}
				<Table.Root>
					<Table.Header>
						<Table.Row>
							<Table.Head>Email</Table.Head>
							<Table.Head>Product</Table.Head>
							<Table.Head>Status</Table.Head>
							<Table.Head>Marketing</Table.Head>
							<Table.Head>Signed up</Table.Head>
							<Table.Head>Emailed</Table.Head>
							<Table.Head></Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each data.history as r (r.id)}
							<Table.Row>
								<Table.Cell class="font-medium">{r.email}</Table.Cell>
								<Table.Cell>
									<div class="max-w-64 truncate">{r.productTitle}</div>
									{#if r.variantTitle}
										<div class="truncate text-xs text-muted-foreground">{r.variantTitle}</div>
									{/if}
								</Table.Cell>
								<Table.Cell>
									<span title={r.error ?? undefined}>
										<StatusBadge tone={TONE[r.status]} label={r.status} />
									</span>
								</Table.Cell>
								<Table.Cell class="text-xs text-muted-foreground">
									{#if !r.marketingConsent}No{:else if r.shopifyConsent === 'failed'}
										<span class="text-danger">Yes, Shopify failed</span>
									{:else}Yes{/if}
								</Table.Cell>
								<Table.Cell class="text-xs text-muted-foreground">{fmtDate(r.createdAt)}</Table.Cell
								>
								<Table.Cell class="text-xs text-muted-foreground"
									>{fmtDate(r.notifiedAt)}</Table.Cell
								>
								<Table.Cell class="text-right">
									<form
										method="POST"
										action={formAction('remove')}
										use:enhance={async ({ cancel }) => {
											if (
												!(await ask({
													title: 'Remove this sign-up?',
													description: `${r.email} will not be emailed about this product.`,
													confirmLabel: 'Remove',
													destructive: true
												}))
											)
												cancel();
										}}
									>
										<input type="hidden" name="id" value={r.id} />
										<Button type="submit" size="icon" variant="ghost" aria-label="Remove">
											<Trash />
										</Button>
									</form>
								</Table.Cell>
							</Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			{/if}
		</Card.Content>
	</Card.Root>
</div>
