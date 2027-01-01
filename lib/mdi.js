// SPDX-License-Identifier: GPL-2.0-or-later
//
// Material Design Icons (the "mdi:" icons of Home Assistant).
//
// The icons ship as one JSON file of SVG paths. An icon is written to the
// cache directory the first time it is needed, as a "-symbolic.svg" file so
// that GNOME Shell and GTK recolor it like the other symbolic icons.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const MDI_PREFIX = 'mdi:';
const UNLOAD_DELAY = 60; // seconds

let dataFile = null;
let cacheRoot = null;
let data = null;
// Kept when the list is freed, to find the icon files without reading it.
let version = null;
let unloadId = 0;
let keepLoaded = false;
const gicons = new Map();

/**
 * Sets where the icons are read from (the extension's icons/mdi directory)
 * and, optionally, the cache directory they are written to.
 */
export function setMdiDir(dir, cacheDir = null) {
    dataFile = GLib.build_filenamev([dir, 'mdi.json']);
    cacheRoot = cacheDir ?? GLib.build_filenamev([
        GLib.get_user_cache_dir(), 'ha-companion@rmonteil.github.io']);
    data = null;
    version = null;
    gicons.clear();
}

/** Keeps the icon list in memory (preferences); else it is freed after use. */
export function setKeepLoaded(keep) {
    keepLoaded = keep;
}

export function isMdiName(name) {
    return typeof name === 'string' && name.startsWith(MDI_PREFIX);
}

function load() {
    if (!data && dataFile) {
        try {
            const [, contents] = GLib.file_get_contents(dataFile);
            data = JSON.parse(new TextDecoder().decode(contents));
        } catch (e) {
            console.warn(`[ha-companion] Cannot load the mdi icons: ${e.message}`);
            data = {version: '', icons: {}};
        }
        version = data.version || 'unknown';
    }
    if (data && !keepLoaded) {
        // The list is large: free it when it has not been used for a while.
        if (unloadId)
            GLib.source_remove(unloadId);
        unloadId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, UNLOAD_DELAY, () => {
            unloadId = 0;
            data = null;
            return GLib.SOURCE_REMOVE;
        });
    }
    return data;
}

/** Frees the icon list and its timer (extension disabled). */
export function unloadMdi() {
    if (unloadId)
        GLib.source_remove(unloadId);
    unloadId = 0;
    data = null;
    gicons.clear();
}

/** All the icons, as [name, keywords] pairs, name without the prefix. */
export function listMdiIcons() {
    const icons = load()?.icons ?? {};
    return Object.entries(icons).map(([name, [, keywords = '']]) => [name, keywords]);
}

function cacheDir() {
    if (version === null)
        load();
    return GLib.build_filenamev([cacheRoot, `mdi-${version ?? 'unknown'}`]);
}

/**
 * The icon for "mdi:name" (or "name"), or null when there is no such icon.
 */
export function getMdiIcon(name) {
    if (!dataFile || !name)
        return null;
    const id = isMdiName(name) ? name.slice(MDI_PREFIX.length) : name;
    if (!/^[a-z0-9-]+$/.test(id))
        return null;
    if (gicons.has(id))
        return gicons.get(id);

    // The icons already used are files: the large list is only read for
    // the others.
    const dir = cacheDir();
    const file = Gio.File.new_for_path(GLib.build_filenamev([dir, `mdi-${id}-symbolic.svg`]));
    if (!file.query_exists(null)) {
        const path = load()?.icons?.[id]?.[0];
        if (!path) {
            gicons.set(id, null);
            return null;
        }
        try {
            GLib.mkdir_with_parents(dir, 0o755);
            const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" ' +
                `viewBox="0 0 24 24"><path fill="#bebebe" d="${path}"/></svg>`;
            file.replace_contents(new TextEncoder().encode(svg), null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            console.warn(`[ha-companion] Cannot write the icon ${id}: ${e.message}`);
            // Not tried again at each update.
            gicons.set(id, null);
            return null;
        }
    }
    const gicon = Gio.FileIcon.new(file);
    gicons.set(id, gicon);
    return gicon;
}
