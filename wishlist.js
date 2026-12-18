// Wishlist logic. Pure functions, no Steam or DB access.
//
// A wishlist set is a game (app ID) as normal or foil set with a goal level, e.g. 5 for badge level 5.
// target = goal level - badge level on the main account: the count of sets still wanted.
// Per card:
//   main  = copies on the main account (from the import on its badge page)
//   other = copies on other accounts (entered by hand)
//   need  = target - main - other (at least 0). The bot must collect this count.
//   bot   = copies in the bot inventory
//   remaining = need - bot (at least 0). This count is still missing.
//   extra = bot - need (at least 0). The bot has these copies more than the wishlist needs.
// Cards are matched by app ID, type (normal/foil) and card name without suffix (see market.baseCardName).
const { baseCardName, multibuyUrl } = require('./market');
const { COLORS, textFields } = require('./discordEmbed');

const FOIL_BORDER = 'cardborder_1';
const MAX_LEVEL = { normal: 5, foil: 1 };

function maxTarget(foil) {
    return foil ? MAX_LEVEL.foil : MAX_LEVEL.normal;
}

function cardKey(appId, foil, name) {
    return `${appId}_${foil ? 1 : 0}_${baseCardName(name)}`;
}

// Key of a mapped trade item (utils.mapSteamItem).
function itemKey(item) {
    return cardKey(item.appId, item.border === FOIL_BORDER, item.name);
}

function cardNeed(target, card) {
    return Math.max(0, target - (card.main_count || 0) - (card.other_count || 0));
}

// sets: from wishlistStore.listSets(). Returns Map key -> { need, appId, foil, game, name, target, hash, image_url }.
function buildNeeds(sets) {
    const needs = new Map();
    sets.forEach(set => set.cards.forEach(card => {
        needs.set(cardKey(set.app_id, set.foil, card.name), {
            need: cardNeed(set.target, card),
            appId: set.app_id,
            foil: !!set.foil,
            game: set.game,
            name: card.name,
            target: set.target,
            main: card.main_count || 0,
            other: card.other_count || 0,
            hash: card.market_hash_name,
            image_url: card.image_url,
        });
    }));
    return needs;
}

// Mapped trade items -> Map key -> count. Only trading cards.
function countByKey(items) {
    const counts = new Map();
    items.forEach(item => {
        if (!item.isTradingCard) return;
        const key = itemKey(item);
        counts.set(key, (counts.get(key) || 0) + 1);
    });
    return counts;
}

// Map key -> remaining count (need - bot, at least 0).
// botCounts: Map key -> count. null = inventory unknown, then remaining = need.
function remainingByKey(needs, botCounts) {
    const remaining = new Map();
    needs.forEach((entry, key) => {
        remaining.set(key, Math.max(0, entry.need - (botCounts ? botCounts.get(key) || 0 : 0)));
    });
    return remaining;
}

// Protection: cards the bot would give below the count the wishlist needs.
// The bot may give a card only if it keeps at least min(owned, need) copies after the trade.
// So a trade never lowers the count of a needed card. Same-set swaps count too.
// ownedCounts: Map market_hash_name -> count (bot inventory, reservations applied). null = not loaded.
// Returns [{ item, owned, given, received, need }]. null = check not possible.
function findWishlistLosses(itemsToGive, itemsToReceive, needs, ownedCounts) {
    const protectedGive = itemsToGive.filter(item => item.isTradingCard && (needs.get(itemKey(item))?.need || 0) > 0);
    if (protectedGive.length === 0) return [];
    if (!ownedCounts) return null;
    const byHash = new Map();
    protectedGive.forEach(item => {
        const entry = byHash.get(item.market_hash_name) || { item, given: 0 };
        entry.given++;
        byHash.set(item.market_hash_name, entry);
    });
    const losses = [];
    byHash.forEach(({ item, given }, hash) => {
        const owned = ownedCounts.get(hash) || 0;
        const received = itemsToReceive.filter(i => i.market_hash_name === hash).length;
        const need = needs.get(itemKey(item)).need;
        if (owned - given + received < Math.min(owned, need)) {
            losses.push({ item, owned, given, received, need });
        }
    });
    return losses;
}

