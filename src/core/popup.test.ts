// @vitest-environment jsdom
import { describe, test, expect, vi, beforeAll } from 'vitest';
import './popup';

const mocks = vi.hoisted(() => ({
	url: 'https://example.com/a',
	storageListeners: [] as Array<(changes: any) => void>,
	messageListeners: [] as Array<(request: any, sender: any, sendResponse: any) => void>,
	fills: 0,
	documentTimeOrigin: 1,
	holdNextFill: undefined as Promise<void> | undefined,
	holdNextCompile: undefined as Promise<void> | undefined,
	compiles: 0,
	content: 'Content',
}));

vi.mock('../utils/browser-polyfill', () => ({
	default: {
		runtime: {
			getURL: (path: string) => path,
			connect: () => ({}),
			sendMessage: async (message: any) => {
				if (message.action === 'getActiveTab') return { tabId: 1 };
				if (message.action === 'getTabInfo') return { success: true, tab: { id: 1, url: mocks.url } };
				if (message.action === 'getHighlighterMode') return { isActive: false };
				return {};
			},
			onMessage: { addListener: (listener: any) => mocks.messageListeners.push(listener) },
		},
		storage: {
			local: {
				get: async () => ({}),
				set: async () => {},
				onChanged: { addListener: (listener: any) => mocks.storageListeners.push(listener) },
			},
			sync: { get: async () => ({}), set: async () => {} },
		},
		tabs: { query: async () => [], sendMessage: async () => ({}) },
		i18n: { getMessage: (key: string) => key, getUILanguage: () => 'en' },
	},
}));

vi.mock('../managers/template-manager', () => ({
	loadTemplates: async () => [{
		id: 'default',
		name: 'Default',
		behavior: 'create',
		noteNameFormat: '{{title}}',
		path: 'Clippings',
		noteContentFormat: '{{content}}',
		properties: [{ name: 'source', value: '{{url}}' }],
		triggers: [],
	}, {
		id: 'custom',
		name: 'Custom',
		behavior: 'create',
		noteNameFormat: 'Custom {{title}}',
		path: 'Custom folder',
		noteContentFormat: '{{content}}',
		properties: [{ name: 'source', value: 'Custom {{url}}' }],
		triggers: [],
	}],
	createDefaultTemplate: () => ({}),
}));

vi.mock('../utils/content-extractor', () => ({
	extractPageContent: async () => ({ content: 'Content', highlights: [], documentTimeOrigin: mocks.documentTimeOrigin }),
	initializePageContent: async (_content: string, _selected: string, _extracted: unknown, url: string) => {
		const hold = mocks.holdNextFill;
		const content = mocks.content;
		mocks.holdNextFill = undefined;
		mocks.fills++;
		await hold;
		return { currentVariables: { '{{title}}': `Title of ${url}`, '{{url}}': url, '{{content}}': content } };
	},
}));

vi.mock('../utils/template-compiler', async importOriginal => {
	const original = await importOriginal<typeof import('../utils/template-compiler')>();
	return {
		...original,
		compileTemplate: async (...args: Parameters<typeof original.compileTemplate>) => {
			const hold = mocks.holdNextCompile;
			mocks.holdNextCompile = undefined;
			mocks.compiles++;
			await hold;
			return original.compileTemplate(...args);
		},
	};
});

function field(id: string): HTMLInputElement {
	return document.getElementById(id) as HTMLInputElement;
}

function type(id: string, value: string) {
	field(id).value = value;
	field(id).dispatchEvent(new Event('input', { bubbles: true }));
}

function changeActiveTab(tabId = 1) {
	mocks.messageListeners.forEach(listener => listener({ action: 'activeTabChanged', tabId, isValidUrl: true }, {}, () => {}));
}

function selectTemplate(templateId: string) {
	field('template-select').value = templateId;
	field('template-select').dispatchEvent(new Event('change', { bubbles: true }));
}

function defer() {
	let release!: () => void;
	const pending = new Promise<void>(resolve => { release = resolve; });
	return { pending, release };
}

// Wait for the fields to be filled again, then let the fill finish
async function waitForFill(fills: number) {
	await vi.waitFor(() => expect(mocks.fills).toBe(fills), { timeout: 30000 });
	await new Promise(resolve => setTimeout(resolve, 200));
}

