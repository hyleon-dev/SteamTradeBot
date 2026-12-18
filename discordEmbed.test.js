const { LIMITS, truncate, textFields, limitEmbed } = require('./discordEmbed');

const size = (e) => (e.title || '').length + (e.description || '').length + (e.footer?.text || '').length
    + (e.author?.name || '').length + (e.fields || []).reduce((sum, f) => sum + f.name.length + f.value.length, 0);

test('truncate cuts with "…" and does not split an emoji', () => {
    expect(truncate('abc', 5)).toBe('abc');
    expect(truncate('abcdef', 4)).toBe('abc…');
    // '😀' is 2 chars. A cut in the middle drops it.
    expect(truncate('ab😀cd', 4)).toBe('ab…');
});

test('textFields packs lines into fields of at most 1024 chars', () => {
    expect(textFields('X', [])).toEqual([]);
    expect(textFields('X', ['a', ' ', 'b'])).toEqual([{ name: 'X', value: 'a\nb', inline: false }]);
    const lines = Array.from({ length: 30 }, (_, i) => `${i}`.padEnd(100, '.'));
    const fields = textFields('Reasons', lines);
    expect(fields.length).toBe(3);
    expect(fields[1].name).toBe('Reasons (cont.)');
    fields.forEach(f => expect(f.value.length).toBeLessThanOrEqual(LIMITS.fieldValue));
    expect(fields.map(f => f.value).join('\n')).toBe(lines.join('\n'));
});

test('limitEmbed removes empty fields and keeps small embeds', () => {
    const embed = limitEmbed({ title: 'T', fields: [{ name: 'A', value: '' }, { name: 'B', value: 'x' }] });
    expect(embed).toEqual({ title: 'T', fields: [{ name: 'B', value: 'x' }] });
    expect(limitEmbed({ title: 'T', fields: [] })).toEqual({ title: 'T' });
});

test('limitEmbed keeps the total under 6000 chars', () => {
    const fields = Array.from({ length: 30 }, (_, i) => ({ name: `F${i}`, value: 'v'.repeat(2000) }));
    const embed = limitEmbed({ title: 't'.repeat(300), description: 'd'.repeat(5000), fields });
    expect(embed.title.length).toBe(LIMITS.title);
    expect(embed.description.length).toBeLessThanOrEqual(LIMITS.description);
    expect(embed.fields.length).toBeLessThanOrEqual(LIMITS.fields);
    expect(embed.fields.at(-1).name).toBe('…');
    expect(size(embed)).toBeLessThanOrEqual(LIMITS.total);
});
