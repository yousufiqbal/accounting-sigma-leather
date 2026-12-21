/**
 * Packing list PDF for the supplier: what to pack, how many, and the weights.
 * It leaves the company, so it carries no prices, costs, notes or the purchase's name (names are
 * private nicknames).
 */
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage } from 'pdf-lib';
import { sizedImage } from '../lightbox.svelte.js';

export type PackingLine = {
	title: string;
	variant: string | null;
	imageUrl: string | null;
	qty: number;
	/** Grams per piece; 0 = unknown. */
	weightG: number;
};

// A4, points.
const W = 595.28;
const H = 841.89;
const M = 36;
const IMG = 48;
const PAD = 7;
const INK = rgb(0.1, 0.1, 0.12);
const MUTED = rgb(0.42, 0.42, 0.46);
const RULE = rgb(0.85, 0.85, 0.87);

/** Column edges: text columns start at x, number columns end at right. */
const COL = {
	serial: M + 6,
	image: M + 30,
	item: M + 30 + IMG + 10,
	itemEnd: 350,
	qty: 400,
	unit: 475,
	total: W - M - 6
};

const num = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

/** The built-in fonts only cover Western characters; anything else would throw. */
function safeText(font: PDFFont, s: string) {
	const known = new Set(font.getCharacterSet());
	return [...s.normalize('NFC').replace(/\s+/g, ' ').trim()]
		.map((ch) => (known.has(ch.codePointAt(0)!) ? ch : '?'))
		.join('');
}

function wrap(font: PDFFont, text: string, size: number, width: number) {
	const lines: string[] = [];
	let line = '';
	const fits = (s: string) => font.widthOfTextAtSize(s, size) <= width;
	for (let word of text.split(' ')) {
		if (line && fits(`${line} ${word}`)) {
			line += ` ${word}`;
			continue;
		}
		if (line) lines.push(line);
		// A single word wider than the column is broken up.
		while (word.length > 1 && !fits(word)) {
			let n = word.length - 1;
			while (n > 1 && !fits(word.slice(0, n))) n--;
			lines.push(word.slice(0, n));
			word = word.slice(n);
		}
		line = word;
	}
	if (line) lines.push(line);
	return lines;
}

/** Product photos as JPEG (the CDN converts); a photo that fails is left out, not fatal. */
async function loadImages(pdf: PDFDocument, urls: string[]) {
	const out = new Map<string, PDFImage>();
	const queue = [...new Set(urls)];
	await Promise.all(
		Array.from({ length: 10 }, async () => {
			for (let url = queue.shift(); url; url = queue.shift()) {
				try {
					const u = new URL(sizedImage(url, 240));
					if (u.hostname === 'cdn.shopify.com') u.searchParams.set('format', 'jpg');
					const res = await fetch(u, {
						headers: { accept: 'image/jpeg' },
						signal: AbortSignal.timeout(10_000)
					});
					if (!res.ok) continue;
					const bytes = new Uint8Array(await res.arrayBuffer());
					const png = bytes[0] === 0x89 && bytes[1] === 0x50;
					out.set(url, png ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes));
				} catch {
					/* no photo in this row */
				}
			}
		})
	);
	return out;
}

/** Characters the PDF font can't print (e.g. Chinese), or '' when all is fine. */
export async function unprintable(s: string) {
	const pdf = await PDFDocument.create();
	const known = new Set((await pdf.embedFont(StandardFonts.Helvetica)).getCharacterSet());
	return [...new Set(s.normalize('NFC'))].filter((ch) => !known.has(ch.codePointAt(0)!)).join('');
}

export type PackingInfo = {
	date: string;
	trackingId: string | null;
	shippingMark: string | null;
};

