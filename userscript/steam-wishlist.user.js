// ==UserScript==
// @name         SteamTradeBot Wishlist
// @namespace    steamtradebot
// @version      __VERSION__
// @description  Adds a button to Steam store and badge pages. It puts the card set on the wishlist of your SteamTradeBot.
// @match        https://store.steampowered.com/app/*
// @match        https://steamcommunity.com/id/*/gamecards/*
// @match        https://steamcommunity.com/profiles/*/gamecards/*
// @match        https://steamcommunity.com/id/*/badges*
// @match        https://steamcommunity.com/profiles/*/badges*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      __BOT_HOST__
// @connect      *
// @updateURL    __BOT_URL__/userscript/steam-wishlist.user.js
// @downloadURL  __BOT_URL__/userscript/steam-wishlist.user.js
// @run-at       document-idle
// ==/UserScript==

// The bot serves this file and fills in its address above.
// Set the token (WISHLIST_API_TOKEN) in the Tampermonkey menu: "Set bot token".
// GM_xmlhttpRequest runs in the extension. So the call from an HTTPS Steam page to the bot
// in the LAN works without CORS and without mixed content errors.

(function () {
  'use strict';

  const DEFAULT_URL = '__BOT_URL__';
  const botUrl = () => String(GM_getValue('botUrl', DEFAULT_URL)).replace(/\/+$/, '');
  const token = () => String(GM_getValue('token', ''));

  GM_registerMenuCommand('Set bot token', () => {
    const value = prompt('Token of the bot (WISHLIST_API_TOKEN in the bot config):', token());
    if (value !== null) {
      GM_setValue('token', value.trim());
      location.reload();
    }
  });
  GM_registerMenuCommand('Set bot address', () => {
    const value = prompt('Address of the bot web UI, e.g. http://192.168.1.10:3000', botUrl());
    if (value !== null) {
      GM_setValue('botUrl', value.trim());
      location.reload();
    }
  });

  // ---- Bot API ----

  function request(method, path, body) {
    return new Promise((resolve, reject) => {
      if (!token()) {
        reject(new Error('No token. Set it in the Tampermonkey menu: "Set bot token".'));
        return;
      }
      GM_xmlhttpRequest({
        method,
        url: botUrl() + path,
        headers: {Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json'},
        data: body ? JSON.stringify(body) : undefined,
        timeout: 60000,
        onload: (res) => {
          let data = null;
          try {
            data = JSON.parse(res.responseText);
          } catch {
            // no JSON
          }
          if (res.status >= 200 && res.status < 300) {
            resolve(data);
          } else {
            reject(new Error(data?.error || `Bot answered with HTTP ${res.status}`));
          }
        },
        onerror: () => reject(new Error('Bot not reachable. Check the address in the Tampermonkey menu.')),
        ontimeout: () => reject(new Error('Bot did not answer in time.')),
      });
    });
  }

  // ---- Button ----

  const style = document.createElement('style');
  style.textContent = `
    .stb-wish { display: inline-flex; align-items: center; gap: 8px; margin: 6px 0; flex-wrap: wrap;
      position: relative; z-index: 5; font: 13px/1.4 "Motiva Sans", Arial, sans-serif; }
    .stb-wish-btn { padding: 4px 12px; border: 1px solid #66c0f4; border-radius: 3px; color: #fff;
      background: #2a475e; cursor: pointer; font: inherit; }
    .stb-wish-btn:hover:not(:disabled) { background: #66c0f4; color: #0e141b; }
    .stb-wish-btn:disabled { opacity: 0.7; cursor: default; }
    .stb-wish-btn[data-tone="ok"] { border-color: #5ba32b; }
    .stb-wish-btn[data-tone="bad"] { border-color: #d94126; }
    .stb-wish-note { color: #c6d4df; max-width: 420px; }
    .stb-wish-float { position: fixed; inset-block-end: 16px; inset-inline-end: 16px; z-index: 9999;
      padding: 8px 12px; background: #171a21; border: 1px solid #2a475e; border-radius: 4px; }
    .stb-wish-small .stb-wish-btn { padding: 1px 8px; font-size: 12px; }
  `;
  document.head.appendChild(style);

  // Box with button and note. anchor: element to put it after. Missing anchor: fixed box at the bottom.
  function createWidget(label, anchor, {small = false, prepend = false} = {}) {
    const box = document.createElement('div');
    box.className = `stb-wish${small ? ' stb-wish-small' : ''}`;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'stb-wish-btn';
    button.textContent = label;
    const note = document.createElement('span');
    note.className = 'stb-wish-note';
    box.append(button, note);
    // The badge overview has a link over the whole row. Clicks on the box must not open it.
    box.addEventListener('click', (e) => e.stopPropagation());
    if (anchor && prepend) {
      anchor.prepend(box);
    } else if (anchor) {
      anchor.after(box);
    } else {
      box.classList.add('stb-wish-float');
      document.body.appendChild(box);
    }
    return {button, note};
  }

  // Short state of a set on the wishlist. Old bot versions send no goalLevel.
  function goalText(set) {
    const goal = set.goalLevel != null ? `goal level ${set.goalLevel}, ` : '';
    return `${goal}${set.target} set${set.target === 1 ? '' : 's'} to go, ${set.needed} cards to collect.`;
  }

  function setState(widget, text, {disabled = false, tone = '', note = ''} = {}) {
    widget.button.textContent = text;
    widget.button.disabled = disabled;
    widget.button.dataset.tone = tone;
    widget.note.textContent = note;
  }

  const STATUS_TEXT = {
    added: 'Added to bot wishlist',
    exists: 'On bot wishlist',
    updated: 'Progress updated',
    complete: 'Badge already at max level',
  };

  async function add(widget, body, labelAgain) {
    setState(widget, 'Adding…', {disabled: true});
    try {
      const result = await request('POST', '/ext/wishlist', body);
      const set = result?.set || {};
      const details = set.onWishlist ? `${set.game}: ${goalText(set)}` : '';
      const hints = (set.hints || []).join(' ');
      setState(widget, `✓ ${STATUS_TEXT[result?.status] || 'Done'}`, {
        disabled: !labelAgain, tone: 'ok', note: [details, hints].filter(Boolean).join(' '),
      });
      if (labelAgain) {
        setTimeout(() => setState(widget, labelAgain, {note: widget.note.textContent}), 4000);
      }
    } catch (err) {
      setState(widget, labelAgain || 'Try again', {tone: 'bad', note: err.message});
    }
  }

  // ---- Page data ----

  // SteamID64 of the signed-in user. Steam writes it into an inline script.
  function viewerSteamId() {
    for (const script of document.scripts) {
      const match = script.textContent.match(/g_steamID = "(\d{17})"/);
      if (match) {
        return match[1];
      }
    }
    return null;
  }

  const normalizeUrl = (url) => String(url || '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();

  // True on a badge page of the signed-in user.
  function isOwnProfile() {
    const profile = document.querySelector('.profile_small_header_name a');
    const mine = document.querySelector('#global_actions a.user_avatar, a.user_avatar.playerAvatar');
    return !!profile && !!mine && normalizeUrl(profile.href) === normalizeUrl(mine.href);
  }

  // Badge level, independent of the page language. null if unknown.
  function readBadgeLevel() {
    if (document.querySelector('.badge_current .badge_empty_circle')) {
      return 0;
    }
    // Line under the badge name: "Level 2, 200 XP" (other languages: other words, same order)
    const line = document.querySelector('.badge_info_description .badge_info_title + div');
    const match = line && line.textContent.match(/\d+/);
    if (match) {
      return Number(match[0]);
    }
    const meta = document.querySelector('meta[name="Description"]')?.content || '';
    const metaMatch = meta.match(/^Level (\d+)/);
    return metaMatch ? Number(metaMatch[1]) : null;
  }

  // Cards of the badge page in page order with the owned count.
  function readBadgeCards() {
    return [...document.querySelectorAll('.badge_card_set_card')].map(card => {
      const title = card.querySelector('.badge_card_set_title');
      const qty = title?.querySelector('.badge_card_set_text_qty');
      let name = '';
      title?.childNodes.forEach(node => {
        if (node.nodeType === Node.TEXT_NODE) {
          name += node.textContent;
        }
      });
      const owned = qty ? Number(qty.textContent.replace(/\D/g, '')) : (card.classList.contains('owned') ? 1 : 0);
      return {name: name.trim(), owned};
    }).filter(card => card.name);
  }

  // ---- Pages ----

  async function initStorePage() {
    const appId = (location.pathname.match(/^\/app\/(\d+)/) || [])[1];
    if (!appId) {
      return;
    }
    const anchor = document.querySelector('#queueActionsCtn, .queue_actions_ctn');
    const widget = createWidget('Add cards to bot wishlist', anchor);
    // Category 29 = Steam Trading Cards. The link has the same URL in every language.
    const hasCards = !!document.querySelector('a[href*="category2=29"]');
    if (!hasCards) {
      setState(widget, 'No trading cards', {disabled: true, note: 'Steam lists no trading cards for this game.'});
      return;
    }
    widget.button.addEventListener('click', () => add(widget, {appId, foil: false}));
    try {
      const set = await request('GET', `/ext/wishlist/${appId}?foil=0`);
      if (set?.onWishlist) {
        setState(widget, '✓ On bot wishlist', {disabled: true, tone: 'ok', note: goalText(set)});
      }
    } catch (err) {
      setState(widget, 'Add cards to bot wishlist', {note: err.message});
    }
  }

  async function initBadgePage() {
    const appId = (location.pathname.match(/\/gamecards\/(\d+)/) || [])[1];
    if (!appId) {
      return;
    }
    const foil = new URLSearchParams(location.search).get('border') === '1';
    const own = isOwnProfile();
    const anchor = document.querySelector('.badge_title_row');
    const label = own ? 'Add to bot wishlist with my progress' : 'Add to bot wishlist';
    const widget = createWidget(label, anchor);

    if (own) {
      const againLabel = 'Update bot wishlist with my progress';
      widget.button.addEventListener('click', () => {
        const level = readBadgeLevel();
        const cards = readBadgeCards();
        if (level === null || cards.length === 0) {
          setState(widget, againLabel, {tone: 'bad', note: 'Could not read the badge level or the cards of this page.'});
          return;
        }
        add(widget, {appId, foil, import: {viewerSteamId: viewerSteamId(), level, cards}}, againLabel);
      });
      widget.note.textContent = 'Takes your badge level and your cards as "on main" now. The bot also loads them every 12 hours.';
    } else {
      widget.button.addEventListener('click', () => add(widget, {appId, foil}));
    }

    try {
      const set = await request('GET', `/ext/wishlist/${appId}?foil=${foil ? 1 : 0}`);
      if (set?.onWishlist) {
        const note = `On bot wishlist: ${goalText(set)}`;
        if (own) {
          setState(widget, 'Update bot wishlist with my progress', {note});
        } else {
          setState(widget, '✓ On bot wishlist', {disabled: true, tone: 'ok', note});
        }
      }
    } catch (err) {
      widget.note.textContent = err.message;
    }
  }

  async function initBadgeList() {
    const rows = [...document.querySelectorAll('.badge_row')].map(row => {
      const link = row.querySelector('a.badge_row_overlay[href*="/gamecards/"]');
      const match = link && link.href.match(/\/gamecards\/(\d+)\/?(\?.*)?$/);
      if (!match) {
        return null;
      }
      return {row, appId: match[1], foil: /[?&]border=1/.test(match[2] || '')};
    }).filter(Boolean);
    if (rows.length === 0) {
      return;
    }
    let onList = new Set();
    let error = null;
    try {
      const {sets} = await request('GET', '/ext/wishlist');
      onList = new Set(sets.map(s => `${s.appId}_${s.foil ? 1 : 0}`));
    } catch (err) {
      error = err.message;
    }
    rows.forEach(({row, appId, foil}) => {
      const anchor = row.querySelector('.badge_title_row') || row.querySelector('.badge_row_inner');
      const widget = createWidget('+ Bot wishlist', anchor, {small: true, prepend: true});
      if (onList.has(`${appId}_${foil ? 1 : 0}`)) {
        setState(widget, '✓ On bot wishlist', {disabled: true, tone: 'ok'});
      } else if (error) {
        widget.button.title = error;
      }
      widget.button.addEventListener('click', (e) => {
        e.preventDefault();
        add(widget, {appId, foil});
      });
    });
  }

  if (location.hostname === 'store.steampowered.com') {
    initStorePage();
  } else if (/\/gamecards\/\d+/.test(location.pathname)) {
    initBadgePage();
  } else if (/\/badges\/?$/.test(location.pathname)) {
    initBadgeList();
  }
})();