// Received cards the wishlist still needs.
// remaining: Map key -> remaining count. Returns [{ key, entry, count }] with count <= remaining.
function neededCardsReceived(itemsToReceive, needs, remaining) {
    const counts = countByKey(itemsToReceive);
    const result = [];
    counts.forEach((count, key) => {
        const entry = needs.get(key);
        const left = remaining.get(key) || 0;
        if (entry && left > 0) result.push({ key, entry, count: Math.min(count, left) });
    });
    return result;
}

// Hints when the set rules stop the bot from collecting this set. setRules: from setRules.buildSetRules.
function ruleHints(appId, setRules) {
    const allowed = setRules.allowed(appId);
    if (!allowed.swap && !allowed.get) {
        return [{ code: 'never_get', text: 'The set rules block this game (never get or blocked). The bot never gets these cards in trades.' }];
    }
    if (!allowed.get) {
        return [{ code: 'swap_only', text: 'The bot gets these cards only in same-set swaps. Its count of these cards does not grow by trades.' }];
    }
    return [];
}

// Cost of the cheapest count copies. sellOrders: [[price, count], ...] cheapest first.
// Returns { cost, copies }. copies < count: the market has fewer copies, cost is for these copies.
function orderBookCost(sellOrders, count) {
    let cost = 0;
    let copies = 0;
    for (const [price, available] of sellOrders) {
        if (copies >= count) break;
        const take = Math.min(available, count - copies);
        cost += take * price;
        copies += take;
    }
    return { cost, copies };
}

// Cost of the remaining copies of one card.
// With an order book the cost is exact. Without, it is remaining × lowest price: a lower limit,
// because the next copies can cost more. For 1 copy the lowest price is exact.
// Returns { cost, exact, short }. cost null = no price. short: copies the market does not have.
function cardCost(remaining, price) {
    if (remaining === 0) return { cost: 0, exact: true, short: 0 };
    if (price && Array.isArray(price.sell_orders)) {
        // The stored order book has at least ORDER_BOOK_MAX_COPIES copies, or all copies of the market.
        const { cost, copies } = orderBookCost(price.sell_orders, remaining);
        const short = remaining - copies;
        return { cost: copies > 0 ? cost : null, exact: short === 0, short };
    }
    if (!price || price.lowest == null) return { cost: null, exact: false, short: 0 };
    return { cost: remaining * price.lowest, exact: remaining === 1, short: 0 };
}

