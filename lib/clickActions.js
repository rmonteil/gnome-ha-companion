// SPDX-License-Identifier: GPL-2.0-or-later
//
// What a click on an entity does, set separately for the top bar and for
// the menu. Stored in entity-overrides:
//   "sensor.power": {
//     "panelClick": {"type": "url", "url": "/energy"},
//     "menuClick": {"type": "action", "action": "input_number.set_value",
//                   "target": "self", "data": {"value": 20}}
//   }
// Types:
//   default  top bar: open the menu; menu: toggle, run or show the history
//   card     open the card of the entity (see card.js)
//   none     nothing
//   toggle   homeassistant.toggle on the entity
//   history  history of the entity in Home Assistant
//   url      a page of Home Assistant ("/lovelace/energy") or any URL
//   action   any action, on this entity, another one ("entity") or none

export const CLICK_FIELDS = Object.freeze({panel: 'panelClick', menu: 'menuClick'});
export const CLICK_TYPES = Object.freeze(['default', 'card', 'none', 'toggle', 'history', 'url', 'action']);
export const CLICK_TARGETS = Object.freeze(['self', 'other', 'none']);

const SERVICE_RE = /^([a-z0-9_]+)\.([a-z0-9_]+)$/;

/** The click action of an entity in a place, normalized; null for default. */
export function getClickAction(override, place) {
    const action = override?.[CLICK_FIELDS[place]];
    if (!action || !CLICK_TYPES.includes(action.type) || action.type === 'default')
        return null;
    return {
        type: action.type,
        url: String(action.url ?? '').trim(),
        action: String(action.action ?? '').trim(),
        target: CLICK_TARGETS.includes(action.target) ? action.target : 'self',
        entity: String(action.entity ?? '').trim(),
        data: action.data && typeof action.data === 'object' && !Array.isArray(action.data)
            ? action.data : {},
    };
}

/** Whether a URL is a path of Home Assistant or an absolute URL. */
export function isValidClickUrl(url) {
    return /^\//.test(url) || /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(url);
}

/**
 * The web page to open for a URL received from Home Assistant, in a
 * notification for example.
 *
 * @param {*} target an http(s) URL, or a path of Home Assistant
 * @param {string} baseUrl the URL of Home Assistant
 * @returns {string|null} null when it is not a web page
 */
export function webUrl(target, baseUrl) {
    const url = typeof target === 'string' ? target.trim() : '';
    if (!url || /[\s\x00-\x1f]/.test(url))
        return null;
    if (/^https?:\/\/[^/]/i.test(url))
        return url;
    // "scheme:", or "//host" that a browser reads as another server.
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//') || !baseUrl)
        return null;
    return `${baseUrl.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`;
}

/**
 * What to do for a click.
 *
 * @returns {{kind: 'default'}|{kind: 'none'}|{kind: 'card'}|{kind: 'open', url: string}|
 *   {kind: 'call', domain: string, service: string, entityId: string|null, data: object}}
 */
export function resolveClick(action, entityId) {
    switch (action?.type) {
    case 'none':
        return {kind: 'none'};
    case 'card':
        return {kind: 'card'};
    case 'toggle':
        return {kind: 'call', domain: 'homeassistant', service: 'toggle', entityId, data: {}};
    case 'history':
        return {kind: 'open', url: `/history?entity_id=${encodeURIComponent(entityId)}`};
    case 'url':
        // An incomplete action does nothing rather than the default, so
        // that a click never does something unexpected.
        return isValidClickUrl(action.url) ? {kind: 'open', url: action.url} : {kind: 'none'};
    case 'action': {
        const match = SERVICE_RE.exec(action.action);
        if (!match)
            return {kind: 'none'};
        const target = {self: entityId, other: action.entity || null, none: null}[action.target];
        return {kind: 'call', domain: match[1], service: match[2], entityId: target ?? null,
            data: action.data ?? {}};
    }
    default:
        return {kind: 'default'};
    }
}
