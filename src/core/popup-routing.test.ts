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
	if (ts.isIfStatement(node) && /^typedRequest\.action === "(?:sidePanelOpened|getActiveTab)"/.test(node.expression.getText(background))) {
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
	const receive = new Function('sidePanelOpenWindows', 'updateCurrentActiveTab', 'resolveActiveTab', `
		return (typedRequest, sender, sendResponse) => {
			${backgroundCode}
		};
	`)(sidePanelOpenWindows, updateCurrentActiveTab, resolveActiveTab) as (
		request: unknown, sender: unknown, respond: (value: unknown) => void,
	) => void;
	return { sidePanelOpenWindows, updateCurrentActiveTab, resolveActiveTab, receive };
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
