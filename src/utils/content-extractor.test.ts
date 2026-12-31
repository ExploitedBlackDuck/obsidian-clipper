// @vitest-environment jsdom
import { describe, test, expect, vi, afterEach } from 'vitest';
import { extractPageContent, initializePageContent, processHighlights } from './content-extractor';
import { collapseGroupsForExport, type TextHighlightData } from './highlighter';
import { generalSettings } from './storage-utils';
import browser from './browser-polyfill';

// Default settings already use highlighterEnabled + 'highlight-inline', the
// behavior these tests exercise.

function textHighlight(content: string): TextHighlightData {
	// xpath is empty so processing goes straight to the content-based path,
	// matching the common case where the recorded xpath (live/reader DOM)
	// doesn't resolve against the extracted article content.
	return { type: 'text', id: '1', xpath: '', content, startOffset: 0, endOffset: 0 };
}

describe('processHighlights — highlight-inline', () => {
	const article = '<p>A seismic shift is rocking the healthcare industry. Much like Uber once did.</p>';

	test('wraps a whole-paragraph highlight', () => {
		const result = processHighlights(article, [
			textHighlight('<p>A seismic shift is rocking the healthcare industry. Much like Uber once did.</p>'),
		]);
		expect(result).toContain('<mark>A seismic shift is rocking the healthcare industry. Much like Uber once did.</mark>');
	});

	// Regression for #446 / #852: a sentence highlighted within a paragraph was
	// dropped because it never equaled the full paragraph text.
	test('wraps a sentence highlighted within a paragraph', () => {
		const result = processHighlights(article, [
			textHighlight('<p>A seismic shift is rocking the healthcare industry.</p>'),
		]);
		expect(result).toContain('<mark>A seismic shift is rocking the healthcare industry.</mark>');
		expect(result).toContain('Much like Uber once did.');
	});

	// A partial highlight crossing an inline element must still wrap (the range
	// spans nodes, so it uses extractContents rather than surroundContents).
	test('wraps a partial highlight that spans an inline element', () => {
		const withLink = '<p>A <a href="#">seismic</a> shift is rocking the healthcare industry. Much like Uber.</p>';
		const result = processHighlights(withLink, [
			textHighlight('<p>A seismic shift is rocking the healthcare industry.</p>'),
		]);
		const mark = new DOMParser().parseFromString(result, 'text/html').querySelector('mark');
		expect(mark).not.toBeNull();
		expect(mark!.textContent?.replace(/\s+/g, ' ').trim()).toBe('A seismic shift is rocking the healthcare industry.');
		// The link must survive inside the mark, proving the range crossed it.
		expect(mark!.querySelector('a')).not.toBeNull();
	});
});

