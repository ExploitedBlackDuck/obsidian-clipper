import { generalSettings, saveSettings } from './storage-utils';
import { PromptVariable, Template, ModelConfig, Provider } from '../types/types';
import { compileTemplate } from './template-compiler';
import { applyFilters } from './filters';
import { formatDuration } from './string-utils';
import { adjustNoteNameHeight } from './ui-utils';
import { debugLog } from './debug';
import { getMessage } from './i18n';
import { updateTokenCount } from './token-counter';

const RATE_LIMIT_RESET_TIME = 60000; // 1 minute in milliseconds
let lastRequestTime = 0;

// Store event listeners for cleanup
const eventListeners = new WeakMap<HTMLElement, { [key: string]: EventListener }>();

export async function sendToLLM(promptContext: string, content: string, promptVariables: PromptVariable[], model: ModelConfig): Promise<{ promptResponses: any[] }> {
	debugLog('Interpreter', 'Sending request to LLM...');
	
	// Find the provider for this model
	const provider = generalSettings.providers.find(p => p.id === model.providerId);
	if (!provider) {
		throw new Error(`Provider not found for model ${model.name}`);
	}

	// Only check for API key if the provider requires it
	if (provider.apiKeyRequired && !provider.apiKey) {
		throw new Error(`API key is not set for provider ${provider.name}`);
	}

	const now = Date.now();
	if (now - lastRequestTime < RATE_LIMIT_RESET_TIME) {
		throw new Error(`Rate limit cooldown. Please wait ${Math.ceil((RATE_LIMIT_RESET_TIME - (now - lastRequestTime)) / 1000)} seconds before trying again.`);
	}

	try {
		const systemContent = 
			`You are a helpful assistant. Please respond with one JSON object named \`prompts_responses\` — no explanatory text before or after. Use the keys provided, e.g. \`prompt_1\`, \`prompt_2\`, and fill in the values. Values should be Markdown strings unless otherwise specified. Make your responses concise. For example, your response should look like: {"prompts_responses":{"prompt_1":"tag1, tag2, tag3","prompt_2":"- bullet1\\n- bullet 2\\n- bullet3"}}`;
		
		const promptContent = {	
			prompts: promptVariables.reduce((acc, { key, prompt }) => {
				acc[key] = prompt;
				return acc;
			}, {} as { [key: string]: string })
		};

		let requestUrl: string;
		let requestBody: any;
		let headers: HeadersInit = {
			'Content-Type': 'application/json',
			'Accept': 'application/json',
		};

		if (provider.name.toLowerCase().includes('hugging')) {
			// Replace {model-id} in baseUrl with the actual model ID
			requestUrl = provider.baseUrl.replace('{model-id}', model.providerModelId);
			requestBody = {
				model: model.providerModelId,
				messages: [
					{ role: 'system', content: systemContent },
					{ role: 'user', content: `${promptContext}` },
					{ role: 'user', content: `${JSON.stringify(promptContent)}` }
				],
				max_tokens: 1600,
				stream: false
			};					
			headers = {
				...headers,
				'Authorization': `Bearer ${provider.apiKey}`
			};
		} else if (provider.baseUrl.includes('openai.azure.com')) {
			// Azure routes by deployment in the URL, not by a model field in the body
			requestUrl = provider.baseUrl.replace('{deployment-id}', model.providerModelId);
			requestBody = {
				messages: [
					{ role: 'system', content: systemContent },
					{ role: 'user', content: `${promptContext}` },
					{ role: 'user', content: `${JSON.stringify(promptContent)}` }
				],
				max_completion_tokens: 8000,
				stream: false
			};
			headers = {
				...headers,
				'api-key': provider.apiKey
			};
		} else if (provider.name.toLowerCase().includes('deepseek')) {
			requestUrl = provider.baseUrl;
			requestBody = {
				model: model.providerModelId,
				messages: [
					{ role: 'system', content: systemContent },
					{ role: 'user', content: `${promptContext}` },
					{ role: 'user', content: `${JSON.stringify(promptContent)}` }
				],
				max_tokens: 8000,
				thinking: {
					type: 'disabled'
				},
				stream: false
			};
			headers = {
				...headers,
				'Authorization': `Bearer ${provider.apiKey}`
			};
		} else if (provider.baseUrl.includes('generativelanguage.googleapis.com')) {
			// Use the native Gemini API — Google's OpenAI-compatible endpoint
			// rejects the newer AQ-prefixed API keys
			requestUrl = provider.baseUrl.includes('{model-id}')
				? provider.baseUrl.replace('{model-id}', model.providerModelId)
				: `https://generativelanguage.googleapis.com/v1beta/models/${model.providerModelId}:generateContent`;
			requestBody = {
				systemInstruction: { parts: [{ text: systemContent }] },
				contents: [
					{
						role: 'user',
						parts: [
							{ text: `${promptContext}` },
							{ text: `${JSON.stringify(promptContent)}` }
						]
					}
				],
				generationConfig: {
					maxOutputTokens: 8000,
					responseMimeType: 'application/json'
				}
			};
			headers = {
				...headers,
				'X-goog-api-key': provider.apiKey
			};
		} else if (provider.name.toLowerCase().includes('anthropic')) {
			requestUrl = provider.baseUrl;
			requestBody = {
				model: model.providerModelId,
				max_tokens: 8000,
				messages: [
					{ role: 'user', content: `${promptContext}` },
					{ role: 'user', content: `${JSON.stringify(promptContent)}` }
				],
				system: systemContent
			};
			headers = {
				...headers,
				'x-api-key': provider.apiKey,
				'anthropic-version': '2023-06-01',
				'anthropic-dangerous-direct-browser-access': 'true'
			};
		} else if (provider.name.toLowerCase().includes('perplexity')) {
			requestUrl = provider.baseUrl;
			requestBody = {
				model: model.providerModelId,
				max_tokens: 8000,
				messages: [
					{ role: 'system', content: systemContent },
					{ role: 'user', content: `
						"${promptContext}"
						"${JSON.stringify(promptContent)}"`
					}
				]
			};
			headers = {
				...headers,
				'HTTP-Referer': 'https://obsidian.md/',
				'X-Title': 'Obsidian Web Clipper',
				'Authorization': `Bearer ${provider.apiKey}`
			};
		} else if (provider.name.toLowerCase().includes('ollama')) {
			requestUrl = provider.baseUrl;
			requestBody = {
				model: model.providerModelId,
				messages: [
					{ role: 'system', content: systemContent },
					{ role: 'user', content: `${promptContext}` },
					{ role: 'user', content: `${JSON.stringify(promptContent)}` }
				],
				format: 'json',
				num_ctx: 120000,
				stream: false
			};
		} else {
			// Default request format
			requestUrl = provider.baseUrl;
			requestBody = {
				model: model.providerModelId,
				messages: [
					{ role: 'system', content: systemContent },
					{ role: 'user', content: `${promptContext}` },
					{ role: 'user', content: `${JSON.stringify(promptContent)}` }
				],
				stream: false
			};
			headers = {
				...headers,
				'HTTP-Referer': 'https://obsidian.md/',
				'X-Title': 'Obsidian Web Clipper',
				'Authorization': `Bearer ${provider.apiKey}`
			};
		}

		debugLog('Interpreter', `Sending request to ${provider.name} API:`, requestBody);

		const response = await fetch(requestUrl, {
			method: 'POST',
			headers: headers,
			body: JSON.stringify(requestBody)
		});

		if (!response.ok) {
			const errorText = await response.text();
			console.error(`${provider.name} error response:`, errorText);
			
			// Add specific message for Ollama 403 errors
			if (provider.name.toLowerCase().includes('ollama') && response.status === 403) {
				throw new Error(
					`Ollama cannot process requests originating from a browser extension without setting OLLAMA_ORIGINS. ` +
					`See instructions at https://help.obsidian.md/web-clipper/interpreter`
				);
			}
			
			throw new Error(`${provider.name} error: ${response.statusText} ${errorText}`);
		}

		const responseText = await response.text();
		debugLog('Interpreter', `Raw ${provider.name} response:`, responseText);

		let data;
		try {
			data = JSON.parse(responseText);
		} catch (error) {
			console.error('Error parsing JSON response:', error);
			throw new Error(`Failed to parse response from ${provider.name}`);
		}

		debugLog('Interpreter', `Parsed ${provider.name} response:`, data);


		// Surface truncated responses instead of silently saving incomplete output
		const finishReason = data.stop_reason // Anthropic
			?? data.done_reason // Ollama
			?? data.candidates?.[0]?.finishReason // Gemini
			?? data.choices?.[0]?.finish_reason; // OpenAI-compatible providers
		if (finishReason === 'max_tokens' || finishReason === 'length' || finishReason === 'MAX_TOKENS') {
			throw new Error(`${provider.name} response was cut off because it reached the output token limit. Try shorter prompts or a smaller prompt context.`);
		}

		const geminiParts = data.candidates?.[0]?.content?.parts;
		const geminiText = Array.isArray(geminiParts)
			? geminiParts.filter(part => part.thought !== true).map(part => part.text || '').join('')
			: undefined;
		const anthropicText = Array.isArray(data.content)
			? data.content.filter(block => block.type === 'text').map(block => block.text || '').join('')
			: undefined;
		const llmResponseContent =
			data.choices?.[0]?.message?.content || geminiText || anthropicText || data.message?.content || data;
		debugLog('Interpreter', 'Processed LLM response:', llmResponseContent);

		const result = parseLLMResponse(llmResponseContent, promptVariables);
		lastRequestTime = now;
		return result;
	} catch (error) {
		console.error(`Error sending to ${provider.name} LLM:`, error);
		throw error;
	}
}

