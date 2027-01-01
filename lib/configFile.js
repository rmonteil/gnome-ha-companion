// SPDX-License-Identifier: GPL-2.0-or-later
//
// The settings as a JSON file: for the export and import in the
// preferences, and for the configuration file that the extension keeps in
// sync with GSettings (lib/configSync.js) so that it can be versioned, in git
// for example.
//
// The file only holds the values that differ from the defaults, with sorted
// keys, so that diffs stay short. Settings that hold JSON text are written
// as JSON objects. Secrets and settings proper to one computer are never in
// the file: the access token stays in the keyring of each computer.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const CONFIG_FORMAT = 'ha-companion-settings';
// Version 1 wrote JSON settings as text and all the values; both are still
// read.
export const CONFIG_VERSION = 2;

/** Keys never exported, imported nor written to the configuration file. */
export const SKIPPED_KEYS = new Set([
    'access-token', 'token-serial', 'effect-preview',
    // Holds the webhook id of this computer, a secret proper to it.
    'mobile-app-registration',
    // The name of this computer in Home Assistant.
    'mobile-app-device-name',
    'config-file', 'config-file-synced',
    // Weakens the protection of the access token: only set by hand, on each
    // computer.
    'allow-insecure-tls',
]);

/** Keys holding JSON text, written as JSON values. */
const JSON_KEYS = new Set(['entity-overrides', 'shortcut-actions']);

/**
 * A copy of a JSON value with the keys of every object sorted.
 *
 * @param {*} value
 * @returns {*}
 */
function sortKeys(value) {
    if (Array.isArray(value))
        return value.map(sortKeys);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort()
            .map(key => [key, sortKeys(value[key])]));
    }
    return value;
}

function parseJsonText(text) {
    try {
        return JSON.parse(text);
    } catch {
        return text; // Kept as it is.
    }
}

/**
 * The value of a key as written in the file.
 *
 * @param {Gio.Settings} settings
 * @param {string} key
 * @param {GLib.Variant} variant
 * @returns {*}
 */
function fileValue(settings, key, variant) {
    const value = variant.recursiveUnpack();
    return JSON_KEYS.has(key) && typeof value === 'string' ? parseJsonText(value) : value;
}

/**
 * The settings that differ from their default, as written in the file.
 *
 * @param {Gio.Settings} settings
 * @returns {object}
 */
export function configValues(settings) {
    const schema = settings.settings_schema;
    const values = {};
    for (const key of schema.list_keys().sort()) {
        if (SKIPPED_KEYS.has(key))
            continue;
        const value = fileValue(settings, key, settings.get_value(key));
        const fallback = fileValue(settings, key, schema.get_key(key).get_default_value());
        if (JSON.stringify(sortKeys(value)) !== JSON.stringify(sortKeys(fallback)))
            values[key] = sortKeys(value);
    }
    return values;
}

function toText(values) {
    return `${JSON.stringify({
        format: CONFIG_FORMAT,
        version: CONFIG_VERSION,
        settings: sortKeys(values),
    }, null, 2)}\n`;
}

/**
 * The settings as JSON text.
 *
 * @param {Gio.Settings} settings
 * @returns {string}
 */
export function exportConfig(settings) {
    return toText(configValues(settings));
}

/** The messages of the errors of parseConfig(), to translate them. */
export const CONFIG_ERRORS = {
    notJson: 'not a JSON file',
    notSettings: 'not a settings file of this extension',
};

/**
 * Reads a settings file.
 *
 * @param {string} text JSON from exportConfig()
 * @returns {object} the settings, by key
 */
export function parseConfig(text) {
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        throw new Error(CONFIG_ERRORS.notJson);
    }
    if (data?.format !== CONFIG_FORMAT || typeof data.settings !== 'object' ||
        !data.settings || Array.isArray(data.settings))
        throw new Error(CONFIG_ERRORS.notSettings);
    return data.settings;
}

/**
 * A settings file written the way exportConfig() writes it, to compare
 * files whatever their layout.
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeConfig(text) {
    return toText(parseConfig(text));
}

/**
 * Applies a settings file. Unknown keys and invalid values are skipped.
 *
 * @param {Gio.Settings} settings
 * @param {string} text JSON from exportConfig()
 * @param {object} [options]
 * @param {boolean} [options.resetMissing] reset the keys missing from the
 *   file to their default; otherwise they keep their value
 * @returns {{applied: string[], skipped: string[]}}
 */
export function importConfig(settings, text, {resetMissing = false} = {}) {
    const values = parseConfig(text);
    const schema = settings.settings_schema;
    const applied = [];
    const skipped = [];
    const valid = new Map();
    for (const [key, raw] of Object.entries(values)) {
        if (SKIPPED_KEYS.has(key) || !schema.has_key(key)) {
            skipped.push(key);
            continue;
        }
        const value = JSON_KEYS.has(key) && typeof raw !== 'string' ? JSON.stringify(raw) : raw;
        const schemaKey = schema.get_key(key);
        try {
            const variant = new GLib.Variant(schemaKey.get_value_type().dup_string(), value);
            // GLib converts some wrong types silently ("two" to 0).
            if (JSON.stringify(variant.recursiveUnpack()) !== JSON.stringify(value))
                throw new Error('wrong type');
            if (!schemaKey.range_check(variant))
                throw new Error('out of range');
            valid.set(key, variant);
        } catch {
            skipped.push(key);
        }
    }
    // Written all at once. Through another object: delay() cannot be undone,
    // and later writes to `settings` would wait for an apply() forever.
    const writer = new Gio.Settings({
        settings_schema: schema,
        backend: settings.backend,
        path: settings.path,
    });
    writer.delay();
    for (const [key, variant] of valid) {
        if (!settings.get_value(key).equal(variant))
            writer.set_value(key, variant);
        applied.push(key);
    }
    if (resetMissing) {
        for (const key of schema.list_keys()) {
            if (!SKIPPED_KEYS.has(key) && !valid.has(key) && !skipped.includes(key) &&
                settings.get_user_value(key) !== null)
                writer.reset(key);
        }
    }
    writer.apply();
    return {applied, skipped};
}
