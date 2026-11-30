// SPDX-License-Identifier: GPL-2.0-or-later
//
// The list of entities of the preferences: one ordered list (entity-order)
// and, for each entity, whether it is shown in the top bar (panel-entities)
// and in the menu (menu-entities). The extension reads the two lists, which
// the preferences keep sorted in the order of the list.
//
// In the overrides, the menu shares the colors and the display conditions of
// the top bar, unless `menuOwn` is set: the menu then uses menuColors,
// menuMatch, menuConditions and menuVisibleFor.

import {MENU_CONDITION_FIELDS} from './conditions.js';

const MENU_FIELDS = Object.freeze({colors: 'menuColors', ...MENU_CONDITION_FIELDS});

/** `list` sorted in the order of `order`, unknown ids last. */
export function sortByOrder(list, order) {
    const index = new Map(order.map((id, i) => [id, i]));
    return list
        .map((id, i) => [id, index.get(id) ?? order.length + i])
        .sort((a, b) => a[1] - b[1])
        .map(([id]) => id);
}

/**
 * The list of entities with the entities of the top bar and of the menu
 * that are not in it yet: those of the top bar first, in their order, then
 * those only in the menu.
 */
export function reconcileOrder(order, panel, menu) {
    const out = [...new Set(order)];
    for (const id of [...panel, ...menu]) {
        if (!out.includes(id))
            out.push(id);
    }
    return out;
}

/** Gives the menu its own settings, starting from those of the top bar. */
export function splitMenuSettings(entry) {
    const out = {...entry, menuOwn: true};
    for (const [field, menuField] of Object.entries(MENU_FIELDS)) {
        if (out[menuField] === undefined && entry[field] !== undefined)
            out[menuField] = JSON.parse(JSON.stringify(entry[field]));
    }
    delete out.separateColors;
    return out;
}

/** The menu shares the settings of the top bar again. */
export function joinMenuSettings(entry) {
    const out = {...entry};
    for (const menuField of Object.values(MENU_FIELDS))
        delete out[menuField];
    delete out.menuOwn;
    delete out.separateColors;
    return out;
}

/**
 * For an entity no longer in the top bar: the settings of the menu become
 * the only ones.
 */
export function foldMenuSettings(entry) {
    if (!entry.menuOwn && !entry.separateColors)
        return entry;
    const out = {...entry};
    const fields = entry.menuOwn ? MENU_FIELDS : {colors: 'menuColors'};
    for (const [field, menuField] of Object.entries(fields)) {
        if (entry[menuField] === undefined)
            delete out[field];
        else
            out[field] = entry[menuField];
    }
    return joinMenuSettings(out);
}

/**
 * Converts the overrides of older versions: `separateColors` (own colors
 * in the menu) becomes `menuOwn`, the menu keeping the conditions it had.
 *
 * @param {object} overrides entity-overrides
 * @param {string[]} panel entities of the top bar
 * @returns {{overrides: object, changed: boolean}}
 */
export function migrateOverrides(overrides, panel) {
    let changed = false;
    const out = {};
    for (const [id, entry] of Object.entries(overrides)) {
        if (entry?.separateColors && !entry.menuOwn) {
            changed = true;
            out[id] = panel.includes(id) ? splitMenuSettings(entry) : foldMenuSettings(entry);
        } else {
            out[id] = entry;
        }
    }
    return {overrides: out, changed};
}