function parseJsonResponse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch (error) {
		// Some providers put literal line breaks inside JSON strings. Escape
		// raw controls only inside a complete string, preserving existing escapes.
		const repaired = text.replace(/"(?:\\(?:\r\n|\r(?!\n)|[^\r])|[^"\\])*"|,(?=[ \t\r\n]*[}\]])/g, token => {
			if (token === ',') return '';
			return token.replace(/\\(?:\r\n|\r(?!\n)|[^\r])|[\u0000-\u001f]/g, sequence => {
				if (/^\\[\r\n]/.test(sequence)) return JSON.stringify(sequence.replace(/\r\n?/g, '\n')).slice(1, -1);
				return sequence.length === 1 ? JSON.stringify(sequence).slice(1, -1) : sequence;
			});
		});
		if (repaired === text) throw error;
		return JSON.parse(repaired);
	}
}

function* extractJsonObjects(text: string): Generator<string> {
	let start = 0;
	let depth = 0;
	let inString = false;
	for (let index = 0; index < text.length; index++) {
		const character = text[index];
		if (inString) {
			if (character === '\\') index++;
			else if (character === '"') inString = false;
		} else if (character === '{') {
			if (depth === 0) start = index;
			depth++;
		} else if (depth > 0 && character === '}') {
			depth--;
			if (depth === 0) yield text.slice(start, index + 1);
		} else if (depth > 0 && character === '"') {
			inString = true;
		}
	}
}

