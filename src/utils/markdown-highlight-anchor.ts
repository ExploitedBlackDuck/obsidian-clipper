import type { MarkdownHighlightAnchor } from './highlighter';

function normalizeContext(text: string): string {
	return text.replace(/\s+/g, ' ');
}

// Only match verbatim Markdown excerpts. DOM context is evidence for choosing
// the source occurrence, and the exported context is sliced from the Markdown.
export function findMarkdownHighlightAnchor(
	markdown: string,
	exact: string,
	domPrefix: string,
	domSuffix: string,
	list = false,
): MarkdownHighlightAnchor | undefined {
	if (!exact.trim()) return undefined;

	const expectedPrefix = normalizeContext(domPrefix);
	const expectedSuffix = normalizeContext(domSuffix);
	let match = -1;
	for (let index = markdown.indexOf(exact); index !== -1; index = markdown.indexOf(exact, index + 1)) {
		const end = index + exact.length;
		let before = markdown.slice(Math.max(0, index - 256), index);
		let after = markdown.slice(end, end + 256);
		if (before.endsWith('==') && after.startsWith('==')) {
			before = before.slice(0, -2);
			after = after.slice(2);
		}

		const blockBreak = list ? /\n/ : /\n[\t ]*\n/;
		const blockPrefix = before.split(blockBreak).pop() ?? '';
		const blockSuffix = after.split(blockBreak)[0];
		const prefixMatches = expectedPrefix ? normalizeContext(blockPrefix).endsWith(expectedPrefix) : !blockPrefix.trim();
		const suffixMatches = expectedSuffix ? normalizeContext(blockSuffix).startsWith(expectedSuffix) : !blockSuffix.trim();
		if (!prefixMatches || !suffixMatches) continue;
		if (match !== -1) return undefined;
		match = index;
	}
	if (match === -1) return undefined;

	const end = match + exact.length;
	for (const size of [64, 128, 256]) {
		const prefix = markdown.slice(Math.max(0, match - size), match);
		const suffix = markdown.slice(end, end + size);
		const quote = prefix + exact + suffix;
		if (markdown.indexOf(quote) === markdown.lastIndexOf(quote)) {
			return { exact, prefix, suffix };
		}
	}
	return undefined;
}
