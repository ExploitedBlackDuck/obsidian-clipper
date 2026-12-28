import { Reader } from './utils/reader';
import browser from './utils/browser-polyfill';

type ReaderListener = (request: any, sender: browser.Runtime.MessageSender, sendResponse: (response?: any) => void) => true | undefined;

const readerWindow = window as Window & { obsidianReaderListener?: ReaderListener };
const messages = browser.runtime.onMessage;

// The isolated window can outlive its message listener on Safari.
if (!readerWindow.obsidianReaderListener || !messages.hasListener(readerWindow.obsidianReaderListener)) {
	const listener: ReaderListener = (request, _sender, sendResponse) => {
		if (request.action === "toggleReaderMode") {
			// When deactivating, respond before restore triggers a page reload
			if (document.documentElement.classList.contains('obsidian-reader-active')) {
				sendResponse({ success: true, isActive: false });
				Reader.toggle(document);
				return;
			}
			(async () => {
				try {
					const isActive = await Reader.toggle(document);
					document.documentElement.classList.toggle('obsidian-reader-active', isActive);
					browser.runtime.sendMessage({ action: "readerModeChanged", isActive });
					sendResponse({ success: true, isActive });
				} catch (error: unknown) {
					console.error('Error toggling reader mode:', error);
					sendResponse({ success: false, error: error instanceof Error ? error.message : 'Unknown error' });
				}
			})();
			return true;
		}
	};
	messages.addListener(listener);
	readerWindow.obsidianReaderListener = listener;
}
