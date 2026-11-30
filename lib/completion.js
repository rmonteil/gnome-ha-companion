// SPDX-License-Identifier: GPL-2.0-or-later
//
// Suggestions of the text fields of the preferences: entities, actions and
// state values, filtered as the user types.
//
// An item is {key, label, detail}: the key is what the field receives
// (light.kitchen, light.turn_on, on), the label and the detail what the
// list shows.

export const MAX_SUGGESTIONS = 50;

const BINARY_DOMAINS = new Set([
    'binary_sensor', 'input_boolean', 'switch', 'light', 'fan', 'automation',
    'siren', 'remote', 'group',
]);

const fold = text => String(text ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/**
 * The items matching what was typed: every word must appear in the key or
 * the label. Keys starting with the text come first, then labels starting
 * with it, then the rest, each in the order given.
 */
export function matchItems(items, query, limit = MAX_SUGGESTIONS) {
    const text = fold(query).trim();
    if (!text)
        return items.slice(0, limit);
    const words = text.split(/\s+/);
    const ranked = [];
    items.forEach((item, index) => {
        const key = fold(item.key);
        const label = fold(item.label);
        if (!words.every(w => key.includes(w) || label.includes(w)))
            return;
        let rank = 2;
        if (key.startsWith(text) || key.split('.')[1]?.startsWith(text))
            rank = 0;
        else if (label.startsWith(text))
            rank = 1;
        ranked.push({item, rank, index});
    });
    ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
    return ranked.slice(0, limit).map(r => r.item);
}

/** Entities from get_states results, sorted by name. */
export function entityItems(states) {
    return [...states]
        .map(state => ({
            key: state.entity_id,
            label: state.attributes?.friendly_name || state.entity_id,
            detail: state.entity_id,
            state,
        }))
        .sort((a, b) => a.label.localeCompare(b.label));
}

/** Actions from a get_services result: {domain: {service: {name, description}}}. */
export function serviceItems(services) {
    const items = [];
    for (const [domain, list] of Object.entries(services ?? {})) {
        for (const [service, info] of Object.entries(list ?? {})) {
            const key = `${domain}.${service}`;
            items.push({key, label: info?.name || key, detail: info?.name ? key : (info?.description ?? '')});
        }
    }
    return items.sort((a, b) => a.key.localeCompare(b.key));
}

/** Values an entity can take: its state, its options, on/off… */
export function stateItems(state, domain = state?.entity_id?.split('.')[0]) {
    const values = [];
    const add = value => {
        if (value !== undefined && value !== null && value !== '' && !values.includes(String(value)))
            values.push(String(value));
    };
    add(state?.state);
    for (const option of Array.isArray(state?.attributes?.options) ? state.attributes.options : [])
        add(option);
    if (BINARY_DOMAINS.has(domain)) {
        add('on');
        add('off');
    }
    const extra = {
        lock: ['locked', 'unlocked', 'open', 'jammed'],
        cover: ['open', 'closed', 'opening', 'closing'],
        person: ['home', 'not_home'],
        device_tracker: ['home', 'not_home'],
        alarm_control_panel: ['disarmed', 'armed_home', 'armed_away', 'armed_night', 'triggered'],
        climate: Array.isArray(state?.attributes?.hvac_modes) ? state.attributes.hvac_modes : [],
        media_player: ['playing', 'paused', 'idle', 'off'],
        sun: ['above_horizon', 'below_horizon'],
    }[domain] ?? [];
    extra.forEach(add);
    add('unavailable');
    add('unknown');
    return values.map(value => ({key: value, label: value, detail: ''}));
}

/**
 * For fields holding several values separated by commas: the part being
 * typed, and how to put a picked value in its place.
 */
export function lastSegment(text) {
    const index = text.lastIndexOf(',');
    const head = index < 0 ? '' : `${text.slice(0, index + 1)} `;
    return {
        query: text.slice(index + 1).trim(),
        replace: value => `${head.replace(/,\s*$/, ', ')}${value}`,
    };
}
