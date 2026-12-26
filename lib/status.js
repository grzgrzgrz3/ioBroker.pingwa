'use strict';

/**
 * What the adapter shows of GET /v1/me.
 *
 * @param {any} me the account as pingwa sends it
 */
function readStatus(me) {
    const usage = me.usage || {};
    const quota = usage.paid_quota ?? 0;
    return {
        phone: String(me.phone || ''),
        plan: String(me.plan || ''),
        active: me.active !== false,
        quota,
        messagesLeft: Math.max(0, quota - (usage.paid_used ?? 0)) + (usage.pack?.approx_messages || 0),
        messagesSent: usage.total_used ?? 0,
        /** The country, when its message price and not the plan sets the quota. */
        market: usage.quota_reason === 'country_rate' ? String(usage.quota_market_name || '') : '',
        windowOpen: Boolean(me.window_open),
    };
}

/**
 * Whether a key may do what the adapter needs at least: send, and read the answers.
 *
 * @param {any} me the account as pingwa sends it
 * @returns {boolean} true when it may
 */
function canWork(me) {
    return !me.scopes || (me.scopes.includes('send') && me.scopes.includes('inbox'));
}

module.exports = { readStatus, canWork };