describe('popup fields', () => {
	beforeAll(async () => {
		document.body.innerHTML = `
			<div class="error-message"></div>
			<div class="clipper">
				<select id="template-select"></select>
				<textarea id="note-name-field"></textarea>
				<div class="vault-path-container"><input id="path-name-field"></div>
				<div class="metadata-properties"></div>
				<textarea id="note-content-field"></textarea>
			</div>`;
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		document.dispatchEvent(new Event('DOMContentLoaded'));
		await waitForFill(1);
	}, 120000);

	test('fills the fields from the template', () => {
		expect(field('note-name-field').value).toBe('Title of https://example.com/a');
		expect(field('source').value).toBe('https://example.com/a');
	});

	test('keeps typed values when highlights change', async () => {
		type('note-name-field', 'My note name');
		type('source', 'My source');

		mocks.storageListeners.forEach(listener => listener({ highlights: { newValue: {} } }));
		await waitForFill(2);

		expect(field('note-name-field').value).toBe('My note name');
		expect(field('source').value).toBe('My source');
	}, 60000);

	test('fills the fields again when the tab shows another page', async () => {
		mocks.url = 'https://example.com/b';
		changeActiveTab();
		await waitForFill(3);

		expect(field('note-name-field').value).toBe('Title of https://example.com/b');
		expect(field('source').value).toBe('https://example.com/b');
	}, 60000);

	test('keeps fields and their DOM nodes across a tracking query and anchor change', async () => {
		type('note-name-field', 'My draft');
		type('source', 'My property');
		const source = field('source');
		mocks.url = 'https://example.com/b?screen_view_count=2#section';
		mocks.storageListeners.forEach(listener => listener({ highlights: { newValue: {} } }));
		await waitForFill(4);
		expect(field('note-name-field').value).toBe('My draft');
		expect(field('source')).toBe(source);
		expect(source.value).toBe('My property');
	});

	test('resets edits when a resource query changes, the document reloads, or the tab changes', async () => {
		mocks.url = 'https://example.com/b?id=2';
		changeActiveTab();
		await vi.waitFor(() => expect(field('source').value).toBe(mocks.url));
		expect(field('note-name-field').value).toBe(`Title of ${mocks.url}`);

		type('note-name-field', 'Before reload');
		mocks.documentTimeOrigin++;
		changeActiveTab();
		await vi.waitFor(() => expect(field('note-name-field').value).toBe(`Title of ${mocks.url}`));

		type('note-name-field', 'Other tab draft');
		changeActiveTab(2);
		await vi.waitFor(() => expect(field('note-name-field').value).toBe(`Title of ${mocks.url}`));
	});

	test('discards a slow prior-page refresh without disturbing a newer draft', async () => {
		const gate = defer();
		const fills = mocks.fills;
		mocks.holdNextFill = gate.pending;
		mocks.url = 'https://example.com/slow';
		changeActiveTab(2);
		await vi.waitFor(() => expect(mocks.fills).toBe(fills + 1));
		mocks.url = 'https://example.com/new';
		changeActiveTab(2);
		await vi.waitFor(() => expect(field('source').value).toBe(mocks.url));
		type('note-name-field', 'New page draft');
		type('source', 'New page property');
		gate.release();
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(field('note-name-field').value).toBe('New page draft');
		expect(field('source').value).toBe('New page property');
	});

	test('an older compilation cannot undo a template switch or overwrite its new edits', async () => {
		const gate = defer();
		const compiles = mocks.compiles;
		mocks.holdNextCompile = gate.pending;
		changeActiveTab(2);
		await vi.waitFor(() => expect(mocks.compiles).toBeGreaterThan(compiles));
		const manualGate = defer();
		const previousCompiles = mocks.compiles;
		mocks.holdNextCompile = manualGate.pending;
		selectTemplate('custom');
		await vi.waitFor(() => expect(mocks.compiles).toBeGreaterThan(previousCompiles));
		// A newer background refresh must still honor the pending manual choice.
		changeActiveTab(2);
		await vi.waitFor(() => expect(field('source').value).toBe(`Custom ${mocks.url}`));
		expect(field('note-name-field').value).toBe(`Custom Title of ${mocks.url}`);
		type('note-name-field', 'Custom draft');
		type('source', 'Custom property');
		gate.release();
		manualGate.release();
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(field('template-select').value).toBe('custom');
		expect(field('note-name-field').value).toBe('Custom draft');
		expect(field('source').value).toBe('Custom property');
	});

	test('keeps edits made while a same-page refresh is compiling', async () => {
		const gate = defer();
		const compiles = mocks.compiles;
		mocks.holdNextCompile = gate.pending;
		changeActiveTab(2);
		await vi.waitFor(() => expect(mocks.compiles).toBeGreaterThan(compiles));
		type('note-name-field', 'Typed during compilation');
		type('source', '');
		gate.release();
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(field('note-name-field').value).toBe('Typed during compilation');
		expect(field('source').value).toBe('');
	});

	test('does not commit an extraction if the tab navigated without sending a refresh message', async () => {
		const gate = defer();
		const fills = mocks.fills;
		mocks.holdNextFill = gate.pending;
		mocks.content = 'Content from an obsolete refresh';
		changeActiveTab(2);
		await vi.waitFor(() => expect(mocks.fills).toBe(fills + 1));
		mocks.url = 'https://example.com/unannounced';
		gate.release();
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(field('note-name-field').value).toBe('Typed during compilation');
		expect(field('source').value).toBe('');
		expect(field('note-content-field').value).toBe('Content');
	});
});
