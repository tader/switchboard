const MAX_TEXT = 100_000;
const MAX_JSON_BYTES = 20 * 1024 * 1024;

/** Limit only the displayed body; notes remain outside the JSON. */
export function truncateResponseBody(body: string, bytes: number, contentType: string): string {
  if (body.length <= MAX_TEXT) return body;
  const fallback = (summary = '') => `${body.slice(0, MAX_TEXT)}\n… [truncated; ${bytes} bytes in total; narrow the request with filters, field selection or a smaller page size and paginate]${summary ? `\n\n${summary}` : ''}`;
  if (bytes > MAX_JSON_BYTES) return fallback(/json/i.test(contentType) ? 'JSON structure unavailable: body exceeds the 20 MiB parsing limit.' : '');
  let value: unknown;
  try { value = JSON.parse(body); } catch {
    return fallback(/json/i.test(contentType) ? 'JSON structure unavailable: invalid JSON.' : '');
  }
  try {
    const truncated = truncateCollection(value, body);
    if (truncated !== undefined) return truncated;
  } catch { /* Deeply nested JSON may parse but exceed the serializer's stack limit. */ }
  const object = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const summary = `JSON structure: ${type}${Array.isArray(value) ? `; length: ${value.length}` : ''}${object ? `; top-level keys and array lengths: ${Object.entries(object).map(([key, entry]) => `${JSON.stringify(key)}${Array.isArray(entry) ? ` (${entry.length} items)` : ''}`).join(', ').slice(0, 2000)}` : ''}.`;
  return fallback(summary);
}

function truncateCollection(value: unknown, body: string): string | undefined {
  const object = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const arrays = object ? Object.entries(object).filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1])) : [];
  // Select by serialized size: the array consuming the most space is the useful one to cut.
  const largest = arrays.map(([key, items]) => ({ key, items, size: JSON.stringify(items).length })).sort((a, b) => b.size - a.size)[0];
  const items = Array.isArray(value) ? value : largest?.items;
  const arrayPath = object && largest ? `$[${JSON.stringify(largest.key)}]` : '$';
  if (!items?.length) return undefined;
  // Match conventional upstream pretty printing; compact responses stay compact.
  const indent = body.match(/^[\s]*[\[{][ \t]*\r?\n([ \t]+)/)?.[1];
  const stringify = (entry: unknown) => JSON.stringify(entry, null, indent);
  if (stringify([items[0]]).length > MAX_TEXT) return undefined;
  const envelope = { ...object };
  const properties = object ? Object.entries(object).filter(([key]) => key !== largest!.key)
    .map(([key, entry]) => ({ key, size: stringify(entry).length })).sort((a, b) => a.size - b.size) : [];
  const render = (count: number) => stringify(object
    ? { ...envelope, [largest!.key]: items.slice(0, count) }
    : items.slice(0, count));
  // Prefer keeping all metadata, including pagination, even if fewer items fit.
  let omitted = false;
  while (render(1).length > MAX_TEXT && properties.length) {
    delete envelope[properties.pop()!.key];
    omitted = true;
  }
  if (render(1).length > MAX_TEXT) return undefined;
  let low = 1, high = items.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (render(mid).length <= MAX_TEXT) low = mid;
    else high = mid - 1;
  }
  return `${render(low)}\n\nShowing ${low} of ${items.length} items in ${arrayPath}; the response was truncated. Use a smaller page size, filters or field selection, and follow the pagination.${omitted ? ' Some other top-level properties were omitted to fit.' : ''}`;
}
