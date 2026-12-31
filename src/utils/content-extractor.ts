import { ExtractedContent } from '../types/types';
import { createMarkdownContent } from 'defuddle/full';
import { sanitizeFileName } from './string-utils';
import { buildVariables, addSchemaOrgDataToVariables } from './shared';
import browser from './browser-polyfill';
import { debugLog } from './debug';
import dayjs from 'dayjs';
import { AnyHighlightData, TextHighlightData, HighlightData, collapseGroupsForExport, groupHighlights } from './highlighter';
import { findMarkdownHighlightAnchor } from './markdown-highlight-anchor';
import { generalSettings } from './storage-utils';
import {
	getElementByXPath,
	wrapElementWithMark,
	wrapTextWithMark
} from './dom-utils';

// Define ElementHighlightData type inline since it's not exported from highlighter.ts
interface ElementHighlightData extends HighlightData {
	type: 'element';
}

function canHighlightElement(element: Element): boolean {
	// List of elements that can't be nested inside mark
	const unsupportedElements = ['img', 'video', 'audio', 'iframe', 'canvas', 'svg', 'math', 'table'];
	
	// Check if the element contains any unsupported elements
	const hasUnsupportedElements = unsupportedElements.some(tag => 
		element.getElementsByTagName(tag).length > 0
	);
	
	// Check if the element itself is an unsupported type
	const isUnsupportedType = unsupportedElements.includes(element.tagName.toLowerCase());
	
	return !hasUnsupportedElements && !isUnsupportedType;
}

function stripHtml(html: string): string {
	const parser = new DOMParser();
	const doc = parser.parseFromString(html, 'text/html');
	return doc.body.textContent || '';
}

function normalizeText(html: string): string {
	return stripHtml(html).replace(/\s+/g, ' ').trim();
}

function legacyTextHighlight(content: string): TextHighlightData {
	return {
		type: 'text',
		id: Date.now().toString(),
		xpath: '',
		content: `<div>${content}</div>`,
		startOffset: 0,
		endOffset: content.length,
	};
}

function isHighlightRecord(value: unknown): value is AnyHighlightData {
	if (!value || typeof value !== 'object') return false;
	const record = value as Partial<TextHighlightData | ElementHighlightData>;
	if (typeof record.id !== 'string' || !/^\d+$/.test(record.id) ||
		!dayjs(Number(record.id)).isValid() ||
		typeof record.xpath !== 'string' || typeof record.content !== 'string') return false;
	if (record.groupId !== undefined && typeof record.groupId !== 'string') return false;
	if (record.notes !== undefined && (!Array.isArray(record.notes) || !record.notes.every(note => typeof note === 'string'))) return false;
	if (record.type === 'element') return true;
	return record.type === 'text' && Number.isFinite(record.startOffset) && Number.isFinite(record.endOffset) &&
		(record.textQuote === undefined || (typeof record.textQuote?.prefix === 'string' && typeof record.textQuote?.suffix === 'string'));
}

interface ContentResponse {
	content: string;
	selectedHtml: string;
	extractedContent: ExtractedContent;
	schemaOrgData: any;
	fullHtml: string;
	highlights: AnyHighlightData[];
	title: string;
	author: string;
	description: string;
	domain: string;
	favicon: string;
	image: string;
	parseTime: number;
	published: string;
	site: string;
	wordCount: number;
	language: string;
	metaTags: { name?: string | null; property?: string | null; content: string | null }[];
}

async function sendExtractRequest(tabId: number): Promise<ContentResponse> {
	const response = await browser.runtime.sendMessage({
		action: "sendMessageToTab",
		tabId: tabId,
		message: { action: "getPageContent" }
	}) as ContentResponse & { success?: boolean; error?: string };

	// Check for explicit error from background script
	if (response && 'success' in response && !response.success && response.error) {
		throw new Error(response.error);
	}

	if (response && response.content) {
		// Ensure highlights are of the correct type
		if (response.highlights && Array.isArray(response.highlights)) {
			response.highlights = response.highlights.flatMap((highlight: unknown) => {
				if (typeof highlight === 'string') return [legacyTextHighlight(highlight)];
				return isHighlightRecord(highlight) ? [highlight] : [];
			});
		} else {
			response.highlights = [];
		}
		return response;
	}

	throw new Error('No content received from page');
}

