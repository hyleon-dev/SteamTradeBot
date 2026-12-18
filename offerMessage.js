// Discord embed of an offer and its update when the offer state changes. No I/O.
const { COLORS, LIMITS, truncate, textFields } = require('./discordEmbed');
const { cardLabel } = require('./utils');

// Color for offers that closed without a trade
const CLOSED_COLOR = 0x95a5a6;
// Field with the decision of the bot. An update keeps it, so the old decision stays visible.
const DECISION_FIELD = '🤖 Bot decision';
// Invisible text. Discord removes empty lines at the end and refuses empty fields.
const BLANK = '\u200b';

// One block of the two card columns. Both sides get the same line count,
// so the cards of one trade stand next to each other.
function cardBlock(receive, give, header = null) {
    const left = receive.map(cardLabel);
    const right = give.map(cardLabel);
    const lines = Math.max(left.length, right.length);
    while (left.length < lines) left.push(BLANK);
    while (right.length < lines) right.push(BLANK);
    if (header) {
        left.unshift(header);
        right.unshift(header);
    }
    return { left: truncate(left.join('\n'), LIMITS.fieldValue), right: truncate(right.join('\n'), LIMITS.fieldValue) };
}

// Two inline fields: cards the bot gets (left) and gives (right).
// An empty line separates the trades. Long lists get more field pairs.
// groups, unpaired: from validateOffer.
function cardFields(groups, unpaired, receiveCount, giveCount) {
    const blocks = groups.map(g => cardBlock(g.receive, g.give));
    if (unpaired.receive.length > 0 || unpaired.give.length > 0) {
        // Header only when there are trades. Else all cards are unpaired.
        blocks.push(cardBlock(unpaired.receive, unpaired.give, blocks.length > 0 ? '*Not paired:*' : null));
    }
    // Pack blocks into chunks of at most 1024 chars per side
    const chunks = [];
    blocks.forEach(block => {
        const last = chunks[chunks.length - 1];
        const fits = last && last.left.length + 2 + block.left.length <= LIMITS.fieldValue
            && last.right.length + 2 + block.right.length <= LIMITS.fieldValue;
        if (fits) {
            last.left += `\n\n${block.left}`;
            last.right += `\n\n${block.right}`;
        } else {
            chunks.push({ ...block });
        }
    });
    if (chunks.length === 0) chunks.push({ left: '—', right: '—' });

    const fields = [];
    chunks.forEach((chunk, i) => {
        // Non-inline spacer: the next pair starts a new row. Else Discord puts 3 fields in one row.
        if (i > 0) fields.push({ name: BLANK, value: BLANK });
        fields.push({ name: i === 0 ? `➡️ Bot gets (${receiveCount})` : '➡️ Bot gets (cont.)', value: chunk.left || '—', inline: true });
        fields.push({ name: i === 0 ? `⬅️ Bot gives (${giveCount})` : '⬅️ Bot gives (cont.)', value: chunk.right || '—', inline: true });
    });
    return fields;
}

// Embed for a checked offer. outcome: { color, title, description? }.
// tradePartner: Steam player summary (personaname, steamid, profileurl, avatarmedium).
// result: from validateOffer. reasonLines, notes: text lines.
function offerEmbed({ steamOffer, tradePartner, outcome, result, reasonLines, notes }) {
    const profileUrl = tradePartner.profileurl || `https://steamcommunity.com/profiles/${tradePartner.steamid}`;
    return {
        ...outcome,
        url: `https://steamcommunity.com/tradeoffer/${steamOffer.id}/`,
        author: {
            name: `Offer from ${tradePartner.personaname}`,
            url: profileUrl,
            // Missing when the user could not be loaded
            ...(tradePartner.avatarmedium ? { icon_url: tradePartner.avatarmedium } : {}),
        },
        fields: [
            ...cardFields(result.tradeGroups, result.unpaired, steamOffer.itemsToReceive.length, steamOffer.itemsToGive.length),
            ...textFields(`Reasons (${reasonLines.length})`, reasonLines),
            ...textFields('Notes', notes),
        ],
        footer: { text: `Offer ${steamOffer.id}` },
    };
}

// New status of the message for a final offer state. null: no update (e.g. offer still active).
// stateName: key of ETradeOfferState, e.g. 'Canceled'. trade: row from db.getTrade, or null.
// Canceled = the partner took the offer back. Declined = the bot side declined it.
function offerStatus(stateName, trade) {
    switch (stateName) {
        case 'Accepted':
            if (trade?.manual_action === 'accepted') return { color: COLORS.success, title: '✅ Trade done (accepted via web UI)' };
            if (trade && !trade.accepted) return { color: COLORS.success, title: '✅ Trade done (accepted in Steam)' };
            return { color: COLORS.success, title: '✅ Trade done' };
        case 'InEscrow':
            return { color: COLORS.success, title: '⏳ Trade accepted, waiting for the trade hold' };
        case 'Declined':
            if (trade?.manual_action === 'declined') return { color: CLOSED_COLOR, title: '🚫 Declined via web UI' };
            if (trade?.auto_declined) return { color: CLOSED_COLOR, title: '🚫 Declined automatically' };
            return { color: CLOSED_COLOR, title: '🚫 Declined in Steam' };
        case 'Canceled':
            return { color: CLOSED_COLOR, title: '↩️ Canceled by the partner' };
        case 'CanceledBySecondFactor':
            return { color: CLOSED_COLOR, title: '↩️ Canceled (mobile confirmation)' };
        case 'Countered':
            return { color: CLOSED_COLOR, title: '🔁 Partner sent a counter offer' };
        case 'Expired':
            return { color: CLOSED_COLOR, title: '⌛ Offer expired' };
        case 'InvalidItems':
            return { color: CLOSED_COLOR, title: '⚠️ Items are no longer available' };
        case 'Invalid':
            return { color: CLOSED_COLOR, title: '⚠️ Offer is no longer valid' };
        default:
            return null;
    }
}

// Embed with the new status. embed: the embed as Discord returns it (with extra keys like proxy URLs).
// The old title and description move into the field DECISION_FIELD, once.
function offerStatusEmbed(embed, status) {
    const fields = (embed.fields || []).map(({ name, value, inline }) => ({ name, value, ...(inline ? { inline } : {}) }));
    if (!fields.some(f => f.name === DECISION_FIELD)) {
        const decision = [embed.title, embed.description].filter(Boolean).join('\n');
        if (decision) fields.unshift({ name: DECISION_FIELD, value: decision });
    }
    const author = embed.author
        ? { name: embed.author.name, ...(embed.author.url ? { url: embed.author.url } : {}), ...(embed.author.icon_url ? { icon_url: embed.author.icon_url } : {}) }
        : null;
    return {
        title: status.title,
        color: status.color,
        ...(embed.url ? { url: embed.url } : {}),
        ...(author ? { author } : {}),
        fields,
        ...(embed.footer?.text ? { footer: { text: embed.footer.text } } : {}),
        ...(embed.timestamp ? { timestamp: embed.timestamp } : {}),
    };
}

module.exports = { CLOSED_COLOR, DECISION_FIELD, offerEmbed, offerStatus, offerStatusEmbed };
