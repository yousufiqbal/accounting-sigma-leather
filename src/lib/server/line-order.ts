/**
 * Items as listed on the purchase: the product added most recently first; a product's variants
 * stay together in Shopify order. `lines` arrive in the order they were added.
 */
export function newestFirst<
	L extends {
		variantId: string;
		variant: { productId: string; position: number | null; variantTitle: string | null } | null;
	}
>(lines: L[]): L[] {
	const pid = (l: L) => l.variant?.productId ?? l.variantId;
	const lastAdded = new Map<string, number>();
	lines.forEach((l, i) => lastAdded.set(pid(l), i));
	return [...lines].sort(
		(a, c) =>
			lastAdded.get(pid(c))! - lastAdded.get(pid(a))! ||
			(a.variant?.position ?? 999999) - (c.variant?.position ?? 999999) ||
			(a.variant?.variantTitle ?? '').localeCompare(c.variant?.variantTitle ?? '')
	);
}
