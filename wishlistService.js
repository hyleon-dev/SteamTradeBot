// Wishlist actions for the web UI, the external API and the bot.
// index.js passes the Steam functions in. So this module has no Steam client and is testable.
const { mapSteamItem } = require('./utils');
const { parseBadgePage, parseSearchResults, parseSearchPrices, baseCardName, currencyIso } = require('./market');
const {
    maxTarget, cardKey, itemKey, cardNeed, buildNeeds, countByKey, remainingByKey, neededCardsReceived,
    ruleHints, buildView, alarmState, targetFromLevel, targetFor, goalLevelOf, wishlistTradeMessage, priceAlarmMessage,
} = require('./wishlist');

// A manual price refresh skips prices younger than this.
const PRICE_MIN_AGE_MS = 5 * 60 * 1000;
// The timer loads prices older than this.
const PRICE_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const AUTO_REFRESH_CHECK_MS = 10 * 60 * 1000;
// The bot loads the badge pages of the main account this often, one page per set.
const MAIN_SYNC_EVERY_MS = 12 * 60 * 60 * 1000;
// Wait between two badge pages
const MAIN_SYNC_GAP_MS = 2000;
// Market search pages for the card names of one set
const SEARCH_PAGE_SIZE = 100;
const SEARCH_MAX_PAGES = 3;

// Error with an HTTP status for the routes. The message is safe to show.
function userError(message, status = 400) {
    const err = new Error(message);
    err.status = status;
    return err;
}

function validateAppId(appId) {
    if (!/^\d{1,10}$/.test(String(appId ?? ''))) throw userError('Invalid app ID. Use the number from the Steam store URL.');
    return String(appId);
}

function validateGoal(goal, foil) {
    const n = Number(goal);
    if (!Number.isInteger(n) || n < 0 || n > maxTarget(foil)) {
        throw userError(`Goal level must be a whole number from 0 to ${maxTarget(foil)}.`);
    }
    return n;
}

// Guessed market_hash_name. Steam adds suffixes like " (Trading Card)" for some cards.
// The bot replaces the guess with the real name when such a card is in its inventory.
function guessHash(appId, foil, name) {
    return `${appId}-${name}${foil ? ' (Foil)' : ''}`;
}

