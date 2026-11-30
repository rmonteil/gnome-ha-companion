// SPDX-License-Identifier: GPL-2.0-or-later
//
// Keyboard shortcuts running Home Assistant actions. GNOME Shell binds
// shortcuts to settings keys, so there is a fixed number of slots
// (shortcut-1 … shortcut-N, each a list of accelerators); what each slot
// does is stored in the shortcut-actions setting:
//   {"1": {"type": "toggle", "entity": "light.office"},
//    "2": {"type": "action", "action": "script.leave", "entity": "", "data": {}},
//    "3": {"type": "assist", "text": "turn off everything"},
//    "4": {"type": "menu"}}

export const SHORTCUT_SLOTS = 10;
export const SHORTCUT_TYPES = Object.freeze(['toggle', 'action', 'assist', 'menu']);

export function slotKey(slot) {
    return `shortcut-${slot}`;
}

/** The actions of the slots, without invalid entries. */
export function parseShortcutActions(text) {
    let value;
    try {
        value = JSON.parse(text || '{}');
    } catch {
        return {};
    }
    const out = {};
    for (let slot = 1; slot <= SHORTCUT_SLOTS; slot++) {
        const action = value?.[slot];
        if (action && SHORTCUT_TYPES.includes(action.type))
            out[slot] = action;
    }
    return out;
}

/**
 * The Home Assistant call of an action, or null.
 *
 * @returns {{domain: string, service: string, entityId: string|null, data: object}|null}
 */
export function serviceCall(action) {
    if (action?.type === 'toggle') {
        if (!action.entity?.includes('.'))
            return null;
        return {domain: 'homeassistant', service: 'toggle', entityId: action.entity, data: {}};
    }
    if (action?.type === 'action') {
        const match = /^([a-z0-9_]+)\.([a-z0-9_]+)$/.exec(String(action.action ?? '').trim());
        if (!match)
            return null;
        const entity = String(action.entity ?? '').trim();
        const data = action.data && typeof action.data === 'object' && !Array.isArray(action.data)
            ? action.data : {};
        return {domain: match[1], service: match[2], entityId: entity || null, data};
    }
    return null;
}

/** Whether an action has what it needs to run. */
export function isActionComplete(action) {
    switch (action?.type) {
    case 'toggle':
    case 'action':
        return serviceCall(action) !== null;
    case 'assist':
        return String(action.text ?? '').trim() !== '';
    case 'menu':
        return true;
    default:
        return false;
    }
}

/** The first slot without action, or 0 when all are used. */
export function firstFreeSlot(actions) {
    for (let slot = 1; slot <= SHORTCUT_SLOTS; slot++) {
        if (!actions[slot])
            return slot;
    }
    return 0;
}

/** Parses the JSON data of an action: an object, or null when invalid. */
export function parseActionData(text) {
    if (!String(text ?? '').trim())
        return {};
    try {
        const value = JSON.parse(text);
        return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
        return null;
    }
}
