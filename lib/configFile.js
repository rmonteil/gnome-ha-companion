// SPDX-License-Identifier: GPL-2.0-or-later
//
// Export and import of the settings, to back them up or copy them to
// another computer. The access token is not exported: it stays in the
// keyring of each computer.

import GLib from 'gi://GLib';

export const CONFIG_FORMAT = 'ha-companion-settings';
export const CONFIG_VERSION = 1;

/** Keys never exported nor imported. */
const SKIPPED_KEYS = new Set(['access-token', 'token-serial', 'effect-preview']);

/**
 * The settings as JSON text.
 *
 * @param {Gio.Settings} settings
 * @returns {string}
 */
export function exportConfig(settings) {
    const values = {};
    for (const key of settings.settings_schema.list_keys().sort()) {
        if (!SKIPPED_KEYS.has(key))
            values[key] = settings.get_value(key).recursiveUnpack();
    }
    return `${JSON.stringify({
        format: CONFIG_FORMAT,
        version: CONFIG_VERSION,
        exported: new Date().toISOString(),
        settings: values,
    }, null, 2)}\n`;
}

/**
 * Applies exported settings. Unknown keys and invalid values are skipped,
 * the other keys keep their value.
 *
 * @param {Gio.Settings} settings
 * @param {string} text JSON from exportConfig()
 * @returns {{applied: string[], skipped: string[]}}
 */
export function importConfig(settings, text) {
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        throw new Error('not a JSON file');
    }
    if (data?.format !== CONFIG_FORMAT || typeof data.settings !== 'object' || !data.settings)
        throw new Error('not a settings file of this extension');

    const schema = settings.settings_schema;
    const applied = [];
    const skipped = [];
    const valid = [];
    for (const [key, value] of Object.entries(data.settings)) {
        if (SKIPPED_KEYS.has(key) || !schema.has_key(key)) {
            skipped.push(key);
            continue;
        }
        const schemaKey = schema.get_key(key);
        try {
            const variant = new GLib.Variant(schemaKey.get_value_type().dup_string(), value);
            // GLib converts some wrong types silently ("two" to 0).
            if (JSON.stringify(variant.recursiveUnpack()) !== JSON.stringify(value))
                throw new Error('wrong type');
            if (!schemaKey.range_check(variant))
                throw new Error('out of range');
            valid.push([key, variant]);
        } catch {
            skipped.push(key);
        }
    }
    // All at once, so the extension rebuilds once.
    settings.delay();
    for (const [key, variant] of valid) {
        settings.set_value(key, variant);
        applied.push(key);
    }
    settings.apply();
    return {applied, skipped};
}