// deps:
//   store: wishlistStore
//   loadBadgePage(appId, foil) -> HTML of the badge page of the bot
//   loadMainBadgePage(appId, foil) -> HTML of the badge page of the main account
//   getMainAccount() -> SteamID64 of the main account, '' = not set (no main load then)
//   onMainSync(status): optional, progress of the main load
//   searchMarket(query, { start, count }) -> { total, results }
//   loadInventoryItems({ maxAgeMs }) -> raw Steam items of the bot inventory
//   getSetRules() -> setRules (setRules.buildSetRules)
//   getCurrency() -> Steam currency code
//   fetchOrderBook(hash) -> { currency, lowest, listings, sellOrders } or null: market page of one card
//   fetchPriceOverview(hash, currency) -> { lowest, median, volume }: single price, if the market page does not help
//   priceQueue: PriceQueue. Its runJob must call runPriceJob of this service.
//     Its onDone should call checkPriceAlarms.
//   sendDiscord(text): optional, for price alarms
//   saveSetSize(appId, size): optional
//   logger
function createWishlistService(deps) {
    const { store, logger } = deps;
    const now = deps.now || Date.now;
    const sleep = deps.sleep || ((ms) => new Promise(resolve => setTimeout(resolve, ms)));

    async function botCounts(maxAgeMs) {
        const items = (await deps.loadInventoryItems({ maxAgeMs })).map(mapSteamItem).filter(i => i.isTradingCard);
        return { counts: countByKey(items), items };
    }

    // Market names of the badge page cards. Returns Map base name -> { market_hash_name, image_url }.
    // Also returns all results, so the caller can save their prices.
    async function findHashes(appId, foil, game, badgeCards) {
        const wanted = new Set(badgeCards.map(c => baseCardName(c.name)));
        const found = new Map();
        const allResults = [];
        for (let page = 0; page < SEARCH_MAX_PAGES && found.size < wanted.size; page++) {
            const start = page * SEARCH_PAGE_SIZE;
            const { total, results } = await deps.searchMarket(`${game} Trading Card`, { start, count: SEARCH_PAGE_SIZE });
            allResults.push(...results);
            parseSearchResults(results, appId, foil).forEach(card => {
                const name = baseCardName(card.name);
                if (wanted.has(name) && !found.has(name)) found.set(name, card);
            });
            if (start + SEARCH_PAGE_SIZE >= total) break;
        }
        return { found, results: allResults };
    }

    // Market names of all wishlist cards of one app (normal and foil)
    function wishlistHashes(appId) {
        return new Set(store.listSets().filter(set => set.app_id === String(appId))
            .flatMap(set => set.cards.map(card => card.market_hash_name)));
    }

    // Currency of the market search prices, from the last search. null = not known yet.
    // Without login Steam sends USD.
    let searchCurrency = null;

    // Saves the prices of the wishlist cards in search results.
    // Returns the market names that got a price in the currency `currency`.
    function savePricesFromSearch(appId, results, currency) {
        const wanted = wishlistHashes(appId);
        const saved = new Set();
        parseSearchPrices(results, appId).filter(p => p.currency).forEach(p => {
            if (p.currency !== searchCurrency) {
                searchCurrency = p.currency;
                if (p.currency !== currency) {
                    logger.info(`Wishlist: market search gives prices in ${currencyIso(p.currency)}. `
                        + `Prices in ${currencyIso(currency)} load with one request per card.`);
                }
            }
            if (!wanted.has(p.hash)) return;
            store.savePrice(p.hash, p.currency, { lowest: p.lowest, median: null, volume: null }, now());
            if (p.currency === currency) saved.add(p.hash);
        });
        return saved;
    }

    // Currency of the market pages. null = not known yet. Steam picks it for the request, e.g. by country.
    let pageCurrency = null;
    let pageWithoutBookLogged = false;

    const searchJob = (appId, game, currency, hashes, start = 0) =>
        ({ id: `search|${currency}|${appId}|${start}`, kind: 'search', appId: String(appId), game, currency, hashes, start });
    // Market page of one card, with the order book
    const bookJob = (hash, currency) => ({ id: `book|${currency}|${hash}`, kind: 'book', hash, currency });
    // priceoverview: lowest price only
    const priceJob = (hash, currency) => ({ id: `price|${currency}|${hash}`, kind: 'price', hash, currency });
    // Single request for one card. The market page has the order book. If its currency is wrong, use priceoverview.
    const cardJob = (hash, currency) =>
        (pageCurrency !== null && pageCurrency !== currency ? priceJob(hash, currency) : bookJob(hash, currency));

    async function runBookJob(job) {
        const book = await deps.fetchOrderBook(job.hash);
        if (!book) {
            if (!pageWithoutBookLogged) {
                pageWithoutBookLogged = true;
                logger.warn(`Wishlist: market page of ${job.hash} has no order book. Using a single price request.`);
            }
            return [priceJob(job.hash, job.currency)];
        }
        if (book.currency !== pageCurrency) {
            pageCurrency = book.currency;
            if (book.currency !== job.currency) {
                logger.info(`Wishlist: market pages give prices in ${currencyIso(book.currency)}. `
                    + `Prices in ${currencyIso(job.currency)} load without the order book.`);
            }
        }
        if (book.currency !== job.currency) return [priceJob(job.hash, job.currency)];
        store.savePrice(job.hash, job.currency, { lowest: book.lowest, listings: book.listings, sellOrders: book.sellOrders }, now());
        return [];
    }

    // One request of the price queue. A search loads the lowest prices of all cards of a game.
    // A market page loads the order book of one card. Returns the follow-up jobs.
    async function runPriceJob(job) {
        if (job.kind === 'price') {
            store.savePrice(job.hash, job.currency, await deps.fetchPriceOverview(job.hash, job.currency), now());
            return [];
        }
        if (job.kind === 'book') return runBookJob(job);
        const { total, results } = await deps.searchMarket(`${job.game} Trading Card`, { start: job.start, count: SEARCH_PAGE_SIZE });
        const saved = savePricesFromSearch(job.appId, results, job.currency);
        const missing = job.hashes.filter(hash => !saved.has(hash));
        if (missing.length === 0) return [];
        const next = job.start + SEARCH_PAGE_SIZE;
        if (next < total && next < SEARCH_PAGE_SIZE * SEARCH_MAX_PAGES) {
            return [searchJob(job.appId, job.game, job.currency, missing, next)];
        }
        return missing.map(hash => cardJob(hash, job.currency));
    }

    async function createSet(appId, foil, goalLevel) {
        const badge = parseBadgePage(await deps.loadBadgePage(appId, foil));
        if (!badge) throw userError('Steam shows no trading cards for this app ID. Check the ID.', 404);
        const game = badge.game || `App ${appId}`;
        let found = new Map();
        let searchResults = [];
        try {
            ({ found, results: searchResults } = await findHashes(appId, foil, game, badge.cards));
        } catch (err) {
            logger.warn(`Wishlist: market search for ${appId} failed: ${err.message}. Market names are guessed.`);
        }
        if (found.size < badge.cards.length) {
            logger.info(`Wishlist: market names found for ${found.size} of ${badge.cards.length} cards of ${appId}`);
        }
        const cards = badge.cards.map(card => {
            const match = found.get(baseCardName(card.name));
            return {
                name: card.name,
                market_hash_name: match ? match.market_hash_name : guessHash(appId, foil, card.name),
                hash_verified: !!match,
                image_url: card.image_url || match?.image_url || null,
            };
        });
        store.saveSet({ appId, foil, game, goalLevel, cards, now: now() });
        // The search has the prices too. So most new sets need no extra price request.
        savePricesFromSearch(appId, searchResults, deps.getCurrency());
        if (deps.saveSetSize) deps.saveSetSize(appId, cards.length);
        logger.info(`Wishlist: added ${game} (${appId}${foil ? ', foil' : ''}) with ${cards.length} cards`);
    }

    // Short state of one set for the userscript and the add answer.
    function summary(appId, foil) {
        const set = store.getSet(appId, foil);
        if (!set) return { appId: String(appId), foil: !!foil, onWishlist: false };
        return {
            appId: set.app_id,
            foil: !!set.foil,
            onWishlist: true,
            game: set.game,
            target: set.target,
            goalLevel: goalLevelOf(set, set.main_level),
            mainLevel: set.main_level ?? null,
            cards: set.cards.length,
            needed: set.cards.reduce((sum, card) => sum + cardNeed(set.target, card), 0),
            mainImportedAt: set.main_imported_at || null,
            hints: ruleHints(set.app_id, deps.getSetRules()).map(h => h.text),
        };
    }

    // Queues one market search per game with stale prices. Returns the count of cards queued.
    // If the search gives another currency, it queues one market page per card instead.
    function queueSetPrices(appId, foil, minAgeMs) {
        const currency = deps.getCurrency();
        if (searchCurrency !== null && searchCurrency !== currency) {
            const jobs = store.staleCards(currency, now() - minAgeMs, appId == null ? {} : { appId, foil })
                .map(card => cardJob(card.hash, currency))
                .filter(job => !deps.priceQueue.has(job.id));
            deps.priceQueue.enqueue(jobs);
            return jobs.length;
        }
        const byApp = new Map();
        store.staleCards(currency, now() - minAgeMs, appId == null ? {} : { appId, foil }).forEach(card => {
            const entry = byApp.get(card.appId) || { game: card.game, hashes: [] };
            entry.hashes.push(card.hash);
            byApp.set(card.appId, entry);
        });
        const jobs = [...byApp].map(([id, entry]) => searchJob(id, entry.game, currency, entry.hashes))
            .filter(job => !deps.priceQueue.has(job.id));
        deps.priceQueue.enqueue(jobs);
        return jobs.reduce((sum, job) => sum + job.hashes.length, 0);
    }

    // Map stored card name -> copies on main. Match by name. Some games show other card names
    // in other Steam languages. Then match by position: all badge pages list a set in the same order.
    function importCounts(appId, foil, importedCards) {
        const stored = store.getSet(appId, foil).cards.map(card => card.name);
        const names = new Set(stored);
        const allMatch = importedCards.every(card => names.has(baseCardName(card.name)));
        const byPosition = !allMatch && importedCards.length === stored.length;
        const counts = new Map();
        importedCards.forEach((card, i) => {
            counts.set(byPosition ? stored[i] : baseCardName(card.name), Number(card.owned) || 0);
        });
        return counts;
    }

    // Saves the state of the main account: level and copies per card. Keeps the goal level.
    // badge: { level, cards: [{ name, owned }] } from the badge page of the main account.
    function applyMain(appId, foil, badge) {
        const set = store.getSet(appId, foil);
        const level = Number(badge.level) || 0;
        const goalLevel = goalLevelOf(set, level);
        store.importMain({
            appId, foil, level, goalLevel, target: targetFor(goalLevel, level),
            counts: importCounts(appId, foil, badge.cards), now: now(),
        });
    }

    // Loads the badge page of the main account for one set
    async function loadMainSet(appId, foil) {
        const badge = parseBadgePage(await deps.loadMainBadgePage(appId, foil));
        if (!badge) throw new Error('badge page of the main account shows no cards. Is the profile public?');
        if (badge.level == null) throw new Error('badge page of the main account shows no level');
        applyMain(appId, foil, badge);
    }

    // mainImport: { level, cards: [{ name, owned }] } from the badge page of the main account (userscript).
    // Without it, a new set loads the main account itself.
    // goalLevel: badge level you want, default the max level. target: old name of goalLevel.
    // Returns { status: 'added' | 'exists' | 'updated' | 'complete', set }.
    async function addSet({ appId, foil = false, goalLevel = null, target = null, mainImport = null }) {
        appId = validateAppId(appId);
        foil = !!foil;
        const goal = goalLevel ?? target;
        let status = 'exists';
        if (!store.getSet(appId, foil)) {
            if (mainImport && goal == null && targetFromLevel(mainImport.level, foil) === 0) {
                // Badge has the max level. Nothing to collect.
                return { status: 'complete', set: summary(appId, foil) };
            }
            await createSet(appId, foil, goal == null ? maxTarget(foil) : validateGoal(goal, foil));
            status = 'added';
        }
        if (mainImport) {
            applyMain(appId, foil, mainImport);
            if (status === 'exists') status = 'updated';
            logger.info(`Wishlist: imported main account progress for ${appId}${foil ? ' (foil)' : ''}: level ${mainImport.level}`);
        } else if (status === 'added' && deps.getMainAccount && deps.getMainAccount()) {
            try {
                await loadMainSet(appId, foil);
            } catch (err) {
                logger.warn(`Wishlist: main account not loaded for ${appId}: ${err.message}`);
            }
        }
        queueSetPrices(appId, foil, PRICE_MIN_AGE_MS);
        return { status, set: summary(appId, foil) };
    }

    function updateGoal(appId, foil, goalLevel) {
        appId = validateAppId(appId);
        const set = store.getSet(appId, foil);
        if (!set) throw userError('Set is not on the wishlist.', 404);
        const goal = validateGoal(goalLevel, foil);
        store.setGoal(appId, foil, goal, targetFor(goal, set.main_level));
    }

    // ---- Main account ----

    let mainSync = { running: false, total: 0, done: 0, failed: 0, lastError: null, lastRunAt: null };
    const mainSyncStatus = () => ({ ...mainSync, configured: !!(deps.getMainAccount && deps.getMainAccount()) });
    const emitMainSync = () => { if (deps.onMainSync) deps.onMainSync(mainSyncStatus()); };

    // Loads the badge pages of the main account: all sets, or one set (appId, foil).
    // Runs one page after the other. Returns the status at the end.
    async function syncMain({ appId = null, foil = false } = {}) {
        if (!mainSyncStatus().configured || mainSync.running) return mainSyncStatus();
        const sets = store.listSets().filter(set => appId == null || (set.app_id === String(appId) && !!set.foil === !!foil));
        mainSync = { running: true, total: sets.length, done: 0, failed: 0, lastError: null, lastRunAt: mainSync.lastRunAt };
        emitMainSync();
        try {
            for (const [i, set] of sets.entries()) {
                if (i > 0) await sleep(MAIN_SYNC_GAP_MS);
                try {
                    await loadMainSet(set.app_id, !!set.foil);
                } catch (err) {
                    mainSync.failed++;
                    mainSync.lastError = `${set.game || set.app_id}: ${err.message}`;
                }
                mainSync.done++;
                emitMainSync();
            }
        } finally {
            mainSync.running = false;
            mainSync.lastRunAt = now();
        }
        if (mainSync.failed > 0) {
            logger.warn(`Wishlist: main account not loaded for ${mainSync.failed} of ${mainSync.total} sets. Last error: ${mainSync.lastError}`);
        } else if (mainSync.total > 0) {
            logger.info(`Wishlist: main account loaded for ${mainSync.total} sets`);
        }
        emitMainSync();
        // New targets can change the cost to a target
        try {
            await checkPriceAlarms();
        } catch (err) {
            logger.warn(`Wishlist: price alarm check failed: ${err.message}`);
        }
        return mainSyncStatus();
    }

    // Timer: loads the main account after the start and then every 12 hours. Returns a stop function.
    function startMainSync({ firstDelayMs = 2 * 60 * 1000 } = {}) {
        const tick = () => syncMain().catch(err => logger.warn(`Wishlist: main account load failed: ${err.message}`));
        const first = setTimeout(tick, firstDelayMs);
        const timer = setInterval(tick, MAIN_SYNC_EVERY_MS);
        return () => { clearTimeout(first); clearInterval(timer); };
    }

    function updateOtherCount(appId, foil, name, count) {
        appId = validateAppId(appId);
        const n = Number(count);
        if (!Number.isInteger(n) || n < 0 || n > 1000) throw userError('Count must be a whole number from 0 to 1000.');
        if (!store.setOtherCount(appId, foil, String(name || ''), n)) throw userError('Card is not on the wishlist.', 404);
    }

    function removeSet(appId, foil) {
        appId = validateAppId(appId);
        if (!store.removeSet(appId, foil)) throw userError('Set is not on the wishlist.', 404);
        logger.info(`Wishlist: removed ${appId}${foil ? ' (foil)' : ''}`);
    }

    // Guessed market names: take the real name from the bot inventory. Returns true if one changed.
    function learnHashes(sets, inventoryItems) {
        const byKey = new Map(inventoryItems.map(item => [itemKey(item), item.market_hash_name]));
        let changed = false;
        sets.forEach(set => set.cards.forEach(card => {
            if (card.hash_verified) return;
            const real = byKey.get(cardKey(set.app_id, set.foil, card.name));
            if (!real) return;
            store.setCardHash(set.app_id, set.foil, card.name, real);
            changed = true;
        }));
        return changed;
    }

    // View of all sets with bot counts. inventoryError: text if the inventory did not load.
    async function loadView(maxAgeMs) {
        let sets = store.listSets();
        let counts = null;
        let inventoryError = null;
        if (sets.length > 0) {
            try {
                const inv = await botCounts(maxAgeMs);
                counts = inv.counts;
                if (learnHashes(sets, inv.items)) {
                    sets = store.listSets();
                    queueSetPrices(null, null, PRICE_MIN_AGE_MS);
                }
            } catch (err) {
                inventoryError = err.message;
            }
        }
        const currency = deps.getCurrency();
        const view = buildView(sets, { botCounts: counts, prices: store.getPrices(currency), setRules: deps.getSetRules() });
        return { view, currency, inventoryError };
    }

    async function getView() {
        const { view, currency, inventoryError } = await loadView(60 * 1000);
        return {
            ...view,
            currency: currencyIso(currency),
            inventoryError,
            priceQueue: deps.priceQueue.status(),
            mainSync: mainSyncStatus(),
            priceMinAgeMs: PRICE_MIN_AGE_MS,
            priceMaxAgeMs: PRICE_MAX_AGE_MS,
        };
    }

    // Price alarm of one set. limit: in units of the currency (e.g. 2.5 = €2.50). null or '' = off.
    // If the cost is at or below the limit now, the alarm counts as reached without a message.
    // So a message comes only when the cost falls below the limit later.
    async function updateAlarm(appId, foil, limit) {
        appId = validateAppId(appId);
        let price = null;
        if (limit !== null && limit !== undefined && limit !== '') {
            const n = Number(limit);
            if (!Number.isFinite(n) || n <= 0 || n > 100000) throw userError('Price limit must be a number above 0, or empty for no alarm.');
            price = Math.round(n * 100);
        }
        if (!store.getSet(appId, foil)) throw userError('Set is not on the wishlist.', 404);
        let reached = false;
        if (price !== null) {
            const { view } = await loadView(5 * 60 * 1000);
            const viewSet = view.sets.find(set => set.appId === appId && set.foil === !!foil);
            reached = alarmState({ ...viewSet, alarmPrice: price }) === 'reached';
        }
        store.setAlarm(appId, foil, price, reached);
        logger.info(`Wishlist: price alarm for ${appId}${foil ? ' (foil)' : ''} ${price === null ? 'off' : `at ${price / 100}`}`);
        return { alarmPrice: price, alarmReached: reached };
    }

    // After new prices: Discord message for each set whose cost fell to its limit or below.
    // An alarm counts again after the cost went above the limit. Returns the count of messages.
    async function checkPriceAlarms() {
        if (!store.listSets().some(set => set.alarm_price != null)) return 0;
        const { view, currency, inventoryError } = await loadView(5 * 60 * 1000);
        // Without the bot inventory the cost is too high. Do not change alarm states then.
        if (inventoryError) {
            logger.warn(`Wishlist: price alarms not checked, inventory not loaded: ${inventoryError}`);
            return 0;
        }
        let sent = 0;
        view.sets.forEach(viewSet => {
            const state = alarmState(viewSet);
            if (state === 'above' && viewSet.alarmReached) {
                store.setAlarmReached(viewSet.appId, viewSet.foil, false);
            } else if (state === 'reached' && !viewSet.alarmReached) {
                store.setAlarmReached(viewSet.appId, viewSet.foil, true);
                logger.info(`Wishlist: price alarm for ${viewSet.game}${viewSet.foil ? ' (foil)' : ''}`);
                if (deps.sendDiscord) deps.sendDiscord(priceAlarmMessage(viewSet, currencyIso(currency)));
                sent++;
            }
        });
        return sent;
    }

    // Manual refresh. appId: optional, only one set. Skips prices younger than 5 minutes.
    function refreshPrices({ appId = null, foil = false } = {}) {
        if (appId != null) appId = validateAppId(appId);
        const queued = queueSetPrices(appId, foil, PRICE_MIN_AGE_MS);
        return { queued, priceQueue: deps.priceQueue.status() };
    }

    // Timer: prices that are missing or older than 12 hours. Returns a stop function.
    function startAutoRefresh({ firstDelayMs = 60 * 1000 } = {}) {
        const tick = () => {
            try {
                const queued = queueSetPrices(null, null, PRICE_MAX_AGE_MS);
                if (queued > 0) logger.info(`Wishlist: ${queued} prices are missing or older than 12 hours, loading them`);
            } catch (err) {
                logger.warn(`Wishlist: price refresh failed: ${err.message}`);
            }
        };
        const first = setTimeout(tick, firstDelayMs);
        const timer = setInterval(tick, AUTO_REFRESH_CHECK_MS);
        return () => { clearTimeout(first); clearInterval(timer); };
    }

    // Needs and remaining counts. Uses the bot inventory (cached up to maxAgeMs).
    // Without inventory: remaining = need.
    async function remainingNeeds({ maxAgeMs = 60 * 1000 } = {}) {
        const needs = buildNeeds(store.listSets());
        if (needs.size === 0) return { needs, remaining: new Map() };
        let counts = null;
        try {
            counts = (await botCounts(maxAgeMs)).counts;
        } catch (err) {
            logger.warn(`Wishlist: inventory not loaded, using needs without bot counts: ${err.message}`);
        }
        return { needs, remaining: remainingByKey(needs, counts) };
    }

    // Marks items for the web UI: item.wishlist = true.
    // Received items: the wishlist still needs the card. Given items: the card has a need (protected).
    function markItems({ needs, remaining }, received, given) {
        received.forEach(item => { if (item.isTradingCard && (remaining.get(itemKey(item)) || 0) > 0) item.wishlist = true; });
        given.forEach(item => { if (item.isTradingCard && (needs.get(itemKey(item))?.need || 0) > 0) item.wishlist = true; });
    }

    // Fast check without inventory: one of the items is a card of a wishlist set.
    function offerHasWishlistCards(items) {
        const needs = buildNeeds(store.listSets());
        return items.some(item => item.isTradingCard && needs.has(itemKey(item)));
    }

    // Line for the Discord message of a new offer. null if the offer brings no needed card.
    async function offerLine(itemsToReceive) {
        if (!offerHasWishlistCards(itemsToReceive)) return null;
        const needs = buildNeeds(store.listSets());
        const { remaining } = await remainingNeeds({ maxAgeMs: 60 * 1000 });
        const rows = neededCardsReceived(itemsToReceive, needs, remaining);
        if (rows.length === 0) return null;
        const count = rows.reduce((sum, r) => sum + r.count, 0);
        const names = rows.map(r => `${r.count > 1 ? `${r.count}× ` : ''}${r.entry.name} (${r.entry.game}${r.entry.foil ? ', Foil' : ''})`);
        return `⭐ Bot gets ${count} wishlist card${count === 1 ? '' : 's'}: ${names.join(', ')}`;
    }

    // Discord message for a done trade. null if the trade brought no needed card.
    // receivedItems: mapped items the bot got. inventoryItems: raw bot inventory, loaded after the trade.
    // newAssetIds: Set of the asset IDs of the received items after the trade. null = unknown.
    // If the inventory has one of them, it shows the state after the trade. Else the state before.
    function tradeMessage({ tradeId, partnerName, receivedItems, inventoryItems, newAssetIds }) {
        const sets = store.listSets();
        const needs = buildNeeds(sets);
        const received = receivedItems.filter(item => item.isTradingCard && needs.has(itemKey(item)));
        if (received.length === 0) return null;

        const current = countByKey(inventoryItems.map(mapSteamItem));
        const receivedCounts = countByKey(received);
        const afterTrade = newAssetIds
            ? inventoryItems.some(item => newAssetIds.has(String(item.assetid ?? item.id))) : true;
        const before = new Map(current);
        if (afterTrade) {
            receivedCounts.forEach((count, key) => before.set(key, Math.max(0, (before.get(key) || 0) - count)));
        }
        const rows = neededCardsReceived(received, needs, remainingByKey(needs, before));
        if (rows.length === 0) return null;

        const currency = deps.getCurrency();
        const prices = store.getPrices(currency);
        const after = new Map(before);
        receivedCounts.forEach((count, key) => after.set(key, (after.get(key) || 0) + count));
        const completedSets = sets.filter(set => {
            const touched = rows.some(r => r.entry.appId === set.app_id && r.entry.foil === !!set.foil);
            return touched && set.target > 0 && set.cards.every(card =>
                (after.get(cardKey(set.app_id, set.foil, card.name)) || 0) >= cardNeed(set.target, card));
        }).map(set => ({ game: set.game, foil: !!set.foil, target: set.target }));

        return wishlistTradeMessage({
            tradeId,
            partnerName,
            rows: rows.map(({ key, entry, count }) => ({
                entry,
                count,
                haveBefore: (before.get(key) || 0) + entry.main + entry.other,
                price: prices.get(entry.hash)?.lowest ?? null,
            })),
            completedSets,
            currency: currencyIso(currency),
        });
    }

    return {
        addSet, updateGoal, updateOtherCount, updateAlarm, removeSet, summary, getView, refreshPrices, startAutoRefresh,
        runPriceJob, checkPriceAlarms, syncMain, startMainSync, mainSyncStatus,
        remainingNeeds, markItems, offerHasWishlistCards, offerLine, tradeMessage,
        needs: () => buildNeeds(store.listSets()),
        priceStatus: () => deps.priceQueue.status(),
        listKeys: () => store.listSets().map(set => ({ appId: set.app_id, foil: !!set.foil })),
    };
}

module.exports = { createWishlistService, userError, guessHash, PRICE_MIN_AGE_MS, PRICE_MAX_AGE_MS };
