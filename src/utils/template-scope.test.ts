import { expect, test, vi } from 'vitest';
import { compileTemplate, TemplateLimitError } from './template-compiler';

test('a loop alias does not pull an unused large page variable into the render budget', async () => {
	const variables = {
		'{{fullHtml}}': 'x'.repeat(5_000_001),
		'{{items}}': ['Synthetic item'],
	};
	await expect(compileTemplate(0,
		'{% for fullHtml in items %}{{fullHtml}}{% endfor %}',
		variables, 'https://example.test/watch',
	)).resolves.toBe('Synthetic item');
});

test('nested loop bindings, indexes and loop metadata do not include oversized globals', async () => {
	const huge = 'x'.repeat(5_000_001);
	const variables = {
		'{{row}}': huge, '{{item}}': huge, '{{item.title}}': huge, '{{item_index}}': huge, '{{loop}}': huge,
		'{{rows}}': [{ entries: [{ title: 'Synthetic' }] }],
	};
	await expect(compileTemplate(0,
		'{% for row in rows %}{% for item in row.entries %}{{item.title}}:{{item_index}}:{{loop.index}}{% endfor %}{% endfor %}',
		variables, 'https://example.test/watch',
	)).resolves.toBe('Synthetic:0:1');
});

test.each([
	'{% for fullHtml in fullHtml %}{{fullHtml}}{% endfor %}',
	'{% for fullHtml in items %}{{fullHtml}}{% endfor %}{{fullHtml}}',
])('still enforces limits for an alias name used outside its body: %s', async template => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		await expect(compileTemplate(0, template, {
			'{{fullHtml}}': 'x'.repeat(5_000_001), '{{items}}': ['Synthetic'],
		}, 'https://example.test/watch', undefined, undefined, { throwOnLimit: true })).rejects.toBeInstanceOf(TemplateLimitError);
	} finally {
		log.mockRestore();
	}
});

test('a local assignment also shadows an oversized page variable', async () => {
	await expect(compileTemplate(0,
		'{% set fullHtml = "Synthetic local" %}{{fullHtml}}',
		{ '{{fullHtml}}': 'x'.repeat(5_000_001) }, 'https://example.test/watch',
	)).resolves.toBe('Synthetic local');
});

test('exports globals outside a loop while using the local value inside it', async () => {
	await expect(compileTemplate(0,
		'{{fullHtml}}: {% for fullHtml in items %}{{fullHtml}}{% endfor %}',
		{ '{{fullHtml}}': 'Page global', '{{items}}': ['Loop local'] }, 'https://example.test/watch',
	)).resolves.toBe('Page global: Loop local');
});
