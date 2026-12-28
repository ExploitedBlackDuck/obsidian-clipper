// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, test, vi } from 'vitest';

function loadFunctions(file: string, names: string[]) {
	const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
	return ts.transpileModule(source.statements
		.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ''))
		.map(node => node.getText(source)).join('\n'), {}).outputText;
}

test('Reader reinjection replaces a stale listener and preserves a live one', async () => {
	const source = readFileSync('src/reader-script.ts', 'utf8').replace(/^import .*;$/gm, '');
	const inject = new Function('window', 'document', 'browser', 'Reader', ts.transpileModule(source, {}).outputText);
	const listener = vi.fn();
	const page = { obsidianReaderInitialized: true, obsidianReaderListener: listener };
	const listeners = new Set<typeof listener>();
	const toggle = vi.fn().mockResolvedValue(true);
	const sendMessage = vi.fn();
	const browser = {
		runtime: {
			sendMessage,
			onMessage: {
				addListener: (callback: typeof listener) => listeners.add(callback),
				hasListener: (callback: typeof listener) => listeners.has(callback),
			},
		},
	};
	inject(page, document, browser, { toggle });
	expect(listeners.size).toBe(1);
	expect(page.obsidianReaderListener).not.toBe(listener);
	const registeredListener = page.obsidianReaderListener;
	inject(page, document, browser, { toggle });
	expect(listeners.size).toBe(1);
	expect(page.obsidianReaderListener).toBe(registeredListener);
	const result = await new Promise(resolve => {
		expect(registeredListener({ action: 'toggleReaderMode' }, {}, resolve)).toBe(true);
	});
	expect(result).toEqual({ success: true, isActive: true });
	expect(toggle).toHaveBeenCalledTimes(1);
	document.documentElement.classList.remove('obsidian-reader-active');
});

test.each(['injection failed', 'listener missing', 'Reader.apply failed'])(
	'Reader keeps the popup open and shows an error when %s',
	async (failure) => {
		const runBackground = new Function('browser', 'ensureContentScriptLoadedInBackground', 'console',
			loadFunctions('src/background.ts', ['injectReaderScript', 'toggleReaderModeInTab']) + '\nreturn toggleReaderModeInTab;');
		const sendMessage = vi.fn().mockResolvedValue(failure === 'listener missing'
			? undefined : { success: false, error: failure });
		const activate = runBackground({
			scripting: {
				insertCSS: vi.fn().mockResolvedValue(undefined),
				executeScript: failure === 'injection failed' ? vi.fn().mockRejectedValue(new Error(failure)) : vi.fn(),
			},
			tabs: { sendMessage },
		}, async () => {}, { error: vi.fn() });
		const runPopup = new Function('browser', 'window', 'showError', 'setReaderButtonState',
			'isSidePanel', 'isIframe', 'urlParams', 'console',
			loadFunctions('src/core/popup.ts', ['toggleReaderMode']) + '\nreturn toggleReaderMode;');
		const close = vi.fn();
		const showError = vi.fn();
		const updateButton = vi.fn();
		const toggle = runPopup({ runtime: { sendMessage: () => activate(1) } },
			{ close }, showError, updateButton, false, false, new URLSearchParams(), { error: vi.fn() });

		await toggle(1);

		expect(showError).toHaveBeenCalledWith('failedToToggleReaderMode');
		expect(close).not.toHaveBeenCalled();
		expect(updateButton).not.toHaveBeenCalled();
		if (failure === 'injection failed') expect(sendMessage).not.toHaveBeenCalled();
	},
);
