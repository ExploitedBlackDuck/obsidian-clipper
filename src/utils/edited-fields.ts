// Remembers the values the user typed into the popup fields, so that filling
// the fields again for the same page does not replace them.
export interface EditedFields {
	page?: string;
	values: Map<string, string | boolean>;
}

export function createEditedFields(): EditedFields {
	return { values: new Map() };
}

// Keep resource-identifying query parameters and hash-based routes intact.
export function getDraftPageKey(tabId: number, url: string, documentTimeOrigin?: number): string {
	let page: URL;
	try {
		page = new URL(url);
	} catch {
		return JSON.stringify([tabId, url, documentTimeOrigin]);
	}
	for (const key of ['screen_view_count', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid']) {
		page.searchParams.delete(key);
	}
	if (!/^#!?\//.test(page.hash)) page.hash = '';
	return JSON.stringify([tabId, page.href, documentTimeOrigin]);
}

// Call before filling the fields. Edits made on another page are dropped.
export function setEditedFieldsPage(editedFields: EditedFields, page: string): void {
	if (editedFields.page !== undefined && editedFields.page !== page) {
		editedFields.values.clear();
	}
	editedFields.page = page;
}

// Returns the value the user typed, or the template value if the field was not edited.
export function keepEditedValue<T extends string | boolean>(editedFields: EditedFields, fieldId: string, templateValue: T): T {
	const editedValue = editedFields.values.get(fieldId);
	return typeof editedValue === typeof templateValue ? editedValue as T : templateValue;
}
