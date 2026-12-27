import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, expect, test, vi } from 'vitest';
import { waitForPopupReady } from '../utils/popup-readiness';

function functionsFrom(path: string, names: string[]) {
	const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
	const code = names.map(name => {
		const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
		if (!declaration) throw new Error(`Missing ${name} in ${path}`);
		return declaration.getText(source);
	}).join('\n');
	return ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
}

const popupCode = functionsFrom('src/core/popup.ts', [
	'setupMessageListeners', 'refreshFields', 'handleQuickClip', 'getMainSaveAction',
]);
const backgroundCode = functionsFrom('src/background.ts', ['triggerQuickClipWhenPopupReady']);

function setup(saveBehavior = 'addToObsidian', surface = 'popup') {
	type Listener = (message: unknown, sender: unknown, respond: (value: unknown) => void) => boolean | undefined;
	let listener: Listener;
	const browser = { runtime: {
		onMessage: { addListener: (callback: Listener) => { listener = callback; } },
		sendMessage: vi.fn((message: unknown) => new Promise(resolve => {
			const asynchronous = listener(message, {}, resolve);
			if (!asynchronous) resolve(undefined);
		})),
	} };
	const actions = {
		addToObsidian: vi.fn(async () => {}),
		saveFile: vi.fn(async () => {}),
		copyToClipboard: vi.fn(async () => {}),
	};
	const populateFields = vi.fn(async () => true);
	const showError = vi.fn();
	const refresh = new Function('browser', 'loadedSettings', 'populateFields', 'showError', 'isIframe',
		'handleClipObsidian', 'handleSaveToDownloads', 'copyContent', `
		let readyTabId, pendingRefresh = Promise.resolve();
		let quickClipInFlight = false, closingAfterQuickClip = false;
		let currentTabId = 42;
		const isSidePanel = isIframe;
		${popupCode}
		setupMessageListeners();
		return () => refreshFields(currentTabId);
	`)(browser, { saveBehavior }, populateFields, showError, surface === 'iframe',
		actions.addToObsidian, actions.saveFile, actions.copyToClipboard) as () => Promise<void>;
	const trigger = new Function('browser', 'waitForPopupReady', 'console', 'surface', `
		${backgroundCode}
		return () => triggerQuickClipWhenPopupReady(42, surface);
	`)(browser, waitForPopupReady, { error: vi.fn() }, surface) as () => Promise<void>;
	const send = (action: string, tabId = 42, targetSurface = surface) =>
		browser.runtime.sendMessage({ action, tabId, surface: targetSurface });
	return { actions, populateFields, showError, refresh, trigger, send };
}

afterEach(() => vi.useRealTimers());

test.each(['addToObsidian', 'copyToClipboard', 'saveFile'] as const)(
	'waits for cold extraction and invokes only %s', async behavior => {
		vi.useFakeTimers();
		const app = setup(behavior);
		let extracted = false;
		app.populateFields.mockImplementation(async () => {
			await new Promise(resolve => setTimeout(resolve, 750));
			extracted = true;
			return true;
		});
		app.actions[behavior].mockImplementation(async () => { expect(extracted).toBe(true); });
		const refresh = app.refresh();
		const quickClip = app.trigger();
		await vi.advanceTimersByTimeAsync(500);
		for (const action of Object.values(app.actions)) expect(action).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(300);
		await Promise.all([refresh, quickClip]);
		for (const [name, action] of Object.entries(app.actions)) {
			expect(action).toHaveBeenCalledTimes(Number(name === behavior));
		}
	},
);

test('rejects a stale acknowledgement during a warm refresh and ignores other surfaces or tabs', async () => {
	const app = setup();
	await app.refresh();
	await expect(app.send('isPopupReady')).resolves.toEqual({ ready: true });
	await expect(app.send('triggerQuickClip', 43)).resolves.toBeUndefined();
	await expect(app.send('triggerQuickClip', 42, 'iframe')).resolves.toBeUndefined();
	const refresh = app.refresh();
	await expect(app.send('triggerQuickClip')).resolves.toEqual({ success: false });
	expect(app.actions.addToObsidian).not.toHaveBeenCalled();
	await refresh;
	await app.trigger();
	expect(app.actions.addToObsidian).toHaveBeenCalledOnce();
});

test.each(['failed', 'stalled'])('cancels for %s extraction without invoking a save action', async mode => {
	vi.useFakeTimers();
	const app = setup();
	app.populateFields.mockImplementation(() => mode === 'failed' ? Promise.resolve(false) : new Promise(() => {}));
	void app.refresh();
	const quickClip = app.trigger();
	await vi.advanceTimersByTimeAsync(10_000);
	await quickClip;
	expect(app.showError).toHaveBeenCalledWith('pleaseReload');
	for (const action of Object.values(app.actions)) expect(action).not.toHaveBeenCalled();
});

test('ignores duplicate save messages during a save and during the popup closing delay', async () => {
	const app = setup();
	await app.refresh();
	let finish!: () => void;
	app.actions.addToObsidian.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
	const first = app.send('triggerQuickClip');
	await expect(app.send('triggerQuickClip')).resolves.toEqual({ success: false });
	finish();
	await expect(first).resolves.toEqual({ success: true });
	await expect(app.send('triggerQuickClip')).resolves.toEqual({ success: false });
	expect(app.actions.addToObsidian).toHaveBeenCalledOnce();
});

test('a warm embedded clipper can run sequential shortcuts', async () => {
	const app = setup('addToObsidian', 'iframe');
	await app.refresh();
	await app.trigger();
	await app.trigger();
	expect(app.actions.addToObsidian).toHaveBeenCalledTimes(2);
});
