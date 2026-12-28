// @vitest-environment jsdom
import { expect, test, vi } from 'vitest';
import { flattenShadowDom } from './flatten-shadow-dom';

test('Reader can continue if the shadow DOM helper never loads', async () => {
	vi.useFakeTimers();
	const host = document.createElement('div');
	host.attachShadow({ mode: 'open' });
	document.body.appendChild(host);
	try {
		const setup = flattenShadowDom(document, 3000);
		const script = document.head.querySelector('script');
		expect(script).not.toBeNull();
		await vi.advanceTimersByTimeAsync(3000);
		await setup;
		expect(script?.isConnected).toBe(false);
	} finally {
		host.remove();
		vi.useRealTimers();
	}
});
