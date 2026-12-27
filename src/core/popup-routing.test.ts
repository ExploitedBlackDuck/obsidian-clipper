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
	let receive!: (message: unknown) => void;
	const browser = { runtime: { onMessage: { addListener(listener: typeof receive) { receive = listener; } } } };
	const originalTab = new Function('browser', 'refreshFields', 'showError', 'isSidePanel', 'isIframe', 'currentWindowId', `
		let currentTabId = 102;
		${code}
		setupMessageListeners();
		return () => currentTabId;
	`)(browser, refreshFields, showError, view !== 'popup', view === 'iframe', windowId) as () => number;
	return { receive, refreshFields, showError, currentTab: originalTab };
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

test('a side panel applies only updates from its own window', () => {
	const panel = setup('side-panel', 2);
	panel.receive({ action: 'activeTabChanged', windowId: 1, tabId: 201, isRestrictedUrl: true });
	panel.receive({ action: 'activeTabChanged', tabId: 301, isValidUrl: true });
	expect(panel.currentTab()).toBe(102);
	expect(panel.showError).not.toHaveBeenCalled();
	expect(panel.refreshFields).not.toHaveBeenCalled();
	panel.receive({ action: 'activeTabChanged', windowId: 2, tabId: 103, isValidUrl: true });
	expect(panel.currentTab()).toBe(103);
	expect(panel.refreshFields).toHaveBeenCalledExactlyOnceWith(103);
});

test('a side panel without a resolved window ignores broadcasts', () => {
	const panel = setup('side-panel');
	panel.receive({ action: 'activeTabChanged', tabId: 201, isValidUrl: true });
	expect(panel.currentTab()).toBe(102);
	expect(panel.refreshFields).not.toHaveBeenCalled();
});

const background = ts.createSourceFile('background.ts', readFileSync('src/background.ts', 'utf8'), ts.ScriptTarget.Latest, true);
const routingBranches: string[] = [];
function findRoutingBranches(node: ts.Node) {
	if (ts.isIfStatement(node) && /^typedRequest\.action === ["'](?:sidePanelOpened|getActiveTab|getActiveTabAndToggleIframe|openObsidianUrl|copy-to-clipboard)["']/.test(node.expression.getText(background))) {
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
	const sidePanelOpenWindows = new Set<number>();
	const updateCurrentActiveTab = vi.fn();
	const resolveActiveTab = vi.fn(async () => ({ id: 102 }));
	const routeMessageToTab = vi.fn(async () => ({ success: true }));
	const openObsidianUrl = vi.fn(async () => {});
	const receive = new Function('sidePanelOpenWindows', 'updateCurrentActiveTab', 'resolveActiveTab', 'routeMessageToTab', 'openObsidianUrl', `
		return (typedRequest, sender, sendResponse) => {
			${backgroundCode}
		};
	`)(sidePanelOpenWindows, updateCurrentActiveTab, resolveActiveTab, routeMessageToTab, openObsidianUrl) as (
		request: unknown, sender: unknown, respond: (value: unknown) => void,
	) => void;
	return { sidePanelOpenWindows, updateCurrentActiveTab, resolveActiveTab, routeMessageToTab, openObsidianUrl, receive };
}

test('a native side panel registers and unregisters its own window without sender.tab', () => {
	const app = setupBackground();
	app.receive({ action: 'sidePanelOpened', windowId: 2 }, {}, vi.fn());
	app.receive({ action: 'sidePanelOpened', windowId: 1 }, {}, vi.fn());
	app.receive({ action: 'sidePanelClosed', windowId: 1 }, {}, vi.fn());
	expect([...app.sidePanelOpenWindows]).toEqual([2]);
	expect(app.updateCurrentActiveTab.mock.calls).toEqual([[2], [1]]);
});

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