export async function packingListPdf(lines: PackingLine[], info: PackingInfo) {
	const pdf = await PDFDocument.create();
	pdf.setTitle('Packing List');
	pdf.setAuthor('Sigma Leather');
	const font = await pdf.embedFont(StandardFonts.Helvetica);
	const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
	const images = await loadImages(
		pdf,
		lines.flatMap((l) => (l.imageUrl ? [l.imageUrl] : []))
	);

	let page = pdf.addPage([W, H]);
	let y = H - M;
	const text = (s: string, x: number, at: number, size: number, f = font, color = INK) =>
		page.drawText(s, { x, y: at, size, font: f, color });
	const right = (s: string, x: number, at: number, size: number, f = font, color = INK) =>
		text(s, x - f.widthOfTextAtSize(s, size), at, size, f, color);
	const rule = (at: number, thickness = 0.5, color = RULE) =>
		page.drawLine({ start: { x: M, y: at }, end: { x: W - M, y: at }, thickness, color });
	const tableHead = () => {
		page.drawRectangle({
			x: M,
			y: y - 22,
			width: W - 2 * M,
			height: 22,
			color: rgb(0.95, 0.95, 0.96)
		});
		const at = y - 14.5;
		text('#', COL.serial, at, 8.5, bold);
		text('Image', COL.image, at, 8.5, bold);
		text('Item', COL.item, at, 8.5, bold);
		right('Quantity', COL.qty, at, 8.5, bold);
		right('Unit weight', COL.unit, at, 8.5, bold);
		right('Total weight', COL.total, at, 8.5, bold);
		y -= 22;
	};

	text('Packing List', M, y - 18, 20, bold);
	right('Sigma Leather', W - M, y - 11, 11, bold);
	right(info.date, W - M, y - 25, 9.5, font, MUTED);
	y -= 44;

	const facts = (
		[
			['Tracking ID', info.trackingId],
			['Shipping mark', info.shippingMark]
		] as const
	).flatMap(([label, value]) => (value ? [{ label, value }] : []));
	if (facts.length) {
		const gap = 16;
		const w = (W - 2 * M - gap * (facts.length - 1)) / facts.length;
		const cells = facts.map((f) => ({
			label: f.label,
			lines: wrap(bold, safeText(bold, f.value), 12, w)
		}));
		cells.forEach((c, i) => {
			const x = M + i * (w + gap);
			text(c.label, x, y - 8, 8.5, font, MUTED);
			c.lines.forEach((t, n) => text(t, x, y - 23 - n * 14, 12, bold));
		});
		y -= 23 + Math.max(...cells.map((c) => c.lines.length)) * 14;
	}
	tableHead();

	const width = COL.itemEnd - COL.item;
	lines.forEach((l, i) => {
		const title = wrap(bold, safeText(bold, l.title), 9.5, width);
		const variant = l.variant ? wrap(font, safeText(font, l.variant), 9, width) : [];
		const textH = title.length * 12 + variant.length * 11.5;
		const rowH = Math.max(IMG, textH) + PAD * 2;
		if (y - rowH < M + 24) {
			page = pdf.addPage([W, H]);
			y = H - M;
			tableHead();
		}
		const mid = y - rowH / 2;
		text(String(i + 1), COL.serial, mid - 3, 9, font, MUTED);
		const img = l.imageUrl ? images.get(l.imageUrl) : undefined;
		if (img) {
			const s = img.scaleToFit(IMG, IMG);
			page.drawImage(img, {
				x: COL.image + (IMG - s.width) / 2,
				y: mid - s.height / 2,
				width: s.width,
				height: s.height
			});
		}
		let ty = mid + textH / 2 - 9;
		for (const t of title) {
			text(t, COL.item, ty, 9.5, bold);
			ty -= 12;
		}
		for (const t of variant) {
			text(t, COL.item, ty, 9, font, MUTED);
			ty -= 11.5;
		}
		right(num(l.qty), COL.qty, mid - 3, 10, bold);
		right(l.weightG > 0 ? `${num(l.weightG)} g` : '-', COL.unit, mid - 3, 9.5);
		right(l.weightG > 0 ? `${num(l.weightG * l.qty)} g` : '-', COL.total, mid - 3, 9.5);
		y -= rowH;
		rule(y);
	});

	const units = lines.reduce((t, l) => t + l.qty, 0);
	const grams = lines.reduce((t, l) => t + l.weightG * l.qty, 0);
	const unweighed = lines.filter((l) => !(l.weightG > 0)).length;
	if (y - 40 < M + 24) {
		page = pdf.addPage([W, H]);
		y = H - M;
	}
	rule(y, 1, INK);
	text('Total', COL.item, y - 17, 10, bold);
	right(num(units), COL.qty, y - 17, 10, bold);
	right(`${num(grams / 1000)} kg`, COL.total, y - 17, 10, bold);
	if (unweighed)
		right(
			`excludes ${unweighed} ${unweighed === 1 ? 'item' : 'items'} without a weight`,
			COL.total,
			y - 30,
			8,
			font,
			MUTED
		);

	const pages = pdf.getPages();
	pages.forEach((p, i) => {
		const s = `Page ${i + 1} of ${pages.length}`;
		p.drawText(s, {
			x: W - M - font.widthOfTextAtSize(s, 8),
			y: M - 12,
			size: 8,
			font,
			color: MUTED
		});
	});
	return pdf.save();
}
