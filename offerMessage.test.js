const { COLORS } = require('./discordEmbed');
const { CLOSED_COLOR, DECISION_FIELD, offerEmbed, offerStatus, offerStatusEmbed } = require('./offerMessage');

const card = (name, game = 'Portal') => ({ name, type: `${game} Trading Card`, border: 'cardborder_0', isTradingCard: true });

const sentEmbed = () => offerEmbed({
    steamOffer: { id: '42', itemsToReceive: [1, 2], itemsToGive: [1] },
    tradePartner: { personaname: 'Bob', steamid: '765', avatarmedium: 'https://a/b.jpg' },
    outcome: { color: COLORS.warning, title: '❌ Trade will not be accepted', description: 'Please check manually.' },
    result: { tradeGroups: [{ receive: [card('B1'), card('B2')], give: [card('A')] }], unpaired: { receive: [], give: [card('X')] } },
    reasonLines: ['🔴 Ratio'],
    notes: [],
});

test('offerEmbed has link, partner, counts, trades and reasons', () => {
    const embed = sentEmbed();
    expect(embed.url).toBe('https://steamcommunity.com/tradeoffer/42/');
    expect(embed.author).toEqual({ name: 'Offer from Bob', url: 'https://steamcommunity.com/profiles/765', icon_url: 'https://a/b.jpg' });
    expect(embed.fields.map(f => f.name)).toEqual(['➡️ Bot gets (2)', '⬅️ Bot gives (1)', 'Reasons (1)']);
    // Same line count on both sides. An empty line separates the trades.
    expect(embed.fields[0].value).toBe('B1 (Portal)\nB2 (Portal)\n\n*Not paired:*\n\u200b');
    expect(embed.fields[1].value).toBe('A (Portal)\n\u200b\n\n*Not paired:*\nX (Portal)');
    expect(embed.fields[0].inline && embed.fields[1].inline).toBe(true);
    expect(embed.footer.text).toBe('Offer 42');
});

test('offerStatus tells who closed the offer', () => {
    expect(offerStatus('Active', null)).toBeNull();
    expect(offerStatus('Canceled', null).title).toBe('↩️ Canceled by the partner');
    expect(offerStatus('Declined', { manual_action: 'declined' }).title).toBe('🚫 Declined via web UI');
    expect(offerStatus('Declined', { auto_declined: true }).title).toBe('🚫 Declined automatically');
    expect(offerStatus('Declined', { auto_declined: false }).title).toBe('🚫 Declined in Steam');
    expect(offerStatus('Accepted', { accepted: true }).title).toBe('✅ Trade done');
    expect(offerStatus('Accepted', { accepted: false }).title).toBe('✅ Trade done (accepted in Steam)');
    expect(offerStatus('Accepted', { accepted: false, manual_action: 'accepted' }).title).toBe('✅ Trade done (accepted via web UI)');
    expect(offerStatus('Expired', null).color).toBe(CLOSED_COLOR);
});

test('offerStatusEmbed keeps the content and moves the old decision into a field once', () => {
    // As Discord returns it: extra keys
    const fromDiscord = { ...sentEmbed(), type: 'rich', timestamp: '2026-12-18T10:00:00.000+00:00',
        author: { ...sentEmbed().author, proxy_icon_url: 'https://proxy' } };
    const updated = offerStatusEmbed(fromDiscord, offerStatus('Canceled', null));
    expect(updated.title).toBe('↩️ Canceled by the partner');
    expect(updated.color).toBe(CLOSED_COLOR);
    expect(updated.description).toBeUndefined();
    expect(updated.type).toBeUndefined();
    expect(updated.author.proxy_icon_url).toBeUndefined();
    expect(updated.url).toBe('https://steamcommunity.com/tradeoffer/42/');
    expect(updated.timestamp).toBe(fromDiscord.timestamp);
    expect(updated.fields[0]).toEqual({ name: DECISION_FIELD, value: '❌ Trade will not be accepted\nPlease check manually.' });
    expect(updated.fields).toHaveLength(fromDiscord.fields.length + 1);

    // Second update: decision field is not added again
    const again = offerStatusEmbed(updated, offerStatus('Expired', null));
    expect(again.fields.filter(f => f.name === DECISION_FIELD)).toHaveLength(1);
    expect(again.fields[0].value).toBe('❌ Trade will not be accepted\nPlease check manually.');
});

test('long card lists get more field pairs, each pair in its own row', () => {
    const groups = Array.from({ length: 40 }, (_, i) => ({ receive: [card(`Card ${i}a`, 'Some Long Game Name'), card(`Card ${i}b`, 'Some Long Game Name')], give: [card(`Card ${i}`)] }));
    const embed = offerEmbed({
        steamOffer: { id: '1', itemsToReceive: [], itemsToGive: [] },
        tradePartner: { personaname: 'Bob', steamid: '765' },
        outcome: { color: COLORS.success, title: 'ok' },
        result: { tradeGroups: groups, unpaired: { receive: [], give: [] } },
        reasonLines: [], notes: [],
    });
    expect(embed.fields.length).toBeGreaterThan(2);
    expect(embed.fields[2]).toEqual({ name: '\u200b', value: '\u200b' });
    expect(embed.fields[3].name).toBe('➡️ Bot gets (cont.)');
    embed.fields.forEach(f => expect(f.value.length).toBeLessThanOrEqual(1024));
});

test('offer without cards shows a dash', () => {
    const embed = offerEmbed({
        steamOffer: { id: '1', itemsToReceive: [], itemsToGive: [] },
        tradePartner: { personaname: 'Bob', steamid: '765' },
        outcome: { color: COLORS.success, title: 'ok' },
        result: { tradeGroups: [], unpaired: { receive: [], give: [] } },
        reasonLines: [], notes: [],
    });
    expect(embed.fields.map(f => f.value)).toEqual(['—', '—']);
});

test('card names lose the " (Trading Card)" part', () => {
    const embed = offerEmbed({
        steamOffer: { id: '1', itemsToReceive: [1], itemsToGive: [] },
        tradePartner: { personaname: 'Bob', steamid: '765' },
        outcome: { color: COLORS.success, title: 'ok' },
        result: { tradeGroups: [], unpaired: { receive: [card('Vengeful Spirit (Trading Card)', 'Dota 2')], give: [] } },
        reasonLines: [], notes: [],
    });
    expect(embed.fields[0].value).toBe('Vengeful Spirit (Dota 2)');
});
