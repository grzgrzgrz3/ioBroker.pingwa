'use strict';

/** Codes that have their own text, `err_<code>` in admin/i18n. */
const KNOWN = new Set([
    'network',
    'quota_exceeded',
    'daily_cap_reached',
    'duplicate_message',
    'account_paused',
    'notifications_stopped',
    'recipient_unreachable',
    'plan_limit',
    'guests_limit',
    'insufficient_scope',
    'root_key_required',
    'label_taken',
    'unknown_action',
    'unknown_recipient',
    'ambiguous_recipient',
    'key_limit_reached',
    'registration_expired',
    'too_many_listeners',
]);

/** ioBroker's shared error codes; every other refusal of pingwa is NOT_ALLOWED. */
const REASONS = {
    network: 'NOT_CONNECTED',
    aborted: 'NOT_CONNECTED',
    invalid_request: 'BAD_REQUEST',
    invalid_id: 'BAD_REQUEST',
    unknown_recipient: 'NOT_FOUND',
    unknown_action: 'NOT_FOUND',
    ambiguous_recipient: 'AMBIGUOUS',
};

const SKIPPED = new Set(['stopped', 'recipient_unreachable']);

/** An error whose text is ready for the user. */
class UserError extends Error {
    /**
     * @param {string} message the text
     * @param {string} reason ioBroker's shared error code
     * @param {{candidates?: string[], cause?: any}} [details] names to choose from, and what happened
     */
    constructor(message, reason, { candidates, cause } = {}) {
        super(message, { cause });
        this.name = 'UserError';
        this.reason = reason;
        this.candidates = candidates;
    }
}

/**
 * @param {any[] | undefined} skipped the people that pingwa left out
 * @param {import('./i18n').Translate} t translates
 * @returns {string} their names, each with the reason
 */
function skippedText(skipped, t) {
    return (skipped || [])
        .map(({ name, reason }) => {
            const why = t(SKIPPED.has(reason) ? `skipped_${reason}` : 'skipped_other');
            return `${name === 'me' ? t('people_me') : name} (${why})`;
        })
        .join(', ');
}

/**
 * What went wrong and what to do, in the user's language.
 *
 * @param {any} err a PingwaError
 * @param {import('./i18n').Translate} t translates
 * @returns {string} the text
 */
function explain(err, t) {
    if (err.status === 401) {
        return t('err_unauthorized');
    }
    if (err.code === 'no_deliverable_recipients') {
        return t('err_no_deliverable_recipients', skippedText(err.fields.skipped, t));
    }
    if (KNOWN.has(err.code)) {
        return t(`err_${err.code}`);
    }
    if (err.code === 'aborted') {
        return t('err_stopped');
    }
    if (err.status === 429) {
        return t('err_too_fast');
    }
    if (err.status >= 500) {
        return t('err_server', err.status);
    }
    return t('err_other', err.message);
}

/**
 * @param {any} err any error
 * @param {import('./i18n').Translate} t translates
 * @returns {UserError} the error for the user
 */
function userError(err, t) {
    if (err instanceof UserError) {
        return err;
    }
    let reason = REASONS[err.code] || 'NOT_ALLOWED';
    if (err.status === 401 || err.status >= 500) {
        reason = 'NOT_CONNECTED';
    } else if (err.status === 422 && reason === 'NOT_ALLOWED') {
        reason = 'BAD_REQUEST';
    }
    return new UserError(explain(err, t), reason, { cause: err });
}

/**
 * The answer of a `sendTo` command that failed.
 *
 * @param {any} err any error
 * @param {import('./i18n').Translate} t translates
 * @returns {{error: string, reason: string, candidates?: string[]}} the answer
 */
function errorAnswer(err, t) {
    const { message, reason, candidates } = userError(err, t);
    return { error: message, reason, ...(candidates ? { candidates } : {}) };
}

module.exports = { UserError, explain, userError, errorAnswer, skippedText };
