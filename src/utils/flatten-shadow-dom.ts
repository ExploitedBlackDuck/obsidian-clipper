import browser from './browser-polyfill';

export function flattenShadowDom(doc: Document, timeoutMs?: number): Promise<void> {
	let found = false;
	const all = doc.querySelectorAll('*');
	for (let i = 0; i < all.length; i++) {
		if (all[i].shadowRoot) {
			found = true;
			break;
		}
	}
	if (!found) return Promise.resolve();

	return new Promise((resolve) => {
		const script = doc.createElement('script');
		script.src = browser.runtime.getURL('flatten-shadow-dom.js');
		const finish = () => {
			clearTimeout(timeout);
			script.remove();
			resolve();
		};
		const timeout = timeoutMs === undefined ? undefined : setTimeout(finish, timeoutMs);
		script.onload = finish;
		script.onerror = finish;
		(doc.head || doc.documentElement).appendChild(script);
	});
}

export function clearShadowStamps(doc: Document): void {
	doc.querySelectorAll('[data-defuddle-shadow]').forEach(el => el.removeAttribute('data-defuddle-shadow'));
}
