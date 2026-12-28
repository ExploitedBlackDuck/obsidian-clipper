import { Reader } from './utils/reader';
import browser from './utils/browser-polyfill';

type ReaderListener = (request: any, sender: browser.Runtime.MessageSender, sendResponse: (response?: any) => void) => true | undefined;

const readerWindow = window as Window & { obsidianReaderListener?: ReaderListener; obsidianReaderGeneration?: number };
const messages = browser.runtime.onMessage;

// The isolated window can outlive its message listener on Safari.
{
	const generation = (readerWindow.obsidianReaderGeneration ?? 0) + 1;
	readerWindow.obsidianReaderGeneration = generation;
	const previousListener = readerWindow.obsidianReaderListener;
	if (previousListener) messages.removeListener(previousListener);
	const listener: ReaderListener = (request, _sender, sendResponse) => {
		if (generation === readerWindow.obsidianReaderGeneration && request.action === "toggleReaderMode") {
			// When deactivating, respond before restore triggers a page reload
			if (document.documentElement.classList.contains('obsidian-reader-active')) {
				sendResponse({ success: true, isActive: false });
				void Reader.restore(document).catch(error => console.error('Error restoring page from Reader:', error));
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
					sendResponse({ success: false, isActive: document.documentElement.classList.contains('obsidian-reader-active'), error: error instanceof Error ? error.message : 'Unknown error' });
				}
			})();
			return true;
		}
	};
	messages.addListener(listener);
	readerWindow.obsidianReaderListener = listener;
}
