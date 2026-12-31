// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import { parseLLMResponse, replacePromptVariables, sendToLLM } from './interpreter';

import { generateFrontmatter } from './shared';
import { generalSettings } from './storage-utils';

const prompts = [{ key: 'prompt_1', prompt: 'Write Markdown' }];
const markdown = [
	'# Test',
	'- "hello", then "world"',
	'- Example: `{a: "b"}`',
	'[Link](https://example.com)',
	String.raw`Keep \*literal\*, \\server\share, C:\new\notes, and $a \neq b$.`,
	String.raw`In code: ` + '`' + String.raw`\n\t\u263a` + '`',
	'Unicode: café 😀',
].join('\n');
const payload = { prompts_responses: { prompt_1: markdown } };
const compact = JSON.stringify(payload);
const pretty = JSON.stringify(payload, null, 2);

afterEach(() => {
	document.body.replaceChildren();
});

describe('Interpreter response parsing', () => {
	test.each([
		['compact', compact],
		['pretty', pretty],
		['pretty with CRLF indentation', pretty.replace(/\n/g, '\r\n')],
		['fenced pretty', '```json\n' + pretty + '\n```'],
		['wrapped in prose with braces', 'See {details} below.\n' + pretty + '\nEnd {note}.'],
		['encoded as an outer JSON string', JSON.stringify(pretty)],
		['already decoded', payload],
		['array wrapper', JSON.stringify([payload])],
		['object wrapper', JSON.stringify({ result: payload })],
		['outer JSON string wrapping a fence', JSON.stringify('```json\n' + pretty + '\n```')],
		['fenced answer after an unfinished brace', 'An example starts with {\n```json\n' + pretty + '\n```'],
		['final answer after a thought block', '<think>{"prompts_responses":{"prompt_1":"draft"}} {</think>\n' + pretty],
	])('preserves the exact Markdown for %s responses', (_format, response) => {
		const { promptResponses } = parseLLMResponse(response, prompts);
		const note = document.createElement('textarea');
		note.value = '{{"Write Markdown"}}';
		document.body.appendChild(note);
		replacePromptVariables(prompts, promptResponses);
		expect(note.value).toBe(markdown);
	});

	test('decodes standard JSON escapes once', () => {
		const response = String.raw`{"prompts_responses":{"prompt_1":"A\tB\n\u263a https:\/\/example.com"}}`;
		expect(parseLLMResponse(response, prompts).promptResponses[0].user_response).toBe('A\tB\n☺ https://example.com');
	});

	test('recovers literal line breaks inside a malformed JSON string', () => {
		const response = pretty.replace('# Test\\n', '# Test\n');
		expect(parseLLMResponse(response, prompts).promptResponses[0].user_response).toBe(markdown);
	});

	test('repairs trailing commas outside strings without changing punctuation inside them', () => {
		const response = '{"prompts_responses":{"prompt_1":"keep ,} and ,]",},}';
		expect(parseLLMResponse(response, prompts).promptResponses[0].user_response).toBe('keep ,} and ,]');
	});

	test.each([
		['\r\n', '\n'],
		['\n', '\n'],
		[String.raw`\r\n`, '\n'],
		['\\\r\n', '\\\n'],
	])('normalizes line endings while retaining literal escapes (%j)', (lineEnding, expectedEnding) => {
		const response = '{"prompts_responses":{"prompt_1":"first' + lineEnding + String.raw`second \\r \\n"}}`;
		const expected = 'first' + expectedEnding + String.raw`second \r \n`;
		expect(parseLLMResponse(response, prompts).promptResponses[0].user_response).toBe(expected);
	});

	test('preserves a prompt-populated Windows path in YAML frontmatter', () => {
		const path = String.raw`C:\new\notes`;
		const response = parseLLMResponse({ prompts_responses: { prompt_1: path } }, prompts);
		const input = document.createElement('input');
		input.value = '{{"Write Markdown"}}';
		document.body.appendChild(input);
		replacePromptVariables(prompts, response.promptResponses);
		expect(generateFrontmatter([{ name: 'path', value: input.value }]))
			.toBe('---\npath: ' + JSON.stringify(path) + '\n---\n');
	});

	test('preserves structured and falsy values', () => {
		const values = { prompt_1: { nested: ['value'] }, prompt_2: false, prompt_3: 0 };
		const variables = Object.keys(values).map(key => ({ key, prompt: key }));
		expect(parseLLMResponse(JSON.stringify({ prompts_responses: values }, null, 2), variables)
			.promptResponses.map(response => response.user_response)).toEqual(Object.values(values));
	});

	test.each([
		'{"prompts_responses":{"prompt_1":"truncated',
		'{"prompts_responses":{"prompt_1":"He said "hello", then left."}}',
		'{"prompts_responses":[]}',
		'{"prompt_1":"missing wrapper"}',
	])('reports invalid responses rather than inserting corrupted output', response => {
		expect(() => parseLLMResponse(response, prompts)).toThrow('could not be parsed');
	});
});

