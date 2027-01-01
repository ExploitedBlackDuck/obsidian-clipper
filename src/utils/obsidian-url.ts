import browser from './browser-polyfill';

export async function openObsidianUrl(url: string, tabId: number): Promise<void> {
	if (/Chrome\//i.test(navigator.userAgent)) {
		// Use the runtime OS because desktop-site mode can hide Android in the user agent.
		const platform = await browser.runtime.getPlatformInfo();
		if (platform.os === 'android') {
			// Android Chromium needs a new tab to hand the Obsidian URI to the app.
			// Preserve Android's URI handoff without optional desktop tab fields.
			await browser.tabs.create({ url });
			return;
		}
	}

	await browser.tabs.update(tabId, { url });
}
