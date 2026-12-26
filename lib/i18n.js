'use strict';

const path = require('node:path');
const { I18n } = require('@iobroker/adapter-core');

/**
 * @callback Translate
 * @param {string} key a key of admin/i18n
 * @param {...(string | number | boolean | null)} args the values for `%s`
 * @returns {string} the text in the system language
 */

/**
 * The texts of this instance. Its own translator: in compact mode other adapters share
 * the global one.
 *
 * @param {ioBroker.Adapter | ioBroker.Languages} languageOrAdapter the language, or the adapter that knows it
 * @returns {Promise<{t: Translate, all: (key: string) => ioBroker.Translated}>} one text, or all languages of it
 */
async function loadTexts(languageOrAdapter) {
    const { translate, getTranslatedObject } = await I18n.init(path.join(__dirname, '..', 'admin'), languageOrAdapter);
    return { t: translate, all: getTranslatedObject };
}

module.exports = { loadTexts };
