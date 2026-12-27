import browser from './browser-polyfill';

export async function openObsidianUrl(url: string, tabId: number): Promise<void> {
	if (/Chrome\//i.test(navigator.userAgent)) {
		// Use the runtime OS because desktop-site mode can hide Android in the user agent.
		const platform = await browser.runtime.getPlatformInfo();
		if (platform.os === 'android') {
			// Android Chromium needs a new tab to hand the Obsidian URI to the app.
			const { windowId } = await browser.tabs.get(tabId);
			await browser.tabs.create({ url, windowId, openerTabId: tabId });
			return;
		}
	}

	await browser.tabs.update(tabId, { url });
}
