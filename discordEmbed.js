// Helpers for Discord embeds. No network here, so tests can use them.

// Border colors of the embeds
const COLORS = {
    success: 0x2ecc71,
    error: 0xe74c3c,
    warning: 0xf39c12,
    info: 0x3498db,
    wishlist: 0xf1c40f,
};

// Discord limits in characters. A message with more gets 400 Bad Request.
const LIMITS = {
    title: 256,
    description: 4096,
    fields: 25,
    fieldName: 256,
    fieldValue: 1024,
    footer: 2048,
    author: 256,
    total: 6000,
};

// Cuts text to max characters and adds "…". Does not split an emoji (surrogate pair).
function truncate(text, max) {
    const s = String(text ?? '');
    if (s.length <= max) return s;
    let cut = s.slice(0, max - 1);
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return `${cut}…`;
}

// Packs lines into fields of at most 1024 characters. Long lists get more fields.
// Returns [] when there are no lines. separator: text between two lines.
function textFields(name, lines, { inline = false, separator = '\n' } = {}) {
    const fields = [];
    let current = '';
    lines.map(line => truncate(String(line).trim(), LIMITS.fieldValue)).filter(Boolean).forEach(line => {
        if (current && current.length + separator.length + line.length > LIMITS.fieldValue) {
            fields.push(current);
            current = line;
        } else {
            current = current ? `${current}${separator}${line}` : line;
        }
    });
    if (current) fields.push(current);
    return fields.map((value, i) => ({ name: i === 0 ? name : `${name} (cont.)`, value, inline }));
}

function textSize(embed) {
    return (embed.title || '').length + (embed.description || '').length
        + (embed.footer?.text || '').length + (embed.author?.name || '').length
        + (embed.fields || []).reduce((sum, f) => sum + f.name.length + f.value.length, 0);
}

const MORE_FIELD = { name: '…', value: 'Message too long. See the web UI for all details.' };

// Makes an embed that Discord accepts. Cuts texts and removes fields over the limits.
function limitEmbed(embed) {
    const out = { ...embed };
    if (out.title) out.title = truncate(out.title, LIMITS.title);
    if (out.description) out.description = truncate(out.description, LIMITS.description);
    if (out.footer) out.footer = { ...out.footer, text: truncate(out.footer.text, LIMITS.footer) };
    if (out.author) out.author = { ...out.author, name: truncate(out.author.name, LIMITS.author) };
    // Discord refuses fields with an empty name or value
    let fields = (out.fields || [])
        .filter(f => f && String(f.name ?? '').trim() && String(f.value ?? '').trim())
        .map(f => ({ ...f, name: truncate(f.name, LIMITS.fieldName), value: truncate(f.value, LIMITS.fieldValue) }));
    if (fields.length > LIMITS.fields) fields = [...fields.slice(0, LIMITS.fields - 1), MORE_FIELD];
    out.fields = fields;

    // Total limit: remove the last fields first, then cut the description
    if (textSize(out) > LIMITS.total && fields.length > 0) {
        fields = fields.filter(f => f !== MORE_FIELD);
        while (fields.length > 0 && textSize({ ...out, fields: [...fields, MORE_FIELD] }) > LIMITS.total) fields.pop();
        out.fields = [...fields, MORE_FIELD];
    }
    const over = textSize(out) - LIMITS.total;
    if (over > 0 && out.description) out.description = truncate(out.description, Math.max(1, out.description.length - over));
    if (out.fields.length === 0) delete out.fields;
    return out;
}

module.exports = { COLORS, LIMITS, truncate, textFields, limitEmbed };