function readPromptResponseMap(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, 'prompts_responses')) {
		return undefined;
	}
	const responses = (value as { prompts_responses: unknown }).prompts_responses;
	if (!responses || typeof responses !== 'object' || Array.isArray(responses)) return undefined;
	return responses as Record<string, unknown>;
}

function findWrappedResponseMap(value: unknown): Record<string, unknown> | undefined {
	const direct = readPromptResponseMap(value);
	if (direct || !value || typeof value !== 'object') return direct;

	const children = Array.isArray(value) ? value : Object.values(value);
	const matches = children.map(readPromptResponseMap).filter(map => map !== undefined);
	return matches.length === 1 ? matches[0] : undefined;
}

function readTextResponse(text: string, unwrapString = true): Record<string, unknown> | undefined {
	let source = text.trim();
	while (/^<think>/i.test(source)) {
		const thought = source.match(/^<think>[\s\S]*?<\/think>/i);
		if (!thought) return undefined;
		source = source.slice(thought[0].length).trimStart();
	}

	const readCandidate = (candidate: string) => {
		try {
			const parsed = parseJsonResponse(candidate);
			const responses = unwrapString && typeof parsed === 'string'
				? readTextResponse(parsed, false)
				: findWrappedResponseMap(parsed);
			return { responses };
		} catch (error) {
			debugLog('Interpreter', 'JSON candidate could not be decoded:', error);
			return undefined;
		}
	};

	const direct = readCandidate(source);
	if (direct) return direct.responses;
	for (const fence of source.matchAll(/^[ \t]*(`{3,}|~{3,})[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*?)^[ \t]*\1[ \t]*\r?$/gim)) {
		const responses = readCandidate(fence[2])?.responses;
		if (responses) return responses;
	}
	for (const candidate of extractJsonObjects(source)) {
		const responses = readCandidate(candidate)?.responses;
		if (responses) return responses;
	}
	return undefined;
}

export function parseLLMResponse(responseContent: unknown, promptVariables: PromptVariable[]) {
	const responses = typeof responseContent === 'string'
		? readTextResponse(responseContent)
		: findWrappedResponseMap(responseContent);
	if (!responses) {
		throw new Error('The model returned a response that could not be parsed. It may be incomplete or malformed.');
	}

	const promptResponses = promptVariables.map(variable => {
		const value = Object.prototype.hasOwnProperty.call(responses, variable.key) ? responses[variable.key] : undefined;
		return {
			key: variable.key,
			prompt: variable.prompt,
			user_response: typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : value ?? '',
		};
	});
	debugLog('Interpreter', 'Successfully mapped prompt responses:', promptResponses);
	return { promptResponses };
}

export function collectPromptVariables(template: Template | null): PromptVariable[] {
	const promptMap = new Map<string, PromptVariable>();
	const promptRegex = /{{(?:prompt:)?"([\s\S]*?)"(\|.*?)?}}/g;
	let match;

	function addPrompt(prompt: string, filters: string) {
		if (!promptMap.has(prompt)) {
			const key = `prompt_${promptMap.size + 1}`;
			promptMap.set(prompt, { key, prompt, filters });
		}
	}

	if (template?.noteContentFormat) {
		while ((match = promptRegex.exec(template.noteContentFormat)) !== null) {
			addPrompt(match[1], match[2] || '');
		}
	}

	if (template?.properties) {
		for (const property of template.properties) {
			let propertyValue = property.value;
			while ((match = promptRegex.exec(propertyValue)) !== null) {
				addPrompt(match[1], match[2] || '');
			}
		}
	}

	const allInputs = document.querySelectorAll('input, textarea');
	allInputs.forEach((input) => {
		if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
			let inputValue = input.value;
			while ((match = promptRegex.exec(inputValue)) !== null) {
				addPrompt(match[1], match[2] || '');
			}
		}
	});

	return Array.from(promptMap.values());
}

export async function initializeInterpreter(template: Template, variables: { [key: string]: string }, tabId: number, currentUrl: string) {
	const interpreterContainer = document.getElementById('interpreter');
	const interpretBtn = document.getElementById('interpret-btn');
	const promptContextTextarea = document.getElementById('prompt-context') as HTMLTextAreaElement;
	const modelSelect = document.getElementById('model-select') as HTMLSelectElement;

	function removeOldListeners(element: HTMLElement, eventType: string) {
		const listeners = eventListeners.get(element);
		if (listeners && listeners[eventType]) {
			element.removeEventListener(eventType, listeners[eventType]);
		}
	}

	function storeListener(element: HTMLElement, eventType: string, listener: EventListener) {
		let listeners = eventListeners.get(element);
		if (!listeners) {
			listeners = {};
			eventListeners.set(element, listeners);
		}
		removeOldListeners(element, eventType);
		listeners[eventType] = listener;
		element.addEventListener(eventType, listener);
	}

	const promptVariables = collectPromptVariables(template);

	// Hide interpreter if it's disabled or there are no prompt variables
	if (!generalSettings.interpreterEnabled || promptVariables.length === 0) {
		if (interpreterContainer) interpreterContainer.style.display = 'none';
		if (interpretBtn) interpretBtn.style.display = 'none';
		return;
	}

	if (interpreterContainer) interpreterContainer.style.display = 'flex';
	if (interpretBtn) interpretBtn.style.display = 'inline-block';
	
	if (promptContextTextarea) {
		const tokenCounter = document.getElementById('token-counter');
		
		const inputListener = () => {
			template.context = promptContextTextarea.value;
			if (tokenCounter) {
				updateTokenCount(promptContextTextarea.value, tokenCounter);
			}
		};
		
		storeListener(promptContextTextarea, 'input', inputListener);

		let promptToDisplay =
			template.context
			|| generalSettings.defaultPromptContext
			|| '{{fullHtml|remove_html:("#navbar,.footer,#footer,header,footer,style,script")|strip_tags:("script,h1,h2,h3,h4,h5,h6,meta,a,ol,ul,li,p,em,strong,i,b,s,strike,u,sup,sub,img,video,audio,math,table,cite,td,th,tr,caption")|strip_attr:("alt,src,href,id,content,property,name,datetime,title")}}';
		promptToDisplay = await compileTemplate(tabId, promptToDisplay, variables, currentUrl);
		promptContextTextarea.value = promptToDisplay;
		
		// Initial token count
		if (tokenCounter) {
			updateTokenCount(promptContextTextarea.value, tokenCounter);
		}
	}

	if (template) {
		// Only add click listener if auto-run is disabled
		if (interpretBtn && !generalSettings.interpreterAutoRun) {
			const clickListener = async () => {
				const selectedModelId = modelSelect.value;
				const modelConfig = generalSettings.models.find(m => m.id === selectedModelId);
				if (!modelConfig) {
					throw new Error(`Model configuration not found for ${selectedModelId}`);
				}
				await handleInterpreterUI(template, variables, tabId, currentUrl, modelConfig);
			};
			storeListener(interpretBtn, 'click', clickListener);
		}

		if (modelSelect) {
			const changeListener = async () => {
				generalSettings.interpreterModel = modelSelect.value;
				await saveSettings();
			};
			storeListener(modelSelect, 'change', changeListener);

			modelSelect.style.display = 'inline-block';

			// Only repopulate if the skeleton hasn't already done it
			if (modelSelect.options.length === 0) {
				const enabledModels = generalSettings.models.filter(model => model.enabled);
				modelSelect.textContent = '';
				enabledModels.forEach(model => {
					const option = document.createElement('option');
					option.value = model.id;
					option.textContent = model.name;
					modelSelect.appendChild(option);
				});
				modelSelect.value = generalSettings.interpreterModel || (enabledModels[0]?.id ?? '');
			}

			// Validate that the selected model is still enabled
			const enabledModels = generalSettings.models.filter(model => model.enabled);
			const lastSelectedModel = enabledModels.find(model => model.id === generalSettings.interpreterModel);

			if (!lastSelectedModel && enabledModels.length > 0) {
				generalSettings.interpreterModel = enabledModels[0].id;
				await saveSettings();
				modelSelect.value = generalSettings.interpreterModel;
			}
		}
	}
}

export async function handleInterpreterUI(
	template: Template,
	variables: { [key: string]: string },
	tabId: number,
	currentUrl: string,
	modelConfig: ModelConfig
): Promise<void> {
	const interpreterContainer = document.getElementById('interpreter');
	const interpretBtn = document.getElementById('interpret-btn') as HTMLButtonElement;
	const interpreterErrorMessage = document.getElementById('interpreter-error') as HTMLDivElement;
	const responseTimer = document.getElementById('interpreter-timer') as HTMLSpanElement;
	const clipButton = document.getElementById('clip-btn') as HTMLButtonElement;
	const moreButton = document.getElementById('more-btn') as HTMLButtonElement;
	const promptContextTextarea = document.getElementById('prompt-context') as HTMLTextAreaElement;

	try {
		// Hide any previous error message
		interpreterErrorMessage.style.display = 'none';
		interpreterErrorMessage.textContent = '';

		// Remove any previous done or error classes
		interpreterContainer?.classList.remove('done', 'error');

		// Find the provider for this model
		const provider = generalSettings.providers.find(p => p.id === modelConfig.providerId);
		if (!provider) {
			throw new Error(`Provider not found for model ${modelConfig.name}`);
		}

		// Only check for API key if the provider requires it
		if (provider.apiKeyRequired && !provider.apiKey) {
			throw new Error(`API key is not set for provider ${provider.name}`);
		}

		const promptVariables = collectPromptVariables(template);

		if (promptVariables.length === 0) {
			throw new Error('No prompt variables found. Please add at least one prompt variable to your template.');
		}

		const contextToUse = promptContextTextarea.value;
		const contentToProcess = variables.content || '';

		// Start the timer
		const startTime = performance.now();
		let timerInterval: number;

		// Change button text and add class
		interpretBtn.textContent = getMessage('thinking');
		interpretBtn.classList.add('processing');

		// Disable the clip button
		clipButton.disabled = true;
		moreButton.disabled = true;

		// Show and update the timer
		responseTimer.style.display = 'inline';
		responseTimer.textContent = '0ms';

		// Update the timer text with elapsed time
		timerInterval = window.setInterval(() => {
			const elapsedTime = performance.now() - startTime;
			responseTimer.textContent = formatDuration(elapsedTime);
		}, 10);

		const { promptResponses } = await sendToLLM(contextToUse, contentToProcess, promptVariables, modelConfig);
		debugLog('Interpreter', 'LLM response:', { promptResponses });

		// Stop the timer and update UI
		clearInterval(timerInterval);
		const endTime = performance.now();
		const totalTime = endTime - startTime;
		responseTimer.textContent = formatDuration(totalTime);

		// Update button state
		interpretBtn.textContent = getMessage('done').toLowerCase();
		interpretBtn.classList.remove('processing');
		interpretBtn.classList.add('done');
		interpretBtn.disabled = true;

		// Add done class to container
		interpreterContainer?.classList.add('done');
		
		// Update fields with responses
		replacePromptVariables(promptVariables, promptResponses);

		// Update fields with details of the model that was used
		replaceModelVariables(modelConfig, provider);

		// Re-enable clip button
		clipButton.disabled = false;
		moreButton.disabled = false;

		// Adjust height for noteNameField after content is replaced
		const noteNameField = document.getElementById('note-name-field') as HTMLTextAreaElement | null;
		if (noteNameField instanceof HTMLTextAreaElement) {
			adjustNoteNameHeight(noteNameField);
		}

	} catch (error) {
		console.error('Error processing LLM:', error);
		
		// Revert button text and remove class in case of error
		interpretBtn.textContent = getMessage('error');
		interpretBtn.classList.remove('processing');
		interpretBtn.classList.add('error');
		interpretBtn.disabled = true;

		// Add error class to interpreter container
		interpreterContainer?.classList.add('error');

		// Hide the timer
		responseTimer.style.display = 'none';

		// Display the error message
		interpreterErrorMessage.textContent = error instanceof Error ? error.message : 'An unknown error occurred while processing the interpreter request.';
		interpreterErrorMessage.style.display = 'block';

		// Re-enable the clip button
		clipButton.disabled = false;
		moreButton.disabled = false;

		if (error instanceof Error) {
			throw new Error(`${error.message}`);
		} else {
			throw new Error('An unknown error occurred while processing the interpreter request.');
		}
	}
}

// Replace model variables ({{model}}, {{modelId}}, {{modelProvider}}) with
// details of the model used to interpret the page
export function replaceModelVariables(modelConfig: ModelConfig, provider: Provider) {
	const modelValues: { [key: string]: string } = {
		model: modelConfig.name,
		modelId: modelConfig.providerModelId,
		modelProvider: provider.name
	};

	const allInputs = document.querySelectorAll('input, textarea');
	allInputs.forEach((input) => {
		if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
			input.value = input.value.replace(/{{(modelProvider|modelId|model)(\|[\s\S]*?)?}}/g, (match, name, filters) => {
				let value = modelValues[name];
				if (filters) {
					value = applyFilters(value, filters.slice(1));
				}
				return value;
			});
		}
	});
}

// Similar to replaceVariables, but happens after the LLM response is received
export function replacePromptVariables(promptVariables: PromptVariable[], promptResponses: any[]) {
	const allInputs = document.querySelectorAll('input, textarea');
	allInputs.forEach((input) => {
		if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
			input.value = input.value.replace(/{{(?:prompt:)?"([\s\S]*?)"(\|[\s\S]*?)?}}/g, (match, promptText, filters) => {
				const variable = promptVariables.find(v => v.prompt === promptText);
				if (!variable) return match;

				const response = promptResponses.find(r => r.key === variable.key);
				if (response && response.user_response !== undefined) {
					let value = response.user_response;
					
					// Handle array or object responses
					if (typeof value === 'object') {
						try {
							value = JSON.stringify(value, null, 2);
						} catch (error) {
							console.error('Error stringifying object:', error);
							value = String(value);
						}
					}

					if (filters) {
						value = applyFilters(value, filters.slice(1));
					}
					
					return value;
				}
				return match; // Return original if no match found
			});
		}
	});
}