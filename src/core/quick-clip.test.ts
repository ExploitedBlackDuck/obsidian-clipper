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
const openPopupCode = functionsFrom('src/background.ts', ['openPopup']);
const populateCode = functionsFrom('src/core/popup.ts', ['populateFields']);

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
		addToObsidian: vi.fn(async () => true),
		saveFile: vi.fn(async () => true),
		copyToClipboard: vi.fn(async () => true),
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
		app.actions[behavior].mockImplementation(async () => {
			expect(extracted).toBe(true);
			return true;
		});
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
	await vi.advanceTimersByTimeAsync(15_000);
	await quickClip;
	expect(app.showError).toHaveBeenCalledWith('pleaseReload');
	for (const action of Object.values(app.actions)) expect(action).not.toHaveBeenCalled();
});

test('ignores duplicate save messages during a save and during the popup closing delay', async () => {
	const app = setup();
	await app.refresh();
	let finish!: (success: boolean) => void;
	app.actions.addToObsidian.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
	const first = app.send('triggerQuickClip');
	await expect(app.send('triggerQuickClip')).resolves.toEqual({ success: false });
	finish(true);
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

test('a rejected popup open still lets Quick Clip save through the warm popup', async () => {
	const app = setup();
	await app.refresh();
	const open = new Function('browser', 'console', `
		const currentOpenBehavior = 'popup';
		${openPopupCode}
		return openPopup;
	`)({ action: { openPopup: vi.fn(async () => { throw new Error('Already open'); }) } }, { debug: vi.fn() });
	await expect(open()).rejects.toThrow('Already open');
	await expect(open(42)).resolves.toBe('popup');
	await app.trigger();
	expect(app.actions.addToObsidian).toHaveBeenCalledOnce();
});

test('sync fallback fields stay usable for manual clipping but do not acknowledge Quick Clip readiness', async () => {
	const app = setup();
	const fillFields = vi.fn(async () => {});
	const populate = new Function('fillTemplateFieldValues', 'console', `
		const templates = [{ properties: [] }];
		const currentTemplate = templates[0];
		let currentVariables;
		const getTabInfo = async () => ({ url: 'https://example.test/video' });
		const isBlankPage = () => false, isValidUrl = () => true, isRestrictedUrl = () => false;
		const memoizedExtractPageContent = async () => ({ content: '<p>Video</p>', asyncExtractionFailed: true });
		const initializePageContent = async () => ({ currentVariables: { title: 'Synthetic video' } });
		const updateVariablesPanel = () => {};
		${populateCode}
		return () => populateFields(42, { checkTemplateTriggers: false, rebuildSkeleton: false });
	`)(fillFields, { log: vi.fn() });
	app.populateFields.mockImplementation(populate);
	await app.refresh();
	expect(fillFields).toHaveBeenCalledOnce();
	await expect(app.send('isPopupReady')).resolves.toEqual({ ready: false });
	await expect(app.send('triggerQuickClip')).resolves.toEqual({ success: false });
	expect(app.actions.addToObsidian).not.toHaveBeenCalled();
});

test.each(['saveFile', 'copyToClipboard'] as const)('reports %s failure and allows a retry', async behavior => {
	const app = setup(behavior);
	await app.refresh();
	app.actions[behavior].mockResolvedValueOnce(false);
	await expect(app.send('triggerQuickClip')).resolves.toEqual({ success: false });
	await expect(app.send('triggerQuickClip')).resolves.toEqual({ success: true });
});
