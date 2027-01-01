import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, test, vi } from 'vitest';

const source = ts.createSourceFile('popup.ts', readFileSync('src/core/popup.ts', 'utf8'), ts.ScriptTarget.Latest, true);
const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'setupMessageListeners');
if (!declaration) throw new Error('Popup message listener not found');
const code = ts.transpileModule(declaration.getText(source), {
	compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText;

function setup(view: 'popup' | 'side-panel' | 'iframe', windowId?: number) {
	const refreshFields = vi.fn();
	const showError = vi.fn();
	const handleClipObsidian = vi.fn(async () => {});
	let receive!: (message: unknown, sender?: unknown, respond?: (response: unknown) => void) => void;
	const browser = { runtime: { onMessage: { addListener(listener: typeof receive) { receive = listener; } } } };
	const originalTab = new Function('browser', 'refreshFields', 'showError', 'isSidePanel', 'isIframe', 'currentWindowId', 'handleClipObsidian', `
		let currentTabId = 102;
		let currentVariablesTabId = 102;
		let refreshGeneration = 0;
		${code}
		setupMessageListeners();
		return () => currentTabId;
	`)(browser, refreshFields, showError, view !== 'popup', view === 'iframe', windowId, handleClipObsidian) as () => number;
	return { receive, refreshFields, showError, currentTab: originalTab, handleClipObsidian };
}

test.each(['popup', 'iframe'] as const)('%s remains bound to its original tab', view => {
	const clipper = setup(view, 2);
	clipper.receive({ action: 'activeTabChanged', windowId: 1, tabId: 201, isValidUrl: true });
	clipper.receive({ action: 'activeTabChanged', windowId: 2, tabId: 103, isValidUrl: true });
	expect(clipper.currentTab()).toBe(102);
	expect(clipper.refreshFields).not.toHaveBeenCalled();
	clipper.receive({ action: 'tabUrlChanged', tabId: 102 });
	expect(clipper.refreshFields).toHaveBeenCalledExactlyOnceWith(102);
});

test('a native side panel follows its own window and recovers after no active tab', async () => {
	const declaration = source.statements.find(node =>
		ts.isFunctionDeclaration(node) && node.name?.text === 'setupSidePanelTabListeners',
	)!;
	const compiled = ts.transpileModule(declaration.getText(source), {
		compilerOptions: { target: ts.ScriptTarget.ES2020 },
	}).outputText;
	let activate!: (info: {windowId: number}) => void;
	let update!: (id: number, change: {status: string}, tab: {active: boolean; windowId: number}) => void;
	const browser = {
		tabs: {
			onActivated: { addListener(cb: typeof activate) { activate = cb; } },
			onUpdated: { addListener(cb: typeof update) { update = cb; } },
		},
		runtime: { sendMessage: vi.fn(async () => {}) },
	};
	const resolveActiveTab = vi.fn<() => Promise<{id: number} | undefined>>().mockResolvedValue(undefined);
	const refreshFields = vi.fn(async (_tabId: number) => {});
	const showError = vi.fn();
	const checkHighlighter = vi.fn(async () => {});
	const checkReader = vi.fn(async () => {});
	const start = new Function('browser', 'resolveActiveTab', 'fillFields', 'showError',
		'checkHighlighterModeState', 'checkReaderModeState', `
		let currentTabId;
		let currentVariablesTabId;
		let refreshGeneration = 0;
		const refreshFields = async tabId => { await fillFields(tabId); currentVariablesTabId = tabId; };
		${compiled}
		return setupSidePanelTabListeners(2);
	`);
	await start(browser, resolveActiveTab, refreshFields, showError, checkHighlighter, checkReader);
	expect(showError).toHaveBeenCalledExactlyOnceWith('pageCannotBeClipped');
	activate({ windowId: 1 });
	update(201, { status: 'complete' }, { active: true, windowId: 1 });
	expect(resolveActiveTab).toHaveBeenCalledExactlyOnceWith(2);
	resolveActiveTab.mockResolvedValue({ id: 103 });
	activate({ windowId: 2 });
	await Promise.resolve();
	expect(refreshFields).toHaveBeenCalledExactlyOnceWith(103);
	resolveActiveTab.mockResolvedValue({ id: 104 });
	update(104, { status: 'complete' }, { active: true, windowId: 2 });
	await Promise.resolve();
	expect(refreshFields).toHaveBeenLastCalledWith(104);
	await vi.waitFor(() => {
		expect(checkHighlighter).toHaveBeenLastCalledWith(104, expect.any(Function));
		expect(checkReader).toHaveBeenLastCalledWith(104, expect.any(Function));
	});
});

test('Quick Clip is consumed only by its selected tab and requested view', async () => {
	const popup = setup('popup', 2);
	const iframe = setup('iframe', 2);
	const sidePanel = setup('side-panel', 2);
	const request = { action: 'triggerQuickClip', tabId: 102, windowId: 2, view: 'popup' };
	const respond = vi.fn();
	iframe.receive(request, {}, respond);
	sidePanel.receive(request, {}, respond);
	popup.receive({ ...request, tabId: 201 }, {}, respond);
	popup.receive({ ...request, windowId: 1 }, {}, respond);
	expect(respond).not.toHaveBeenCalled();
	popup.receive(request, {}, respond);
	await Promise.resolve();
	expect(popup.handleClipObsidian).toHaveBeenCalledTimes(1);
	expect(respond).toHaveBeenCalledExactlyOnceWith({ handled: true, success: true });
});

const background = ts.createSourceFile('background.ts', readFileSync('src/background.ts', 'utf8'), ts.ScriptTarget.Latest, true);
const routingBranches: string[] = [];
function findRoutingBranches(node: ts.Node) {
	if (ts.isIfStatement(node) && /^typedRequest\.action === ["'](?:getActiveTab|getActiveTabAndToggleIframe|openObsidianUrl|copy-to-clipboard)["']/.test(node.expression.getText(background))) {
		routingBranches.push(node.getText(background));
		return;
	}
	ts.forEachChild(node, findRoutingBranches);
}
findRoutingBranches(background);
const backgroundCode = ts.transpileModule(routingBranches.join('\n'), {
	compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText;

function setupBackground() {
	const resolveActiveTab = vi.fn(async () => ({ id: 102 }));
	const routeMessageToTab = vi.fn(async () => ({ success: true }));
	const openObsidianUrl = vi.fn(async () => {});
	const receive = new Function('resolveActiveTab', 'routeMessageToTab', 'openObsidianUrl', `
		return (typedRequest, sender, sendResponse) => {
			${backgroundCode}
		};
	`)(resolveActiveTab, routeMessageToTab, openObsidianUrl) as (
		request: unknown, sender: unknown, respond: (value: unknown) => void,
	) => void;
	return { resolveActiveTab, routeMessageToTab, openObsidianUrl, receive };
}

test('getActiveTab uses the host tab of an embedded view', () => {
	const app = setupBackground();
	const respond = vi.fn();
	app.receive({ action: 'getActiveTab', windowId: 2 }, { tab: { id: 201, windowId: 1 } }, respond);
	expect(respond).toHaveBeenCalledExactlyOnceWith({ tabId: 201 });
	expect(app.resolveActiveTab).not.toHaveBeenCalled();
});

test('clip actions use the selected tab even when another window has focus', async () => {
	const app = setupBackground();
	const invoke = (request: unknown) => new Promise(resolve => app.receive(request, {}, resolve));
	const url = 'obsidian://new?file=Synthetic';
	await expect(invoke({ action: 'openObsidianUrl', url, tabId: 201 })).resolves.toEqual({ success: true });
	await expect(invoke({ action: 'copy-to-clipboard', text: 'Synthetic', tabId: 201 })).resolves.toEqual({ success: true });
	await expect(invoke({ action: 'getActiveTabAndToggleIframe', tabId: 201 })).resolves.toEqual({ success: true });
	expect(app.openObsidianUrl).toHaveBeenCalledExactlyOnceWith(url, 201);
	expect(app.routeMessageToTab.mock.calls).toEqual([
		[201, { action: 'copy-text-to-clipboard', text: 'Synthetic' }],
		[201, { action: 'toggle-iframe' }],
	]);
	expect(app.resolveActiveTab).not.toHaveBeenCalled();
});

test('a rejected selected-tab action cannot retarget to the focused window', async () => {
	const app = setupBackground();
	app.routeMessageToTab.mockRejectedValueOnce(new Error('Selected tab closed'));
	const result = await new Promise(resolve => app.receive(
		{ action: 'getActiveTabAndToggleIframe', tabId: 201 }, {}, resolve,
	));
	expect(result).toEqual({ success: false, error: 'Error: Selected tab closed' });
	expect(app.routeMessageToTab).toHaveBeenCalledExactlyOnceWith(201, { action: 'toggle-iframe' });
	expect(app.resolveActiveTab).not.toHaveBeenCalled();
});

test('an embedded toggle without a selected-tab acknowledgement reports failure', async () => {
	const app = setupBackground();
	app.routeMessageToTab.mockResolvedValueOnce({ success: false });
	const result = await new Promise(resolve => app.receive(
		{ action: 'getActiveTabAndToggleIframe', tabId: 201 }, {}, resolve,
	));
	expect(result).toEqual({ success: false, error: 'Selected tab did not confirm the toggle' });
	expect(app.resolveActiveTab).not.toHaveBeenCalled();
});

test('Reader responds to clipboard fallback only for its own tab', async () => {
	const reader = ts.createSourceFile('reader-view.ts', readFileSync('src/core/reader-view.ts', 'utf8'), ts.ScriptTarget.Latest, true);
	const handler = reader.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'setupReaderPageMessageHandler');
	if (!handler) throw new Error('Reader message listener not found');
	const compiled = ts.transpileModule(handler.getText(reader), {
		compilerOptions: { target: ts.ScriptTarget.ES2020 },
	}).outputText;
	let receive!: (request: unknown, sender: unknown, respond: (value: unknown) => void) => boolean | undefined;
	const browser = {
		tabs: { getCurrent: async () => ({ id: 201 }) },
		runtime: { onMessage: { addListener(listener: typeof receive) { receive = listener; } } },
	};
	const copyTextInDocument = vi.fn(() => false);
	const install = new Function('browser', 'navigator', 'copyTextInDocument', `
		let readerPageMessageListener;
		const getDomain = () => 'example.test';
		${compiled}
		return setupReaderPageMessageHandler;
	`)(browser, { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Copy denied')) } }, copyTextInDocument);
	await install('https://example.test/article', {});
	const message = { action: 'copy-text-to-clipboard', text: 'Synthetic Reader selection' };
	const wrongWindow = vi.fn();
	expect(receive({ action: 'extensionPageMessage', targetTabId: 102, message }, {}, wrongWindow)).toBeUndefined();
	expect(wrongWindow).not.toHaveBeenCalled();
	expect(copyTextInDocument).not.toHaveBeenCalled();
	const result = await new Promise(resolve => receive({ action: 'extensionPageMessage', targetTabId: 201, message }, {}, resolve));
	expect(result).toEqual({ success: false });
	expect(copyTextInDocument).toHaveBeenCalledExactlyOnceWith(message.text);
});

test('context-menu open and Quick Clip preserve the originating tab across windows', async () => {
	const declarations = background.statements.filter(node =>
		ts.isFunctionDeclaration(node) && node.name?.text === 'openPopup' ||
		ts.isExpressionStatement(node) && /^browser\.(?:commands\.onCommand|contextMenus\.onClicked)\.addListener/.test(node.getText(background)),
	);
	const compiled = ts.transpileModule(declarations.map(node => node.getText(background)).join('\n'), {
		compilerOptions: { target: ts.ScriptTarget.ES2020 },
	}).outputText;
	const selected = { id: 201, windowId: 1, url: 'https://example.test/article' };
	const other = { id: 102, windowId: 2, url: 'https://example.test/other' };
	let onCommand!: (command: string, tab?: typeof selected) => Promise<void>;
	let onMenu!: (info: { menuItemId: string }, tab: typeof selected) => Promise<void>;
	const resolveActiveTab = vi.fn(async (id?: number) => id === 1 ? selected : other);
	const routeMessageToTab = vi.fn(async () => ({ success: true }));
	const openPopup = vi.fn(async () => {});
	const sendMessage = vi.fn(async () => ({ handled: true, success: true }));
	const browser = {
		commands: { onCommand: { addListener: (cb: typeof onCommand) => { onCommand = cb; } } },
		contextMenus: { onClicked: { addListener: (cb: typeof onMenu) => { onMenu = cb; } } },
		action: { openPopup },
		runtime: { sendMessage },
	};
	const install = new Function('browser', 'resolveActiveTab', 'routeMessageToTab', 'isNormalPageUrl',
		'isReaderPageUrl', 'getReaderModeForTab', 'currentOpenBehavior', 'chrome', 'navigator', compiled);
	const chromium = { action: { openPopup } };
	const navigator = { userAgent: 'Mozilla/5.0 Chrome/149.0' };
	browser.action.openPopup = vi.fn(async (...args: unknown[]) => {
		if (args.length) throw new Error('Polyfill openPopup accepts no arguments');
	});
	install(browser, resolveActiveTab, routeMessageToTab, () => true, () => null, () => false, 'popup', chromium, navigator);
	await onMenu({ menuItemId: 'open-obsidian-clipper' }, selected);
	expect(openPopup).toHaveBeenCalledExactlyOnceWith({ windowId: 1 });
	expect(browser.action.openPopup).not.toHaveBeenCalled();
	expect(resolveActiveTab).toHaveBeenCalledExactlyOnceWith(1);

	resolveActiveTab.mockClear();
	install(browser, resolveActiveTab, routeMessageToTab, () => true, () => null, () => false, 'embedded', chromium, navigator);
	await onCommand('quick_clip', selected);
	expect(resolveActiveTab).not.toHaveBeenCalled();
	expect(routeMessageToTab).toHaveBeenCalledExactlyOnceWith(201, { action: 'open-iframe' });
	expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
		action: 'triggerQuickClip', tabId: 201, windowId: 1, view: 'iframe',
	});
});

test('an Interpreter response cannot overwrite the next side-panel selection', async () => {
	const interpreter = ts.createSourceFile('interpreter.ts', readFileSync('src/utils/interpreter.ts', 'utf8'), ts.ScriptTarget.Latest, true);
	const declaration = interpreter.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'handleInterpreterUI')!;
	const compiled = ts.transpileModule(declaration.getText(interpreter).replace(/^export /, ''), {
		compilerOptions: { target: ts.ScriptTarget.ES2020 },
	}).outputText;
	const element = {
		style: {}, classList: { add: vi.fn(), remove: vi.fn() }, textContent: '', value: 'Synthetic A',
	};
	const document = { getElementById: () => element };
	let resolveResponse!: (response: { promptResponses: string[] }) => void;
	const sendToLLM = () => new Promise(resolve => { resolveResponse = resolve; });
	const replacePromptVariables = vi.fn();
	const replaceModelVariables = vi.fn();
	const clearInterval = vi.fn();
	const load = new Function('document', 'generalSettings', 'collectPromptVariables', 'sendToLLM',
		'replacePromptVariables', 'replaceModelVariables', 'clearInterval', 'window', 'getMessage',
		'debugLog', compiled + '\nreturn handleInterpreterUI;');
	const handle = load(document, { providers: [{ id: 'test' }] }, () => ['prompt'], sendToLLM,
		replacePromptVariables, replaceModelVariables, clearInterval, { setInterval: () => 12 }, (key: string) => key,
		vi.fn());
	let isCurrent = true;
	const pending = handle({}, {}, 201, 'https://example.test/a', { providerId: 'test' }, () => isCurrent);
	isCurrent = false;
	resolveResponse({ promptResponses: ['Old selection'] });
	await pending;
	expect(replacePromptVariables).not.toHaveBeenCalled();
	expect(replaceModelVariables).not.toHaveBeenCalled();
	expect(clearInterval).toHaveBeenCalledExactlyOnceWith(12);
});
