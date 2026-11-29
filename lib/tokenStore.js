// SPDX-License-Identifier: GPL-2.0-or-later
//
// Stores the Home Assistant access token in the GNOME keyring through
// libsecret, with a GSettings fallback when libsecret is not available.

let _secretPromise = null;
let _schema = null;

const ATTRIBUTES = {instance: 'default'};

function loadSecret() {
    if (!_secretPromise) {
        _secretPromise = import('gi://Secret')
            .then(module => module.default)
            .catch(e => {
                console.warn(`[ha-companion] libsecret unavailable: ${e.message}`);
                return null;
            });
    }
    return _secretPromise;
}

function getSchema(Secret) {
    if (!_schema) {
        _schema = Secret.Schema.new('org.gnome.shell.extensions.ha-companion',
            Secret.SchemaFlags.NONE,
            {instance: Secret.SchemaAttributeType.STRING});
    }
    return _schema;
}

/** @returns {Promise<boolean>} whether the keyring can be used */
export async function keyringAvailable() {
    return (await loadSecret()) !== null;
}

/**
 * @param {Gio.Settings} settings
 * @returns {Promise<string>} the stored token, or ''
 */
export async function lookupToken(settings) {
    const Secret = await loadSecret();
    if (Secret) {
        try {
            const token = await new Promise((resolve, reject) => {
                Secret.password_lookup(getSchema(Secret), ATTRIBUTES, null, (_o, res) => {
                    try {
                        resolve(Secret.password_lookup_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            if (token)
                return token;
        } catch (e) {
            console.warn(`[ha-companion] Keyring lookup failed: ${e.message}`);
        }
    }
    return settings.get_string('access-token');
}

/**
 * Saves the token (an empty token deletes it) and notifies the extension.
 *
 * @param {Gio.Settings} settings
 * @param {string} token
 * @returns {Promise<'keyring'|'settings'>} where the token was saved
 */
export async function storeToken(settings, token) {
    token = (token ?? '').trim();
    const Secret = await loadSecret();
    let where = 'settings';

    if (Secret) {
        try {
            await new Promise((resolve, reject) => {
                const callback = (_o, res) => {
                    try {
                        resolve(token
                            ? Secret.password_store_finish(res)
                            : Secret.password_clear_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                };
                if (token) {
                    Secret.password_store(getSchema(Secret), ATTRIBUTES,
                        Secret.COLLECTION_DEFAULT, 'Home Assistant access token',
                        token, null, callback);
                } else {
                    Secret.password_clear(getSchema(Secret), ATTRIBUTES, null, callback);
                }
            });
            where = 'keyring';
        } catch (e) {
            console.warn(`[ha-companion] Keyring store failed: ${e.message}`);
        }
    }

    settings.set_string('access-token', where === 'keyring' ? '' : token);
    settings.set_int('token-serial', (settings.get_int('token-serial') + 1) % 1000000);
    return where;
}
