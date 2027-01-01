// SPDX-License-Identifier: GPL-2.0-or-later
//
// Keeps the settings in a JSON file (~/.config/ha-companion/config.json by
// default) that users can version, in git for example. The extension keeps
// using GSettings; this class mirrors it both ways:
//
// - a change in the preferences rewrites the file;
// - a change of the file (edited by hand, git pull) is applied at once, the
//   keys missing from the file going back to their default.
//
// The checksums of the file and of the settings at the last sync are kept in
// the config-file-synced key, so that changes made while the extension was
// off are not lost: at start, the side that changed since is copied to the
// other one, the file winning when both changed. A file that cannot be read
// is never overwritten.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    SKIPPED_KEYS, exportConfig, importConfig, normalizeConfig,
} from './configFile.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');
Gio._promisify(Gio.File.prototype, 'query_info_async');

const DELAY_MS = 300;

/**
 * The path of the configuration file.
 *
 * @param {string} setting value of the config-file key, '' for the default
 * @returns {string}
 */
export function configFilePath(setting) {
    if (!setting)
        return GLib.build_filenamev([GLib.get_user_config_dir(), 'ha-companion', 'config.json']);
    if (setting === '~' || setting.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), setting.slice(1)]);
    return setting;
}

function checksum(text) {
    return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, text, -1);
}

export class ConfigSync {
    /**
     * @param {object} params
     * @param {Gio.Settings} params.settings
     * @param {Function} params.onError called with a message when the file
     *   cannot be read, or with the keys of the file that were not applied
     */
    constructor({settings, onError}) {
        this._settings = settings;
        this._onError = onError;
        this._timeoutId = 0;
        this._running = false;
        this._pending = false;
        this._lastError = '';
        this._cancellable = new Gio.Cancellable();
        this._settingsId = settings.connect('changed', (_s, key) => {
            if (key === 'config-file')
                this._watch();
            else if (!SKIPPED_KEYS.has(key))
                this._schedule();
        });
        this._watch();
    }

    get path() {
        return configFilePath(this._settings.get_string('config-file'));
    }

    _watch() {
        this._monitor?.cancel();
        this._monitor = null;
        const file = Gio.File.new_for_path(this.path);
        this._lastError = '';
        this._resolve(file).then(target => {
            if (!this._settings)
                return;
            // Follow the target of a symbolic link, into a git repository
            // for example.
            this._file = target;
            this._monitor?.cancel();
            this._monitor = target.monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._monitor.connect('changed', () => this._schedule());
            this._sync();
        }).catch(e => {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e);
        });
    }

    async _resolve(file) {
        for (let i = 0; i < 8; i++) {
            let info;
            try {
                // eslint-disable-next-line no-await-in-loop
                info = await file.query_info_async('standard::is-symlink,standard::symlink-target',
                    Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_DEFAULT, this._cancellable);
            } catch (e) {
                if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    return file;
                throw e;
            }
            if (!info.get_is_symlink())
                return file;
            file = file.get_parent().resolve_relative_path(info.get_symlink_target());
        }
        return file;
    }

    _schedule() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DELAY_MS, () => {
            this._timeoutId = 0;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _sync() {
        if (!this._file)
            return;
        if (this._running) {
            this._pending = true;
            return;
        }
        this._running = true;
        try {
            await this._syncOnce();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._error(e.message);
        } finally {
            this._running = false;
        }
        if (this._pending && this._settings) {
            this._pending = false;
            this._sync();
        }
    }

    async _syncOnce() {
        const file = this._file;
        let text = null;
        try {
            const [bytes] = await file.load_contents_async(this._cancellable);
            text = new TextDecoder().decode(bytes);
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                throw e;
        }
        if (!this._settings || file !== this._file)
            return;

        const settingsText = exportConfig(this._settings);
        const settingsSum = checksum(settingsText);
        const [lastFile = '', lastSettings = ''] = this._settings.get_string('config-file-synced').split(':');

        if (text === null) {
            // No file yet, or deleted: written from the settings.
            await this._write(file, settingsText);
            return;
        }

        let fileSum;
        try {
            fileSum = checksum(normalizeConfig(text));
        } catch (e) {
            // Left as it is, to be fixed by hand.
            this._error(e.message);
            return;
        }
        this._lastError = '';

        if (fileSum === lastFile && settingsSum === lastSettings)
            return;
        if (fileSum === settingsSum) {
            this._saveSums(fileSum, settingsSum);
        } else if (fileSum === lastFile) {
            // Only the settings changed.
            await this._write(file, settingsText);
        } else {
            // The file changed: it wins.
            const skipped = importConfig(this._settings, text, {resetMissing: true})
                .skipped.filter(key => !SKIPPED_KEYS.has(key));
            this._saveSums(fileSum, checksum(exportConfig(this._settings)));
            if (skipped.length > 0)
                this._error(skipped.join(', '), skipped);
        }
    }

    async _write(file, text) {
        let created = false;
        try {
            created = file.get_parent().make_directory_with_parents(null);
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                throw e;
        }
        await file.replace_contents_bytes_async(new GLib.Bytes(new TextEncoder().encode(text)),
            null, false, Gio.FileCreateFlags.PRIVATE, this._cancellable);
        if (!this._settings)
            return;
        this._saveSums(checksum(text), checksum(text));
        this._lastError = '';
        // A monitor cannot follow a file whose folder did not exist.
        if (created)
            this._watch();
    }

    _saveSums(fileSum, settingsSum) {
        const value = `${fileSum}:${settingsSum}`;
        if (this._settings.get_string('config-file-synced') !== value)
            this._settings.set_string('config-file-synced', value);
    }

    _error(message, skipped = null) {
        // Once for the same problem.
        if (message === this._lastError)
            return;
        this._lastError = message;
        console.warn(`[ha-companion] Configuration file ${this._file?.get_path()}: ${message}`);
        this._onError?.(this._file?.get_path() ?? '', message, skipped);
    }

    destroy() {
        this._cancellable.cancel();
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        this._monitor?.cancel();
        this._monitor = null;
        this._settings.disconnect(this._settingsId);
        this._settings = null;
        this._file = null;
    }
}
