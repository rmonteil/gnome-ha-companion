// SPDX-License-Identifier: GPL-2.0-or-later
//
// Conditional display: an entity can be shown only while other entities are
// in a given state, e.g. a camera only while motion is detected.
//
// Stored in the entity-overrides setting:
//   "camera.entrance": {
//     "match": "all" | "any",
//     "conditions": [
//       {"entity": "binary_sensor.motion", "op": "eq", "value": "on"},
//       {"match": "any", "conditions": [...]}     <- nested group
//     ],
//     "notify": true,
//     "visibleFor": 30,         <- optional, seconds
//     "menuOwn": true,          <- the menu has its own conditions:
//     "menuMatch": "all", "menuConditions": [...], "menuVisibleFor": 10
//   }
//
// A condition compares the state of an entity; a group combines its
// conditions and groups with "all" (and) or "any" (or).
//
// Without "visibleFor", the entity stays shown as long as the conditions are
// met. With it, the entity is shown for that many seconds once the conditions
// become met, then hidden until they become met again.

export const OPERATORS = Object.freeze(['eq', 'ne', 'gt', 'lt']);
export const MAX_DEPTH = 5;

export function isGroup(node) {
    return Boolean(node) && Array.isArray(node.conditions);
}

export function isValidCondition(node) {
    return Boolean(node) && typeof node.entity === 'string' && node.entity.includes('.') &&
        OPERATORS.includes(node.op);
}

/**
 * The group of conditions of an entity, without invalid conditions and
 * empty groups.
 *
 * @param {object} override entry of entity-overrides
 * @returns {{match: string, conditions: object[]}}
 */
export function getConditionTree(override) {
    const clean = (group, depth) => ({
        match: group.match === 'any' ? 'any' : 'all',
        conditions: (Array.isArray(group.conditions) ? group.conditions : [])
            .map(node => {
                if (isGroup(node))
                    return depth < MAX_DEPTH ? clean(node, depth + 1) : null;
                return isValidCondition(node) ? node : null;
            })
            .filter(node => node && (!isGroup(node) || node.conditions.length > 0)),
    });
    return clean({match: override?.match, conditions: override?.conditions}, 0);
}

/**
 * All the conditions of an entity, groups flattened.
 *
 * @param {object} override entry of entity-overrides
 * @returns {{entity: string, op: string, value: string}[]} usable conditions
 */
export function getConditions(override) {
    const out = [];
    const walk = group => group.conditions.forEach(node =>
        isGroup(node) ? walk(node) : out.push(node));
    walk(getConditionTree(override));
    return out;
}

/** Entity ids the conditions of all overrides depend on. */
export function getConditionEntities(overrides) {
    const ids = new Set();
    for (const override of Object.values(overrides ?? {})) {
        for (const place of ['panel', 'menu']) {
            for (const condition of getConditions(forPlace(override, place)))
                ids.add(condition.entity);
        }
    }
    return [...ids];
}

/** Fields of the conditions of the menu, when it has its own. */
export const MENU_CONDITION_FIELDS = Object.freeze({
    match: 'menuMatch', conditions: 'menuConditions', visibleFor: 'menuVisibleFor',
});

/**
 * The override as seen from a place: for the menu of an entity with its own
 * settings (menuOwn), the menu conditions replace the shared ones.
 *
 * @param {object} override entry of entity-overrides
 * @param {string} place 'panel' or 'menu'
 * @returns {object}
 */
export function forPlace(override, place) {
    if (place !== 'menu' || !override?.menuOwn)
        return override;
    const view = {...override};
    for (const [field, menuField] of Object.entries(MENU_CONDITION_FIELDS))
        view[field] = override[menuField];
    return view;
}

/**
 * Evaluates one condition against the current entity states.
 *
 * @param {{entity: string, op: string, value: string}} condition
 * @param {function(string): (object|undefined)} getEntity
 * @returns {boolean}
 */
export function evaluateCondition(condition, getEntity) {
    const entity = getEntity(condition.entity);
    if (!entity)
        return false;

    const state = String(entity.state ?? '');
    // Several values can be given, separated by commas: "home, work".
    const expected = String(condition.value ?? '')
        .split(',').map(v => v.trim()).filter(v => v !== '');

    switch (condition.op) {
    case 'eq':
        return expected.some(v => v.toLowerCase() === state.toLowerCase());
    case 'ne':
        return !expected.some(v => v.toLowerCase() === state.toLowerCase());
    case 'gt':
    case 'lt': {
        const value = Number(state);
        const limit = Number(expected[0]);
        if (state === '' || !Number.isFinite(value) || !Number.isFinite(limit))
            return false;
        return condition.op === 'gt' ? value > limit : value < limit;
    }
    default:
        return false;
    }
}

/**
 * Evaluates a group of conditions. An empty group is met.
 *
 * @param {{match: string, conditions: object[]}} group
 * @param {function(string): (object|undefined)} getEntity
 * @returns {boolean}
 */
export function evaluateGroup(group, getEntity) {
    if (group.conditions.length === 0)
        return true;
    const test = node => isGroup(node)
        ? evaluateGroup(node, getEntity)
        : evaluateCondition(node, getEntity);
    return group.match === 'any' ? group.conditions.some(test) : group.conditions.every(test);
}

/**
 * Whether the entity should be shown. Entities without conditions are
 * always shown.
 *
 * @param {object} override entry of entity-overrides
 * @param {function(string): (object|undefined)} getEntity
 * @returns {boolean}
 */
export function isEntityVisible(override, getEntity) {
    return evaluateGroup(getConditionTree(override), getEntity);
}

export const MAX_VISIBLE_FOR = 24 * 3600;

/**
 * How long the entity stays shown once its conditions are met.
 *
 * @param {object} override entry of entity-overrides
 * @returns {number} seconds, 0 for as long as the conditions are met
 */
export function getVisibleFor(override) {
    const value = Number(override?.visibleFor);
    if (!Number.isInteger(value) || value <= 0 || getConditions(override).length === 0)
        return 0;
    return Math.min(value, MAX_VISIBLE_FOR);
}

/** Remembers since when the conditions of each entity are met. */
export class DisplayTimer {
    constructor() {
        this._since = new Map();
    }

    /**
     * @param {string} id entity
     * @param {boolean} met whether its conditions are met
     * @param {number} duration seconds from getVisibleFor()
     * @param {number} now monotonic time in microseconds
     * @returns {{visible: boolean, remaining: number}} remaining in microseconds
     */
    check(id, met, duration, now) {
        if (!met) {
            this._since.delete(id);
            return {visible: false, remaining: 0};
        }
        if (!duration) {
            this._since.delete(id);
            return {visible: true, remaining: 0};
        }
        if (!this._since.has(id))
            this._since.set(id, now);
        const remaining = Math.max(0, this._since.get(id) + duration * 1000000 - now);
        return {visible: remaining > 0, remaining};
    }

    clear() {
        this._since.clear();
    }
}