// View of all wishlist sets for the web UI.
// sets: from wishlistStore.listSets(). botCounts: Map key -> count, null = inventory unknown.
// prices: Map market_hash_name -> { lowest, sell_orders, listings, updated_at }. Prices in hundredths.
function buildView(sets, { botCounts, prices, setRules }) {
    const viewSets = sets.map(set => {
        const foil = !!set.foil;
        const cards = set.cards.map(card => {
            const key = cardKey(set.app_id, foil, card.name);
            const bot = botCounts ? botCounts.get(key) || 0 : null;
            const need = cardNeed(set.target, card);
            const remaining = Math.max(0, need - (bot || 0));
            const price = prices.get(card.market_hash_name) || null;
            const lowest = price ? price.lowest : null;
            const { cost, exact, short } = cardCost(remaining, price);
            return {
                name: card.name,
                market_hash_name: card.market_hash_name,
                hash_verified: !!card.hash_verified,
                image_url: card.image_url,
                bot,
                main: card.main_count || 0,
                other: card.other_count || 0,
                need,
                remaining,
                extra: bot == null ? null : Math.max(0, bot - need),
                price: lowest,
                price_at: price ? price.updated_at : null,
                cost,
                costExact: exact,
                short,
            };
        });
        const remainingCards = cards.reduce((sum, c) => sum + c.remaining, 0);
        const have = cards.reduce((sum, c) => sum + Math.min(set.target, (c.bot || 0) + c.main + c.other), 0);
        const toBuy = cards.filter(c => c.remaining > 0);
        const extraCards = cards.filter(c => c.extra > 0);
        const alarmPrice = set.alarm_price ?? null;
        return {
            appId: set.app_id,
            foil,
            game: set.game,
            target: set.target,
            maxTarget: maxTarget(foil),
            goalLevel: goalLevelOf(set, set.main_level),
            mainLevel: set.main_level ?? null,
            mainImportedAt: set.main_imported_at || null,
            createdAt: set.created_at,
            cards,
            have,
            total: set.target * cards.length,
            remainingCards,
            complete: remainingCards === 0,
            // Price of 1 full set: sum of the lowest prices. Missing prices are counted in missingPrices.
            setPrice: cards.reduce((sum, c) => sum + (c.price || 0), 0),
            setPriceMissing: cards.filter(c => c.price == null).length,
            cost: toBuy.reduce((sum, c) => sum + (c.cost || 0), 0),
            costMissing: toBuy.filter(c => c.cost == null).length,
            // Exact: each card has a price from the order book (or needs 1 copy) and the market has enough copies.
            costExact: toBuy.every(c => c.cost != null && c.costExact),
            short: toBuy.reduce((sum, c) => sum + c.short, 0),
            // Copies the bot has more than needed. Value at the lowest price. null = inventory unknown.
            extraCards: botCounts ? extraCards.reduce((sum, c) => sum + c.extra, 0) : null,
            extraValue: extraCards.reduce((sum, c) => sum + c.extra * (c.price || 0), 0),
            extraValueMissing: extraCards.filter(c => c.price == null).length,
            alarmPrice,
            alarmReached: alarmPrice != null && !!set.alarm_reached,
            multibuyUrl: toBuy.length ? multibuyUrl(toBuy.map(c => ({ market_hash_name: c.market_hash_name, qty: c.remaining }))) : null,
            hints: setRules ? ruleHints(set.app_id, setRules) : [],
        };
    });
    return {
        sets: viewSets,
        totals: {
            sets: viewSets.length,
            completeSets: viewSets.filter(s => s.complete).length,
            remainingCards: viewSets.reduce((sum, s) => sum + s.remainingCards, 0),
            cost: viewSets.reduce((sum, s) => sum + s.cost, 0),
            costMissing: viewSets.reduce((sum, s) => sum + s.costMissing, 0),
            costExact: viewSets.every(s => s.remainingCards === 0 || s.costExact),
            extraCards: botCounts ? viewSets.reduce((sum, s) => sum + s.extraCards, 0) : null,
            extraValue: viewSets.reduce((sum, s) => sum + s.extraValue, 0),
            extraValueMissing: viewSets.reduce((sum, s) => sum + s.extraValueMissing, 0),
        },
    };
}

// Card count needed for one set after an import from the badge page of the main account.
// level: current badge level. Returns the target: max level - level, at least 0.
function targetFromLevel(level, foil) {
    return Math.max(0, maxTarget(foil) - (Number(level) || 0));
}

// Sets still wanted: goal level - badge level on main, at least 0. mainLevel null = not loaded, counts as 0.
function targetFor(goalLevel, mainLevel) {
    return Math.max(0, (Number(goalLevel) || 0) - (Number(mainLevel) || 0));
}

// Goal level of a set. Sets from before goal levels have only a target. It counted from the level
// at that time, so goal = target + level, at most the max level. set: row of wishlistStore.
function goalLevelOf(set, level) {
    if (set.goal_level != null) return set.goal_level;
    return Math.min(maxTarget(set.foil), (set.target || 0) + (Number(level) || 0));
}

