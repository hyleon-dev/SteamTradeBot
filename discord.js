const config = require('./config');
const logger = require('./logger');
const { COLORS, limitEmbed } = require('./discordEmbed');

const discordWebhookURL = `https://discord.com/api/webhooks/${config.discord_webhook_id}/${config.discord_webhook_token}`;

// Messages contain Steam names and chat text from strangers.
// Block all mentions, so "@everyone" in a name pings nobody.
const NO_MENTIONS = { parse: [] };

// One webhook request. Returns the JSON body, or null on error. Never throws.
async function webhookRequest(method, path, body, action) {
    try {
        const response = await fetch(`${discordWebhookURL}${path}`, {
            method,
            headers: { 'Content-Type': 'application/json' },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
        if (!response.ok) {
            // Discord names the bad field in the body, e.g. an embed over a limit
            const detail = await response.text().catch(() => '');
            logger.error(`Error while ${action}: ${response.status} ${response.statusText} ${detail}`);
            return null;
        }
        return await response.json();
    } catch (err) {
        logger.error(`Error while ${action}: ${err.message}`);
        return null;
    }
}

// Sends one embed. embed: Discord embed object, see discordEmbed.js for colors and limits.
// Returns the message ID, or null on error. Callers can ignore the result.
async function sendDiscordEmbed(embed) {
    // wait=true: Discord returns the message, so it can be edited later
    const message = await webhookRequest('POST', '?wait=true', {
        username: 'SteamTradeBot',
        embeds: [limitEmbed({ timestamp: new Date().toISOString(), ...embed })],
        allowed_mentions: NO_MENTIONS,
    }, 'sending Discord message');
    if (!message) return null;
    logger.info('Discord message send!');
    return message.id;
}

// Short message with one text. type: key of COLORS.
function sendDiscordNotice(type, title, description = null) {
    return sendDiscordEmbed({ color: COLORS[type] ?? COLORS.info, title, ...(description ? { description } : {}) });
}

// First embed of a message the webhook sent. null on error.
async function getDiscordEmbed(messageId) {
    const message = await webhookRequest('GET', `/messages/${encodeURIComponent(messageId)}`, null, 'loading Discord message');
    return message?.embeds?.[0] ?? null;
}

// Replaces the embed of a message the webhook sent. Returns true on success.
async function editDiscordEmbed(messageId, embed) {
    const message = await webhookRequest('PATCH', `/messages/${encodeURIComponent(messageId)}`, {
        embeds: [limitEmbed(embed)],
        allowed_mentions: NO_MENTIONS,
    }, 'editing Discord message');
    return !!message;
}

module.exports = { sendDiscordEmbed, sendDiscordNotice, getDiscordEmbed, editDiscordEmbed };
