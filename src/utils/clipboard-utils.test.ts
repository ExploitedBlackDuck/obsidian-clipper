// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import browser from './browser-polyfill';
import { copyTextInDocument, copyToClipboard } from './clipboard-utils';

vi.mock('./browser-polyfill', () => ({
	default: {
		runtime: { sendMessage: vi.fn() },
		windows: { getCurrent: vi.fn() },
	},
}));

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

test.each([false, true])('reports the browser clipboard result (%s) and cleans up the temporary field', (result) => {
	const doc = document.implementation.createHTMLDocument();
	const execCommand = vi.fn(() => result);
	Object.defineProperty(doc, 'execCommand', { value: execCommand });
	expect(copyTextInDocument('Synthetic clipboard text', doc)).toBe(result);
	expect(execCommand).toHaveBeenCalledExactlyOnceWith('copy');
	expect(doc.querySelector('textarea')).toBeNull();
});

test('reports errors from the legacy clipboard operation and cleans up', () => {
	const doc = document.implementation.createHTMLDocument();
	Object.defineProperty(doc, 'execCommand', { value: () => { throw new Error('Copy denied'); } });
	expect(copyTextInDocument('Synthetic clipboard text', doc)).toBe(false);
	expect(doc.querySelector('textarea')).toBeNull();
});

test('attaches only the selected tab to a refused clipboard write', async () => {
	vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Not allowed')) } });
	vi.mocked(browser.runtime.sendMessage).mockResolvedValue({ success: false });
	vi.spyOn(console, 'error').mockImplementation(() => {});
	await expect(copyToClipboard('Synthetic clipboard text', 201)).resolves.toBe(false);
	expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
		action: 'copy-to-clipboard', text: 'Synthetic clipboard text', tabId: 201, windowId: undefined,
	});
	expect(browser.windows.getCurrent).not.toHaveBeenCalled();
});
