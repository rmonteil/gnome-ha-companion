// SPDX-License-Identifier: GPL-2.0-or-later
//
// Colors of the icon and text of an entity.
//
// Stored in the entity-overrides setting:
//   "sensor.temperature": {
//     "colors": {                       <- top bar, and menu unless separateColors
//       "icon": "#3584e4", "text": "",
//       "rules": [{"op": "gt", "value": "25", "icon": "#e01b24", "text": "#e01b24"}]
//     },
//     "separateColors": true,           <- default false
//     "menuColors": {...}               <- menu when separateColors
//   }
//
// The first rule met by the state of the entity replaces the base colors
// it sets.

import {OPERATORS, evaluateCondition} from './conditions.js';

const COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export function isValidColor(color) {
    return typeof color === 'string' && COLOR_RE.test(color);
}

/**
 * Whether the top bar and the menu share their colors. `menuOwn` gives the
 * menu its own colors and conditions; `separateColors` is the older flag for
 * colors only.
 */
export function hasSameColors(override) {
    return !override?.menuOwn && !override?.separateColors;
}

/** Key of the colors of a place ('panel' or 'menu') in an override. */
export function colorsKey(override, place) {
    return place === 'menu' && !hasSameColors(override) ? 'menuColors' : 'colors';
}

/**
 * Colors of an entity in the top bar ('panel') or the menu ('menu').
 *
 * @param {string} entityId
 * @param {object} override entry of entity-overrides
 * @param {string} place 'panel' or 'menu'
 * @param {function(string): (object|undefined)} getEntity
 * @returns {{icon: (string|null), text: (string|null)}}
 */
export function getEntityColors(entityId, override, place, getEntity) {
    const spec = override?.[colorsKey(override, place)];
    const colors = {icon: null, text: null};
    if (!spec || typeof spec !== 'object')
        return colors;

    if (isValidColor(spec.icon))
        colors.icon = spec.icon;
    if (isValidColor(spec.text))
        colors.text = spec.text;

    for (const rule of Array.isArray(spec.rules) ? spec.rules : []) {
        if (!rule || !OPERATORS.includes(rule.op))
            continue;
        if (!evaluateCondition({entity: entityId, op: rule.op, value: rule.value}, getEntity))
            continue;
        if (isValidColor(rule.icon))
            colors.icon = rule.icon;
        if (isValidColor(rule.text))
            colors.text = rule.text;
        break;
    }
    return colors;
}

/** Inline style for an actor, '' to restore the theme color. */
export function colorStyle(color) {
    return color ? `color: ${color};` : '';
}
