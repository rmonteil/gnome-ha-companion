// SPDX-License-Identifier: GPL-2.0-or-later
//
// Conditional display: an entity can be shown only while other entities are
// in a given state, e.g. a camera only while motion is detected.
//
// Stored in the entity-overrides setting:
//   "camera.entrance": {
//     "conditions": [{"entity": "binary_sensor.motion", "op": "eq", "value": "on"}],
//     "match": "all" | "any",
//     "notify": true
//   }

export const OPERATORS = Object.freeze(['eq', 'ne', 'gt', 'lt']);

/**
 * @param {object} override entry of entity-overrides
 * @returns {{entity: string, op: string, value: string}[]} usable conditions
 */
export function getConditions(override) {
    const conditions = override?.conditions;
    if (!Array.isArray(conditions))
        return [];
    return conditions.filter(c =>
        c && typeof c.entity === 'string' && c.entity.includes('.') &&
        OPERATORS.includes(c.op));
}

/** Entity ids the conditions of all overrides depend on. */
export function getConditionEntities(overrides) {
    const ids = new Set();
    for (const override of Object.values(overrides ?? {})) {
        for (const condition of getConditions(override))
            ids.add(condition.entity);
    }
    return [...ids];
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
 * Whether the entity should be shown. Entities without conditions are
 * always shown.
 *
 * @param {object} override entry of entity-overrides
 * @param {function(string): (object|undefined)} getEntity
 * @returns {boolean}
 */
export function isEntityVisible(override, getEntity) {
    const conditions = getConditions(override);
    if (conditions.length === 0)
        return true;
    const results = conditions.map(c => evaluateCondition(c, getEntity));
    return override.match === 'any' ? results.some(Boolean) : results.every(Boolean);
}
