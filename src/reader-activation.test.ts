// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, test, vi } from 'vitest';

const messages: Record<string, { message: string }> = JSON.parse(readFileSync('src/_locales/en/messages.json', 'utf8'));

function loadFunctions(file: string, names: string[]) {
	const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
	return ts.transpileModule(source.statements
		.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ''))
		.map(node => node.getText(source)).join('\n'), {}).outputText;
}

test('Reader reinjection replaces stale callbacks and can exit after reinjection', async () => {
	const source = readFileSync('src/reader-script.ts', 'utf8').replace(/^import .*;$/gm, '');
	const inject = new Function('window', 'document', 'browser', 'Reader', ts.transpileModule(source, {}).outputText);
	const listener = vi.fn();
	const page = { obsidianReaderInitialized: true, obsidianReaderListener: listener };
	const listeners = new Set([listener]);
	const toggle = vi.fn().mockResolvedValue(true);
	const sendMessage = vi.fn();
	const browser = {
		runtime: {
			sendMessage,
			onMessage: {
				addListener: (callback: typeof listener) => listeners.add(callback),
				removeListener: (callback: typeof listener) => listeners.delete(callback),
			},
		},
	};
	inject(page, document, browser, { toggle });
	expect(listeners.size).toBe(1);
	expect(page.obsidianReaderListener).not.toBe(listener);
	const registeredListener = page.obsidianReaderListener;
	const result = await new Promise(resolve => {
		expect(registeredListener({ action: 'toggleReaderMode' }, {}, resolve)).toBe(true);
	});
	expect(result).toEqual({ success: true, isActive: true });
	expect(toggle).toHaveBeenCalledTimes(1);
	const restore = vi.fn().mockResolvedValue(undefined);
	const freshToggle = vi.fn();
	inject(page, document, browser, { toggle: freshToggle, restore });
	expect(listeners.size).toBe(1);
	expect(registeredListener({ action: 'toggleReaderMode' }, {}, vi.fn())).toBeUndefined();
	const off = await new Promise(resolve => page.obsidianReaderListener({ action: 'toggleReaderMode' }, {}, resolve));
	expect(off).toEqual({ success: true, isActive: false });
	expect(restore).toHaveBeenCalledWith(document);
	expect(freshToggle).not.toHaveBeenCalled();
	document.documentElement.classList.remove('obsidian-reader-active');
});

test.each(['injection failed', 'listener missing', 'Reader.apply failed'])(
	'Reader keeps the popup open and shows an error when %s',
	async (failure) => {
		const runBackground = new Function('browser', 'ensureContentScriptLoadedInBackground', 'console',
			'const readerToggles = new Map();\n' + loadFunctions('src/background.ts', ['injectReaderScript', 'applyReaderToggle', 'toggleReaderModeInTab']) + '\nreturn toggleReaderModeInTab;');
		const sendMessage = vi.fn().mockResolvedValue(failure === 'listener missing'
			? undefined : { success: false, error: failure });
		const activate = runBackground({
			scripting: {
				insertCSS: vi.fn().mockResolvedValue(undefined),
				executeScript: failure === 'injection failed' ? vi.fn().mockRejectedValue(new Error(failure)) : vi.fn(),
			},
			tabs: { sendMessage },
		}, async () => {}, { error: vi.fn() });
		const runPopup = new Function('browser', 'window', 'getMessage', 'setReaderButtonState',
			'isSidePanel', 'isIframe', 'urlParams', 'console',
			'let readerTogglePending = false;\n' + loadFunctions('src/core/popup.ts', ['toggleReaderMode', 'showReaderError']) + '\nreturn toggleReaderMode;');
		const close = vi.fn();
		document.body.innerHTML = '<p class="reader-error-message" hidden></p><div class="clipper"><input value="unsaved"></div>';
		const updateButton = vi.fn();
		const toggle = runPopup({ runtime: { sendMessage: () => {
			const pending = activate(1);
			expect(activate(1)).toBe(pending);
			return pending;
		} } },
			{ close }, (key: keyof typeof messages) => messages[key].message, updateButton, false, false, new URLSearchParams(), { error: vi.fn() });

		await toggle(1);

		const alert = document.querySelector<HTMLElement>('.reader-error-message');
		expect(alert?.hidden).toBe(false);
		expect(alert?.textContent).toBe(messages.failedToToggleReaderMode.message);
		expect(document.querySelector('input')?.value).toBe('unsaved');
		expect(document.querySelector<HTMLElement>('.clipper')?.style.display).toBe('');
		expect(close).not.toHaveBeenCalled();
		expect(updateButton).not.toHaveBeenCalled();
		if (failure === 'injection failed') expect(sendMessage).not.toHaveBeenCalled();
	},
);

test('the embedded popup can exit the Reader page when Safari hides the tab URL', async () => {
	const update = vi.fn();
	const get = vi.fn().mockResolvedValue({});
	const browser = {
		runtime: { getURL: (page: string) => 'safari-web-extension://clipper/' + page },
		tabs: { get, update },
	};
	const makeExit = new Function('browser', 'isValidUrl', 'readerModeState', 'debouncedUpdateContextMenu',
		loadFunctions('src/background.ts', ['isReaderPageUrl', 'exitReaderPageIfNeeded']) + '\nreturn exitReaderPageIfNeeded;');
	const state = { 1: true };
	const exit = makeExit(browser, (url: string) => new URL(url).protocol === 'https:', state, vi.fn());
	const article = 'https://example.test/article';
	const readerPage = browser.runtime.getURL('reader.html?url=' + encodeURIComponent(article));

	await expect(exit(1, readerPage)).resolves.toBe(true);
	expect(update).toHaveBeenCalledWith(1, { url: article });
	expect(state[1]).toBe(false);
});
