export function uniqueHighlights(entries) {
  const sorted = [...entries].sort((a, b) =>
    Number(b.level === 'bad') - Number(a.level === 'bad') || b.text.length - a.text.length);
  const result = [];
  for (const entry of sorted) {
    if (!result.some((prior) => prior.text.includes(entry.text))) result.push(entry);
  }
  return result;
}
