import browser from './browser-polyfill';

export function copyTextInDocument(text: string, doc = document): boolean {
	const field = doc.createElement('textarea');
	field.value = text;
	doc.body.appendChild(field);
	try {
		field.select();
		return doc.execCommand('copy');
	} catch {
		return false;
	} finally {
		field.remove();
	}
}

/**
 * Attempts to copy text to clipboard using multiple fallback methods.
 * This is particularly useful in iframe contexts where the standard Clipboard API may be blocked.
 *
 * @param text - The text to copy to clipboard
 * @param tabId - Selected tab for the content script fallback
 * @returns Promise that resolves to true if successful, false otherwise
 */
export async function copyToClipboard(text: string, tabId?: number): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		// Fall through to content script fallback
	}

	try {
		let windowId: number | undefined;
		if (tabId === undefined) {
			try {
				windowId = (await browser.windows.getCurrent()).id;
			} catch {
				// Content contexts can still use the host tab from the message sender.
			}
		}
		const response = await browser.runtime.sendMessage({
			action: 'copy-to-clipboard',
			text,
			tabId,
			windowId
		}) as { success: boolean; error?: string } | undefined;

		if (response && response.success) {
			return true;
		} else {
			console.error('Content script clipboard fallback failed:', response?.error);
			return false;
		}
	} catch (contentScriptError) {
		console.error('All clipboard methods failed:', contentScriptError);
		return false;
	}
}
