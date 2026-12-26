'use strict';

const { UserError } = require('./errors');

/** @typedef {{id: string, name: string, kind: 'user' | 'group', phone?: string}} Person */

const PHONE = /^\+?[\d\s()/.-]{6,}$/;

/**
 * Whether a full number can be the one that pingwa shows masked, such as +********0002.
 *
 * @param {string} phone the number from a script
 * @param {string | undefined} masked the number from pingwa
 * @returns {boolean} true when length and last four digits fit
 */
function phoneFits(phone, masked) {
    if (!masked) {
        return false;
    }
    let digits = phone.replace(/\D/g, '');
    let length = digits.length;
    if (digits.startsWith('00')) {
        digits = digits.slice(2);
        length = digits.length;
    } else if (digits.startsWith('0')) {
        // a national number: one 0 in place of a country code of two digits
        length += 1;
    }
    return masked.replace(/^\+/, '').length === length && masked.endsWith(digits.slice(-4));
}

/**
 * Finds who a script means: "me", "team", an id, a name or a phone number, or a list of them.
 *
 * @param {unknown} wanted what the script gave
 * @param {Person[]} people everybody who can get a message
 * @param {import('./i18n').Translate} t translates
 * @returns {string | string[] | undefined} pingwa's `to`; undefined is the owner
 */
function findRecipient(wanted, people, t) {
    const list = (Array.isArray(wanted) ? wanted : [wanted]).map(value => String(value ?? '').trim()).filter(Boolean);
    const ids = new Set(list.map(value => findOne(value, people, t)));
    if (ids.has('team')) {
        return 'team';
    }
    if (!ids.size || (ids.size === 1 && ids.has('me'))) {
        return undefined;
    }
    return [...ids];
}

/**
 * @param {string} value one id, name or phone number
 * @param {Person[]} people everybody who can get a message
 * @param {import('./i18n').Translate} t translates
 * @returns {string} the id
 */
function findOne(value, people, t) {
    const byId = people.find(({ id }) => id === value);
    if (byId) {
        return byId.id;
    }
    const isPhone = PHONE.test(value);
    const name = value.toLowerCase();
    const found = people.filter(person =>
        isPhone ? phoneFits(value, person.phone) : person.name.toLowerCase() === name,
    );
    if (found.length === 1) {
        return found[0].id;
    }
    if (found.length) {
        throw new UserError(t('err_ambiguous_recipient'), 'AMBIGUOUS', {
            candidates: found.map(person => person.name),
        });
    }
    throw new UserError(t(isPhone ? 'err_unknown_phone' : 'err_unknown_recipient'), 'NOT_FOUND', {
        candidates: people.map(person => person.name),
    });
}

module.exports = { findRecipient, phoneFits };