export async function extractPageContent(tabId: number): Promise<ContentResponse | null> {
	try {
		return await sendExtractRequest(tabId);
	} catch (firstError) {
		// First attempt failed — this commonly happens on Safari after an
		// extension update when a zombie content script (runtime invalidated)
		// responded to ping, preventing re-injection. Force a fresh injection
		// so the new generation's listener takes over, then retry.
		debugLog('Clipper', 'First extraction attempt failed, retrying...', firstError);
		try {
			await browser.runtime.sendMessage({ action: "forceInjectContentScript", tabId });
		} catch {
			// If force-inject fails, proceed anyway — the retry may still work.
		}
		try {
			return await sendExtractRequest(tabId);
		} catch (retryError) {
			console.error('[Obsidian Clipper] Extraction failed after retry:', retryError);
			throw new Error('Web Clipper was not able to start. Please try reloading the page.');
		}
	}
}

export async function initializePageContent(
	content: string,
	selectedHtml: string,
	extractedContent: ExtractedContent,
	currentUrl: string,
	schemaOrgData: any,
	fullHtml: string,
	highlights: AnyHighlightData[],
	title: string,
	author: string,
	description: string,
	favicon: string,
	image: string,
	published: string,
	site: string,
	wordCount: number,
	language: string,
	metaTags: { name?: string | null; property?: string | null; content: string | null }[]
) {
	try {
		currentUrl = currentUrl.replace(/#:~:text=[^&]+(&|$)/, '');

		let selectedMarkdown = '';
		if (selectedHtml) {
			content = selectedHtml;
			selectedMarkdown = createMarkdownContent(selectedHtml, currentUrl);
		}

		const replacedContent = generalSettings.highlighterEnabled && generalSettings.highlightBehavior === 'replace-content';
		const hasQuotes = highlights.some(h => h.type === 'text' && h.textQuote);
		const anchorSource = !selectedHtml && !replacedContent && hasQuotes
			? new DOMParser().parseFromString(content, 'text/html').body
			: undefined;
		const originalSource = anchorSource && fullHtml && fullHtml !== content
			? new DOMParser().parseFromString(fullHtml, 'text/html').body
			: undefined;

		// Process highlights after getting the base content
		if (generalSettings.highlighterEnabled && generalSettings.highlightBehavior !== 'no-highlights' && highlights && highlights.length > 0) {
			// Keep the existing excerpt-based rendering on extracted HTML, where
			// the original page XPath may point at a different element.
			const excerpts = highlights.map(highlight =>
				highlight.xpath && !(highlight.type === 'text' && highlight.textQuote)
					? legacyTextHighlight(highlight.content)
					: highlight
			);
			content = processHighlights(content, excerpts);
		}

		const markdownBody = createMarkdownContent(content, currentUrl);

		const highlightsData = collapseGroupsForExport(highlights, c => createMarkdownContent(c, currentUrl));
		if (anchorSource) {
			const inline = generalSettings.highlighterEnabled && generalSettings.highlightBehavior === 'highlight-inline';
			groupHighlights(highlights).forEach((group, index) => {
				const quotes = group.map(highlight => {
					if (highlight.type !== 'text' || !highlight.textQuote ||
						!findQuoteHighlight(highlight, anchorSource) ||
						(originalSource && !findQuoteHighlight(highlight, originalSource))) return undefined;
					return highlight.textQuote;
				});
				if (quotes.some(quote => !quote)) return;

				const entry = highlightsData[index];
				const parts = group.map(h => {
					const fragment = new DOMParser().parseFromString(h.content, 'text/html').body;
					for (const link of Array.from(fragment.querySelectorAll('a[href]'))) {
						try {
							link.setAttribute('href', new URL(link.getAttribute('href')!, currentUrl).href);
						} catch {
							// Keep the original target when it cannot be resolved.
						}
					}
					return {
						markdown: createMarkdownContent(fragment.innerHTML, currentUrl),
						listItem: fragment.firstElementChild?.localName === 'li',
					};
				});
				const list = parts.every(part => part.listItem);
				const separator = inline ? (list ? '==\n==' : '==\n\n==') : (list ? '\n' : '\n\n');
				const exact = parts.map(part => part.markdown).join(separator);
				const prefix = quotes[0]!.prefix;
				const suffix = quotes[quotes.length - 1]!.suffix;
				const anchor = findMarkdownHighlightAnchor(markdownBody, exact, prefix, suffix, list)
					?? (exact !== entry.text ? findMarkdownHighlightAnchor(markdownBody, entry.text, prefix, suffix, list) : undefined);
				if (anchor) entry.anchor = anchor;
			});
		}

		const noteName = sanitizeFileName(title);

		const currentVariables = buildVariables({
			title,
			author,
			content: markdownBody,
			contentHtml: content,
			url: currentUrl,
			fullHtml,
			description,
			favicon,
			image,
			published,
			site,
			language,
			wordCount,
			selection: selectedMarkdown,
			selectionHtml: selectedHtml,
			highlights: highlights.length > 0 ? JSON.stringify(highlightsData) : '',
			schemaOrgData,
			metaTags,
			extractedContent,
		});

		debugLog('Variables', 'Available variables:', currentVariables);

		return {
			noteName,
			currentVariables
		};
	} catch (error: unknown) {
		console.error('Error in initializePageContent:', error);
		if (error instanceof Error) {
			throw new Error(`Unable to initialize page content: ${error.message}`);
		} else {
			throw new Error('Unable to initialize page content: Unknown error');
		}
	}
}

export function processHighlights(content: string, highlights: AnyHighlightData[]): string {
	// First check if highlighter is enabled and we have highlights
	if (!generalSettings.highlighterEnabled || !highlights?.length) {
		return content;
	}

	// Then check the behavior setting
	if (generalSettings.highlightBehavior === 'no-highlights') {
		return content;
	}

	if (generalSettings.highlightBehavior === 'replace-content') {
		return highlights.map(highlight => highlight.content).join('');
	}

	if (generalSettings.highlightBehavior === 'highlight-inline') {
		debugLog('Highlights', 'Using content length:', content.length);

		const parser = new DOMParser();
		const doc = parser.parseFromString(content, 'text/html');
		const tempDiv = doc.body;

		const textHighlights = filterAndSortHighlights(highlights);
		debugLog('Highlights', 'Processing highlights:', textHighlights.length);

		for (const highlight of textHighlights) {
			processHighlight(highlight, tempDiv as HTMLDivElement);
		}

		// Serialize back to HTML
		const serializer = new XMLSerializer();
		let result = '';
		Array.from(tempDiv.childNodes).forEach(node => {
			if (node.nodeType === Node.ELEMENT_NODE) {
				result += serializer.serializeToString(node);
			} else if (node.nodeType === Node.TEXT_NODE) {
				result += node.textContent;
			}
		});
		
		return result;
	}

	// Default fallback
	return content;
}

function filterAndSortHighlights(highlights: AnyHighlightData[]): (TextHighlightData | ElementHighlightData)[] {
	return highlights
		.filter((h): h is (TextHighlightData | ElementHighlightData) => {
			if (h.type === 'text') {
				return !!(h.xpath?.trim() || h.content?.trim());
			}
			if (h.type === 'element' && h.xpath?.trim()) {
				const element = getElementByXPath(h.xpath);
				return element ? canHighlightElement(element) : false;
			}
			return false;
		})
		.sort((a, b) => {
			if (a.xpath && b.xpath) {
				const elementA = getElementByXPath(a.xpath);
				const elementB = getElementByXPath(b.xpath);
				if (elementA === elementB && a.type === 'text' && b.type === 'text') {
					return b.startOffset - a.startOffset;
				}
			}
			return 0;
		});
}

function processHighlight(highlight: TextHighlightData | ElementHighlightData, tempDiv: HTMLDivElement) {
	try {
		if (highlight.type === 'text' && highlight.textQuote) {
			const match = findQuoteHighlight(highlight, tempDiv);
			if (match) markTextRange(match.element, match.index, match.length);
		} else if (highlight.xpath) {
			processXPathHighlight(highlight, tempDiv);
		} else {
			processContentBasedHighlight(highlight, tempDiv);
		}
	} catch (error) {
		debugLog('Highlights', 'Error processing highlight:', error);
	}
}

function findQuoteHighlight(highlight: TextHighlightData, root: HTMLElement) {
	const source = new DOMParser().parseFromString(highlight.content, 'text/html').body.firstElementChild;
	const exact = source?.textContent;
	const quote = highlight.textQuote;
	if (!source || !exact || !quote) return;

	let match: { element: HTMLElement; index: number; length: number } | undefined;
	for (const element of Array.from(root.getElementsByTagName(source.localName))) {
		if (!(element instanceof HTMLElement)) continue;
		const text = element.textContent ?? '';
		for (let index = text.indexOf(exact); index !== -1; index = text.indexOf(exact, index + 1)) {
			const end = index + exact.length;
			const prefixMatches = quote.prefix ? text.slice(0, index).endsWith(quote.prefix) : index === 0;
			const suffixMatches = quote.suffix ? text.startsWith(quote.suffix, end) : end === text.length;
			if (!prefixMatches || !suffixMatches) continue;
			if (match) return;
			match = { element, index, length: exact.length };
		}
	}
	return match;
}

function processXPathHighlight(highlight: TextHighlightData | ElementHighlightData, tempDiv: HTMLDivElement) {
	const element = document.evaluate(
		highlight.xpath,
		tempDiv,
		null,
		XPathResult.FIRST_ORDERED_NODE_TYPE,
		null
	).singleNodeValue as Element;

	if (element) {
		if (highlight.type === 'element') {
			wrapElementWithMark(element);
		} else {
			wrapTextWithMark(element, highlight as TextHighlightData);
		}
		return;
	}

	// Xpath didn't resolve (common when the highlight was created in a
	// different mode — reader vs live — with a different DOM structure).
	// Fall back to finding the highlight's text in the article content.
	debugLog('Highlights', 'Xpath not found, falling back to text search:', highlight.xpath);
	processContentBasedHighlight(highlight, tempDiv);
}

function processContentBasedHighlight(highlight: TextHighlightData | ElementHighlightData, tempDiv: HTMLDivElement) {
	const parser = new DOMParser();
	const doc = parser.parseFromString(highlight.content, 'text/html');
	const contentDiv = doc.body;

	// Serialize the inner content
	const serializer = new XMLSerializer();
	let innerContent = '';

	if (contentDiv.children.length === 1 && contentDiv.firstElementChild?.tagName === 'DIV') {
		Array.from(contentDiv.firstElementChild.childNodes).forEach(node => {
			if (node.nodeType === Node.ELEMENT_NODE) {
				innerContent += serializer.serializeToString(node);
			} else if (node.nodeType === Node.TEXT_NODE) {
				innerContent += node.textContent;
			}
		});
	} else {
		Array.from(contentDiv.childNodes).forEach(node => {
			if (node.nodeType === Node.ELEMENT_NODE) {
				innerContent += serializer.serializeToString(node);
			} else if (node.nodeType === Node.TEXT_NODE) {
				innerContent += node.textContent;
			}
		});
	}

	const paragraphs = Array.from(contentDiv.querySelectorAll('p'));
	if (paragraphs.length) {
		processContentParagraphs(paragraphs, tempDiv);
		return;
	}

	// For non-paragraph blocks (td, li, blockquote, etc.), match by
	// element type to avoid false positives when the same text appears
	// in a different element (e.g., "iPhone 16e" in a <p> AND a <td>).
	const sourceRoot = contentDiv.firstElementChild;
	const sourceTag = sourceRoot?.tagName?.toLowerCase();
	if (sourceTag && sourceTag !== 'p') {
		const searchText = normalizeText(highlight.content);
		const candidates = Array.from(tempDiv.querySelectorAll(sourceTag));
		for (const candidate of candidates) {
			const candidateText = (candidate.textContent || '').replace(/\s+/g, ' ').trim();
			if (candidateText === searchText) {
				wrapElementWithMark(candidate);
				return;
			}
			if (candidateText.includes(searchText)) {
				processInlineContent(searchText, candidate as HTMLElement);
				return;
			}
		}
	}

	processInlineContent(innerContent, tempDiv);
}

function processContentParagraphs(sourceParagraphs: Element[], tempDiv: HTMLDivElement) {
	// Strip each target paragraph's text once, reused across every source
	// paragraph and both the exact and substring passes below.
	const targets = Array.from(tempDiv.querySelectorAll('p'))
		.map(p => ({ el: p, text: stripHtml(p.outerHTML).trim() }));

	sourceParagraphs.forEach(sourceParagraph => {
		const sourceText = stripHtml(sourceParagraph.outerHTML).trim();
		if (!sourceText) return;
		debugLog('Highlights', 'Looking for paragraph:', sourceText);

		// Try an exact whole-paragraph match first.
		const exact = targets.find(t => t.text === sourceText);
		if (exact) {
			debugLog('Highlights', 'Found matching paragraph:', exact.el.outerHTML);
			wrapElementWithMark(exact.el);
			return;
		}

		// A sentence highlighted within a paragraph is stored as that fragment
		// wrapped in a shallow <p>, so it never equals the full paragraph. Mark
		// the substring inside the containing paragraph (fixes #446 / #852).
		const container = targets.find(t => t.text.includes(sourceText));
		if (container) {
			debugLog('Highlights', 'Found containing paragraph for partial highlight:', container.el.outerHTML);
			processInlineContent(sourceParagraph.outerHTML, container.el, true);
		}
	});
}

// Locate the text node + offset for a character position within `root`'s
// concatenated text. Used to build a range that may span multiple text nodes.
function findTextNodeAtOffset(root: Node, offset: number): { node: Node; index: number } | null {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	let consumed = 0;
	let node: Node | null;
	while ((node = walker.nextNode())) {
		const length = node.textContent?.length || 0;
		if (consumed + length >= offset) return { node, index: offset - consumed };
		consumed += length;
	}
	return null;
}

// Wrap `searchText` in a <mark>. When `spanInline` is set the match is resolved
// against the element's full text and may cross inline elements (a link/bold
// mid-sentence), so it uses extractContents() — surroundContents() throws when
// a range crosses element boundaries. Callers pass a scoped element in that
// case; the whole-body fallback stays single-node so a range can't span blocks.
function processInlineContent(content: string, root: HTMLElement, spanInline = false) {
	const searchText = stripHtml(content).trim();
	if (!searchText) return;
	debugLog('Highlights', 'Searching for text:', searchText);

	if (spanInline) {
		const index = (root.textContent || '').indexOf(searchText);
		if (index === -1) return;
		markTextRange(root, index, searchText.length);
		return;
	}

	// Single text node match: safe for a whole-body search since the range
	// can't span unrelated blocks.
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	let node: Node | null;
	while ((node = walker.nextNode())) {
		const index = (node.textContent || '').indexOf(searchText);
		if (index === -1) continue;

		const range = document.createRange();
		range.setStart(node, index);
		range.setEnd(node, index + searchText.length);

		const mark = document.createElement('mark');
		range.surroundContents(mark);
		debugLog('Highlights', 'Created mark element:', mark.outerHTML);
		return;
	}
}

function markTextRange(root: HTMLElement, index: number, length: number) {
	const start = findTextNodeAtOffset(root, index);
	const end = findTextNodeAtOffset(root, index + length);
	if (!start || !end) return;

	const range = document.createRange();
	range.setStart(start.node, start.index);
	range.setEnd(end.node, end.index);
	if (range.collapsed) return;

	const mark = document.createElement('mark');
	mark.appendChild(range.extractContents());
	range.insertNode(mark);
}
