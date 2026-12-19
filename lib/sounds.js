// SPDX-License-Identifier: GPL-2.0-or-later
//
// Sounds played by the rules. A rule stores one string in "sound":
//   "message-new-instant"            <- a sound of the desktop sound theme
//   "/home/me/Music/doorbell.ogg"    <- a file ("~/" is the home folder)
// The sounds of the theme are found like the freedesktop sound theme
// specification says: <data dir>/sounds/<theme>/stereo/<name>.<ext>,
// then the themes it inherits, then "freedesktop".

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const SOUND_EXTENSIONS = Object.freeze(['oga', 'ogg', 'wav']);
export const FALLBACK_THEME = 'freedesktop';
/** Sound of a new rule, when the theme has it. */
export const DEFAULT_SOUND = 'message-new-instant';

const THEME_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Whether a sound is a file rather than a sound of the theme. */
export function isSoundFile(sound) {
    return typeof sound === 'string' && (sound.startsWith('/') || sound.startsWith('~/'));
}

/**
 * The sound of a rule, or null when it is not valid.
 *
 * @param {*} sound as stored
 * @returns {string|null}
 */
export function normalizeSound(sound) {
    if (typeof sound !== 'string')
        return null;
    const value = sound.trim();
    if (isSoundFile(value))
        return value.length > 2 ? value : null;
    return THEME_NAME.test(value) ? value : null;
}

/** The path of a sound file, with "~/" expanded. */
export function soundPath(sound) {
    return sound.startsWith('~/') ? GLib.build_filenamev([GLib.get_home_dir(), sound.slice(2)]) : sound;
}

/**
 * A readable name: "message-new-instant" gives "Message new instant", a
 * file gives its name without extension.
 */
export function soundLabel(sound) {
    if (!sound)
        return '';
    const base = isSoundFile(sound) ? GLib.path_get_basename(sound).replace(/\.[^.]+$/, '') : sound;
    const words = base.replace(/[-_.]+/g, ' ').trim();
    return words ? words[0].toUpperCase() + words.slice(1) : sound;
}

/** The folders where sound themes are installed, most important first. */
export function soundDirs() {
    return [GLib.get_user_data_dir(), ...GLib.get_system_data_dirs()]
        .map(dir => GLib.build_filenamev([dir, 'sounds']));
}

function readInherits(themeDir) {
    try {
        const keyFile = new GLib.KeyFile();
        keyFile.load_from_file(GLib.build_filenamev([themeDir, 'index.theme']), GLib.KeyFileFlags.NONE);
        return keyFile.get_string('Sound Theme', 'Inherits').split(/[,;]/)
            .map(s => s.trim()).filter(Boolean);
    } catch {
        return [];
    }
}

/**
 * The themes to search, in order: the theme, the themes it inherits, then
 * "freedesktop".
 *
 * @param {string} theme
 * @param {string[]} [dirs] see soundDirs()
 * @returns {string[]}
 */
export function themeChain(theme, dirs = soundDirs()) {
    const chain = [];
    const add = name => {
        if (!THEME_NAME.test(name ?? '') || chain.includes(name) || chain.length > 8)
            return;
        chain.push(name);
        for (const dir of dirs) {
            const themeDir = GLib.build_filenamev([dir, name]);
            if (GLib.file_test(themeDir, GLib.FileTest.IS_DIR)) {
                readInherits(themeDir).forEach(add);
                break;
            }
        }
    };
    add(theme);
    add(FALLBACK_THEME);
    return chain;
}

function listDir(path) {
    const names = [];
    try {
        const enumerator = Gio.File.new_for_path(path).enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NONE, null);
        for (let info = enumerator.next_file(null); info; info = enumerator.next_file(null))
            names.push(info.get_name());
        enumerator.close(null);
    } catch {
        // No such folder.
    }
    return names;
}

/**
 * The sounds of a theme and of the themes it inherits, sorted.
 *
 * @param {string} theme
 * @param {string[]} [dirs] see soundDirs()
 * @returns {string[]} sound names
 */
export function listThemeSounds(theme, dirs = soundDirs()) {
    const names = new Set();
    for (const name of themeChain(theme, dirs)) {
        for (const dir of dirs) {
            for (const file of listDir(GLib.build_filenamev([dir, name, 'stereo']))) {
                const match = file.match(/^(.+)\.([a-z0-9]+)$/);
                if (match && SOUND_EXTENSIONS.includes(match[2]))
                    names.add(match[1]);
            }
        }
    }
    return [...names].sort();
}

/**
 * The file of a sound: the file itself, or the file of a sound of the
 * theme. Null when it cannot be found.
 *
 * @param {string} sound
 * @param {string} theme
 * @param {string[]} [dirs] see soundDirs()
 * @returns {string|null}
 */
export function findSoundFile(sound, theme, dirs = soundDirs()) {
    if (isSoundFile(sound)) {
        const path = soundPath(sound);
        return GLib.file_test(path, GLib.FileTest.IS_REGULAR) ? path : null;
    }
    for (const name of themeChain(theme, dirs)) {
        for (const dir of dirs) {
            for (const ext of SOUND_EXTENSIONS) {
                const path = GLib.build_filenamev([dir, name, 'stereo', `${sound}.${ext}`]);
                if (GLib.file_test(path, GLib.FileTest.IS_REGULAR))
                    return path;
            }
        }
    }
    return null;
}

/** The sound theme of the desktop. */
export function desktopSoundTheme() {
    try {
        return new Gio.Settings({schema_id: 'org.gnome.desktop.sound'}).get_string('theme-name') ||
            FALLBACK_THEME;
    } catch {
        return FALLBACK_THEME;
    }
}