describe('Interpreter provider responses', () => {
	const providers = generalSettings.providers;
	let now = 0;

	afterEach(() => {
		generalSettings.providers = providers;
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	test.each([
		['OpenAI compatible', 'https://local.example.test/chat/completions', { choices: [{ message: { content: pretty } }] }],
		['Anthropic', 'https://anthropic.example.test/messages', { content: [{ type: 'thinking' }, { type: 'text', text: pretty }] }],
		['Gemini', 'https://generativelanguage.googleapis.com/v1beta/models', { candidates: [{ content: { parts: [{ thought: true, text: compact.replace('# Test', '# Draft') }, { text: pretty.slice(0, 24) }, { text: pretty.slice(24) }] } }] }],
		['Ollama-compatible proxy', 'https://proxy.example.test/chat/completions', { choices: [{ message: { content: pretty } }] }],
		['Direct JSON', 'https://local.example.test/chat/completions', payload],
		['Ollama', 'https://ollama.example.test/api/chat', { message: { content: pretty } }],
	])('passes formatted %s output through the shared parser', async (name, baseUrl, body) => {
		now += 60_001;
		vi.spyOn(Date, 'now').mockReturnValue(now);
		const fetchResponse = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body)));
		vi.stubGlobal('fetch', fetchResponse);
		generalSettings.providers = [{ id: 'fixture', name, baseUrl, apiKey: '' }];
		const model = { id: 'fixture', providerId: 'fixture', providerModelId: 'model', name: 'Fixture', enabled: true };
		const { promptResponses } = await sendToLLM('', '', prompts, model);
		expect(promptResponses[0].user_response).toBe(markdown);
		if (name === 'OpenAI compatible') {
			const request = JSON.parse(String(fetchResponse.mock.calls[0][1]?.body));
			const system = request.messages.find((message: { role: string }) => message.role === 'system').content;
			expect(JSON.parse(system.slice(system.indexOf('{"prompts_responses"'))).prompts_responses.prompt_2)
				.toBe('- bullet1\n- bullet 2\n- bullet3');
		}
	});
	test('allows retry after an invalid or truncated model response', async () => {
		now += 60_001;
		vi.spyOn(Date, 'now').mockReturnValue(now);
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const fetchResponse = vi.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'invalid' } }] })))
			.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: pretty } }] })))
			.mockResolvedValueOnce(new Response(JSON.stringify(payload)));
		vi.stubGlobal('fetch', fetchResponse);
		generalSettings.providers = [{ id: 'fixture', name: 'OpenAI compatible', baseUrl: 'https://local.example.test', apiKey: '' }];
		const model = { id: 'fixture', providerId: 'fixture', providerModelId: 'model', name: 'Fixture', enabled: true };
		await expect(sendToLLM('', '', prompts, model)).rejects.toThrow('could not be parsed');
		await expect(sendToLLM('', '', prompts, model)).rejects.toThrow('cut off');
		await expect(sendToLLM('', '', prompts, model)).resolves.toMatchObject({ promptResponses: [{ user_response: markdown }] });
	});

});