describe('Markdown anchors in highlight template variables', () => {
	const url = 'https://example.test/';
	const originalBehavior = generalSettings.highlightBehavior;
	const originalEnabled = generalSettings.highlighterEnabled;

	afterEach(() => {
		generalSettings.highlightBehavior = originalBehavior;
		generalSettings.highlighterEnabled = originalEnabled;
		vi.restoreAllMocks();
	});

	async function clip(
		html: string,
		highlights: TextHighlightData[],
		behavior = 'no-highlights' as typeof generalSettings.highlightBehavior,
		selectedHtml = '',
	) {
		generalSettings.highlightBehavior = behavior;
		generalSettings.highlighterEnabled = true;
		const { currentVariables } = await initializePageContent(
			html, selectedHtml, {}, url, null, html, highlights,
			'Example', '', '', '', '', '', '', 0, '', [],
		);
		return { markdown: currentVariables['{{content}}'], entries: JSON.parse(currentVariables['{{highlights}}']) };
	}

	test.each([
		['run <em>after</em> setup', 'run *after* setup'],
		['use <code>start</code> now', 'use `start` now'],
		['open <a href="https://example.test/docs">the guide</a> now', 'open [the guide](https://example.test/docs) now'],
	])('anchors the selected occurrence of %s in generated Markdown', async (html, exact) => {
		const highlight = { ...textHighlight(`<p>${html}</p>`), textQuote: { prefix: 'Second ', suffix: ' end.' } };
		const { markdown, entries } = await clip(`<p>First ${html} end.</p><p>Second ${html} end.</p>`, [highlight]);
		const { anchor } = entries[0];
		expect(anchor.exact).toBe(exact);
		expect(anchor.prefix + anchor.exact + anchor.suffix).toContain(`Second ${exact} end.`);
		expect(markdown.split(anchor.prefix + anchor.exact + anchor.suffix)).toHaveLength(2);
	});

	test('omits anchors for indistinguishable repeats and for a remaining copy with the wrong context', async () => {
		const highlight = { ...textHighlight('<p>ready</p>'), textQuote: { prefix: 'Status: ', suffix: '.' } };
		for (const html of ['<p>Status: ready.</p><p>Status: ready.</p>', '<p>Other: ready.</p>']) {
			const { entries } = await clip(html, [highlight]);
			expect(entries[0]).not.toHaveProperty('anchor');
		}
	});

	test('anchors a contiguous group and leaves backup exports without Markdown anchors', async () => {
		const highlights = [
			{ ...textHighlight('<p>first <em>part</em></p>'), groupId: 'group', textQuote: { prefix: 'Before ', suffix: '' } },
			{ ...textHighlight('<p>second <code>part</code></p>'), groupId: 'group', textQuote: { prefix: '', suffix: ' after.' } },
		];
		const { entries } = await clip('<p>Before first <em>part</em></p><p>second <code>part</code> after.</p>', highlights);
		expect(entries).toHaveLength(1);
		expect(entries[0].anchor).toEqual({ exact: 'first *part*\n\nsecond `part`', prefix: 'Before ', suffix: ' after.' });
		expect(collapseGroupsForExport(highlights)[0]).not.toHaveProperty('anchor');
	});

	test.each([
		'<p>The concatenate operation.</p>',
		'<p><a href="https://example.test/cat">Read more</a></p>',
		'<p>Another cat was here.</p>',
	])('omits a context-free anchor when the excerpt only occurs within %s', async html => {
		const { entries } = await clip(html, [textHighlight('<p>cat</p>')]);
		expect(entries[0]).not.toHaveProperty('anchor');
	});

	test('anchors a unique context-free excerpt that matches a whole block', async () => {
		const { entries } = await clip('<p>Intro.</p><p>cat</p><p>End.</p>', [{ ...textHighlight('<p>cat</p>'), textQuote: { prefix: '', suffix: '' } }]);
		expect(entries[0].anchor).toEqual({ exact: 'cat', prefix: 'Intro.\n\n', suffix: '\n\nEnd.' });
	});

	test('does not treat a block break as whitespace within stored source context', async () => {
		const highlight = { ...textHighlight('<p>ready</p>'), textQuote: { prefix: 'Status: ', suffix: '.' } };
		const { entries } = await clip('<p>Status:</p><p>ready.</p>', [highlight]);
		expect(entries[0]).not.toHaveProperty('anchor');
	});

	test.each([
		['<p>We <em>always</em> retry now.</p><p>We always retry now.</p>', '<p>retry</p>', 'We always ', ' now.'],
		['<p>Causes <em>critical</em> latency now.</p><p>Causes <em>critical latency</em> now.</p>', '<p><em>critical</em></p>', 'Causes ', ' latency now.'],
		['<p>Check Sub-Status: ready-state.</p>', '<p>ready</p>', 'Status: ', ''],
		['<p>Set precache: enabled in config.</p>', '<p>cache</p>', '', ': enabled'],
	])('omits anchors when source evidence does not identify a unique matching excerpt in %s', async (html, content, prefix, suffix) => {
		const highlight = { ...textHighlight(content), textQuote: { prefix, suffix } };
		const { entries } = await clip(html, [highlight]);
		expect(entries[0]).not.toHaveProperty('anchor');
	});

	test('omits anchors for old records with no source quote, even on a whole-block match', async () => {
		const { entries } = await clip('<p>cat</p>', [textHighlight('<p>cat</p>')]);
		expect(entries[0]).not.toHaveProperty('anchor');
	});

	test('anchors an inline-marked group and omits a repeated indistinguishable group', async () => {
		const highlights = [
			{ ...textHighlight('<p>first <em>part</em></p>'), groupId: 'group', textQuote: { prefix: '', suffix: '' } },
			{ ...textHighlight('<p>second <code>part</code></p>'), groupId: 'group', textQuote: { prefix: '', suffix: '' } },
		];
		const html = '<p>first <em>part</em></p><p>second <code>part</code></p>';
		const marked = await clip(html, highlights, 'highlight-inline');
		expect(marked.entries[0].anchor?.exact).toBe('first *part*==\n\n==second `part`');
		const repeated = await clip(html + html, highlights, 'highlight-inline');
		expect(repeated.entries[0]).not.toHaveProperty('anchor');
	});

	test('anchors a relative link against the absolute URL in generated Markdown', async () => {
		const highlight = {
			...textHighlight('<p>Open <a href="/docs">the guide</a> now.</p>'),
			textQuote: { prefix: '', suffix: '' },
		};
		const { entries } = await clip('<p>Open <a href="https://example.test/docs">the guide</a> now.</p>', [highlight]);
		expect(entries[0].text).toContain('(/docs)');
		expect(entries[0].anchor?.exact).toBe('Open [the guide](https://example.test/docs) now.');
	});

	test('anchors a whole item within a tight unordered list', async () => {
		const highlight = { ...textHighlight('<li>cat</li>'), textQuote: { prefix: '', suffix: '' } };
		const { markdown, entries } = await clip('<ul><li>dog</li><li>cat</li></ul>', [highlight]);
		expect(markdown).toBe('- dog\n- cat');
		expect(entries[0].anchor?.exact).toBe('- cat');
	});

	test('uses the rendered Markdown with inline marks', async () => {
		const highlight = { ...textHighlight('<p>ready</p>'), textQuote: { prefix: 'Status: ', suffix: '.' } };
		const { markdown, entries } = await clip('<p>Status: ready.</p>', [highlight], 'highlight-inline');
		expect(markdown).toBe('Status: ==ready==.');
		expect(entries[0].anchor).toEqual({ exact: 'ready', prefix: 'Status: ==', suffix: '==.' });
	});

	test('marks the occurrence identified by source context when the excerpt is repeated', async () => {
		const highlight = { ...textHighlight('<p>ready</p>'), textQuote: { prefix: 'Second: ', suffix: '.' } };
		const { markdown, entries } = await clip('<p>First: ready.</p><p>Second: ready.</p>', [highlight], 'highlight-inline');
		expect(markdown).toBe('First: ready.\n\nSecond: ==ready==.');
		expect(entries[0].anchor).toEqual({ exact: 'ready', prefix: 'First: ready.\n\nSecond: ==', suffix: '==.' });
	});

	test('does not mark an indistinguishable duplicate inline', async () => {
		const highlight = { ...textHighlight('<p>ready</p>'), textQuote: { prefix: 'Status: ', suffix: '.' } };
		const { markdown, entries } = await clip('<p>Status: ready.</p><p>Status: ready.</p>', [highlight], 'highlight-inline');
		expect(markdown).toBe('Status: ready.\n\nStatus: ready.');
		expect(entries[0]).not.toHaveProperty('anchor');
	});

	test('omits anchors for replacement content and active selections', async () => {
		const highlight = textHighlight('<p>ready</p>');
		const replacement = await clip('<p>ready</p>', [highlight], 'replace-content');
		const selection = await clip('<p>ready</p>', [highlight], 'no-highlights', '<p>ready</p>');
		expect(replacement.entries[0]).not.toHaveProperty('anchor');
		expect(selection.entries[0]).not.toHaveProperty('anchor');
	});

	test('keeps incoming DOM context and accepts old content-script string responses', async () => {
		const highlight = { ...textHighlight('<p>ready</p>'), textQuote: { prefix: 'Status: ', suffix: '.' } };
		const sendMessage = vi.spyOn(browser.runtime, 'sendMessage');
		sendMessage.mockResolvedValueOnce({ content: '<p>Status: ready.</p>', highlights: [highlight] });
		sendMessage.mockResolvedValueOnce({ content: '<p>Status: ready.</p>', highlights: [null, {}, { ...highlight, id: 'invalid' }, highlight.content] });
		expect((await extractPageContent(1))?.highlights).toEqual([highlight]);
		expect((await extractPageContent(1))?.highlights).toEqual([expect.objectContaining({
			type: 'text', content: '<div><p>ready</p></div>',
		})]);
	});
});
