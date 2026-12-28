// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, test, vi } from 'vitest';
import { compileTemplate, TemplateLimitError } from '../utils/template-compiler';
const messages = JSON.parse(readFileSync('src/_locales/en/messages.json', 'utf8')) as Record<string, { message: string }>;

test('a genuine limit error is visible, keeps the template picker available, and clears after switching templates', async () => {
	document.body.innerHTML = '<select id="template-select"></select><p class="error-message" style="display:none"></p><div class="clipper"></div>';
	const source = ts.createSourceFile('popup.ts', readFileSync('src/core/popup.ts', 'utf8'), ts.ScriptTarget.Latest, true);
	const functions = ['refreshFields', 'showError', 'clearError', 'handleClipObsidian', 'compilePopupField'].map(name => {
		const node = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
		if (!node) throw new Error(`Missing ${name}`);
		return node.getText(source);
	});
	const code = ts.transpileModule(functions.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
	const url = 'https://example.test/watch';
	const variables = { '{{fullHtml}}': 'x'.repeat(5_000_001), '{{title}}': 'Synthetic video' };
	const setup = new Function('compileTemplate', 'TemplateLimitError', 'getMessage', 'initialized', 'console', `
		let templateLimitReached = false;
		let fieldRefreshId = 0;
		const currentTabId = 1;
		let currentTemplate = {text: '{{fullHtml}}'}, currentVariables;
		const templates = [currentTemplate];
		const getTabInfo = async () => ({url: 'https://example.test/watch'});
		const isBlankPage = () => false, isValidUrl = () => true, isRestrictedUrl = () => false;
		const memoizedExtractPageContent = async () => ({content: 'synthetic'});
		const initializePageContent = async () => initialized;
		const updateVariablesPanel = () => {};
		const fillTemplateFieldValues = (tab, template, variables) =>
			compilePopupField(tab, template.text, variables, 'https://example.test/watch');
		${code}
		return {refresh: () => refreshFields(1, {checkTemplateTriggers: false, rebuildSkeleton: false}),
			clip: handleClipObsidian, switchTemplate: () => { currentTemplate = {text: '{{title}}'}; }};
	`);
	const app = setup(compileTemplate, TemplateLimitError, (key: keyof typeof messages) => messages[key].message,
		{ currentVariables: variables }, { log: vi.fn(), error: vi.fn() });
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		await app.refresh();
		const error = document.querySelector<HTMLElement>('.error-message')!;
		const clipper = document.querySelector<HTMLElement>('.clipper')!;
		expect(error.textContent).toBe(messages.templateLimitExceeded.message);
		expect(error.style.display).toBe('flex');
		expect(clipper.style.display).toBe('none');
		expect(document.body.classList.contains('has-error')).toBe(false);
		await expect(app.clip()).rejects.toBeInstanceOf(TemplateLimitError);

		app.switchTemplate();
		await app.refresh();
		expect(error.style.display).toBe('none');
		expect(clipper.style.display).toBe('block');
	} finally {
		log.mockRestore();
	}
});

test('oversized interpreter context reaches the popup limit handler', async () => {
	document.body.innerHTML = '<textarea id="prompt-context"></textarea>';
	const source = ts.createSourceFile('interpreter.ts', readFileSync('src/utils/interpreter.ts', 'utf8'), ts.ScriptTarget.Latest, true);
	const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'initializeInterpreter');
	if (!declaration) throw new Error('Missing initializeInterpreter');
	const code = ts.transpileModule(declaration.getText(source), {
		compilerOptions: { target: ts.ScriptTarget.ES2020 },
	}).outputText;
	const initialize = new Function('compileTemplate', `
		const generalSettings = { interpreterEnabled: true };
		const eventListeners = new WeakMap();
		const collectPromptVariables = () => ['Synthetic prompt'];
		${code.replace(/^export /m, '')}
		return initializeInterpreter;
	`)(compileTemplate);
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		await expect(initialize({ context: '{{fullHtml}}' }, { '{{fullHtml}}': 'x'.repeat(5_000_001) },
			1, 'https://example.test/watch')).rejects.toBeInstanceOf(TemplateLimitError);
	} finally {
		log.mockRestore();
	}
});
