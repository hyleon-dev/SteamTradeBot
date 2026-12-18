const { EventEmitter } = require('events');

// Shared event bus between the bot and the web server.
// Events: 'trade' with { trade_id, accepted }, 'offer' with { trade_id, state },
// 'wishlist' with { type: 'prices', ...price queue status }.
const events = new EventEmitter();
// Each open web UI tab adds one listener. Disable the leak warning.
events.setMaxListeners(0);

module.exports = events;