// Money text, e.g. "€0.59". hundredths: integer. iso: 'EUR'.
function formatMoney(hundredths, iso) {
    try {
        return new Intl.NumberFormat('en-GB', { style: 'currency', currency: iso }).format(hundredths / 100);
    } catch {
        return `${(hundredths / 100).toFixed(2)} ${iso}`;
    }
}

// Discord embed for wishlist cards received in a done trade.
// rows: [{ entry, count, haveBefore, price }]. haveBefore: copies before the trade (bot + main + other).
// completedSets: [{ game, foil, target }] whose target the trade completed.
function wishlistTradeEmbed({ tradeId, partnerName, rows, completedSets, currency }) {
    const cardLines = [];
    let total = 0;
    let priced = true;
    rows.forEach(({ entry, count, haveBefore, price }) => {
        const foil = entry.foil ? ', Foil' : '';
        const after = haveBefore + count;
        const value = price != null ? ` (about ${formatMoney(price * count, currency)})` : '';
        if (price != null) total += price * count; else priced = false;
        const qty = count > 1 ? `${count}× ` : '';
        cardLines.push(`• ${qty}${entry.name} (${entry.game}${foil}): ${haveBefore}/${entry.target} → ${after}/${entry.target}${value}`);
    });
    const fields = textFields('Cards', cardLines);
    if (total > 0) fields.push({ name: 'Value', value: `about ${formatMoney(total, currency)}${priced ? '' : ' (some prices unknown)'}` });
    fields.push(...textFields('✅ Set complete', completedSets.map(set =>
        `${set.game}${set.foil ? ' (Foil)' : ''}, target ${set.target} reached`)));
    return {
        color: COLORS.wishlist,
        title: '⭐ Wishlist cards received',
        ...(partnerName ? { author: { name: partnerName } } : {}),
        fields,
        footer: { text: `Trade ${tradeId}` },
    };
}

// State of the price alarm of one view set. Returns 'reached', 'above' or null (no check possible).
// No check: no alarm, target reached, a price is missing, or the market has too few copies.
function alarmState(viewSet) {
    if (viewSet.alarmPrice == null || viewSet.remainingCards === 0) return null;
    if (viewSet.costMissing > 0 || viewSet.short > 0) return null;
    return viewSet.cost <= viewSet.alarmPrice ? 'reached' : 'above';
}

// Longest link for the embed title. Discord refuses longer URLs.
const MAX_EMBED_URL = 2000;

// Discord embed of a price alarm. viewSet: from buildView.
// The title links to the multibuy page of the market, if the link is not too long.
function priceAlarmEmbed(viewSet, currency) {
    const foil = viewSet.foil ? ' (Foil)' : '';
    const cost = `${formatMoney(viewSet.cost, currency)}${viewSet.costExact ? '' : '+'}`;
    const cards = `${viewSet.remainingCards} card${viewSet.remainingCards === 1 ? '' : 's'}`;
    const url = viewSet.multibuyUrl && viewSet.multibuyUrl.length <= MAX_EMBED_URL ? viewSet.multibuyUrl : null;
    return {
        color: COLORS.wishlist,
        title: `🔔 Price alarm: ${viewSet.game}${foil}`,
        ...(url ? { url, description: 'Click the title to buy the missing cards.' } : {}),
        fields: [
            { name: 'Cost to goal', value: `${cost} for ${cards}`, inline: true },
            { name: 'Limit', value: formatMoney(viewSet.alarmPrice, currency), inline: true },
        ],
    };
}

module.exports = {
    FOIL_BORDER, maxTarget, cardKey, itemKey, cardNeed, buildNeeds, countByKey, remainingByKey,
    findWishlistLosses, neededCardsReceived, ruleHints, orderBookCost, cardCost, buildView, alarmState,
    targetFromLevel, targetFor, goalLevelOf, formatMoney, wishlistTradeEmbed, priceAlarmEmbed,
};
