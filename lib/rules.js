// SPDX-License-Identifier: GPL-2.0-or-later
//
// Rules of an entity: "when <conditions> then <actions>", in one ordered
// list that replaces the colors, texts, effects and display conditions of
// older versions. Stored in entity-overrides:
//   "binary_sensor.entrance_motion": {
//     "visibility": "rules",        <- shown only while a rule shows it
//     "rules": [{
//       "match": "all", "conditions": [   <- as in conditions.js, op can
//         {"entity": "binary_sensor.entrance_motion", "op": "eq", "value": "on"}
//       ],                                   also be "changed"
//       "show": 60,                   <- seconds shown, 0 while met
//       "effect": {"type": "blink", "color": "#e01b24", "duration": 0},
//       "color": {"icon": "#e01b24", "text": ""},  <- "" keeps the theme
//       "text": "Motion!",            <- can use {value}, {state}, {unit}
//       "card": 30,                   <- opens the card, seconds, 0 until closed
//       "notify": true,
//       "sound": "message-new-instant",  <- see sounds.js
//       "where": {                    <- where show, color and text apply
//         "show": ["panel", "menu"],     (default both)
//         "color": ["panel", "menu"],
//         "text": ["menu"]
//       }
//     }],
//     "card": {"blocks": [...], "width": 420}   <- see card.js
//   }
//
// A rule without conditions is always met. For each property (color, text,
// effect), the highest rule met in that place wins. The effect plays in the
// top bar; the card, the notification and the sound do not depend on a
// place. Rules of
// older versions had one "places" list for the whole rule: it becomes the
// place of each of their actions. A "changed" condition is met only at
// the moment the value of its entity changes: it plays an effect or a
// sound, or opens the card, on every change.

import {
    MAX_DEPTH, MAX_VISIBLE_FOR, OPERATORS, evaluateCondition, forPlace, getConditionTree,
    isGroup,
} from './conditions.js';
import {isValidColor, hasSameColors} from './colors.js';
import {EFFECTS, getEffectRules, makeEffect} from './effects.js';
import {normalizeSound} from './sounds.js';

export const PLACES = Object.freeze(['panel', 'menu']);
/** Actions of a rule that apply in the top bar, in the menu or in both. */
export const PLACED_ACTIONS = Object.freeze(['show', 'color', 'text']);
export const RULE_OPERATORS = Object.freeze([...OPERATORS, 'changed']);
export const MAX_RULE_SECONDS = MAX_VISIBLE_FOR;

/** Fields of older versions, replaced by the rules. */
export const LEGACY_FIELDS = Object.freeze([
    'match', 'conditions', 'visibleFor', 'notify', 'popup', 'menuOwn', 'separateColors',
    'menuMatch', 'menuConditions', 'menuVisibleFor', 'colors', 'menuColors', 'stateLabels',
    'changeEffect', 'effectColor', 'effectDuration', 'effectRules',
]);

const seconds = value => {
    if (value === null || value === undefined || value === '' || value === false)
        return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n), MAX_RULE_SECONDS) : null;
};

/** The conditions of a rule, without invalid ones and empty groups. */
function cleanTree(group, depth = 0) {
    return {
        match: group?.match === 'any' ? 'any' : 'all',
        conditions: (Array.isArray(group?.conditions) ? group.conditions : [])
            .map(node => {
                if (isGroup(node))
                    return depth < MAX_DEPTH ? cleanTree(node, depth + 1) : null;
                return node && typeof node.entity === 'string' && node.entity.includes('.') &&
                    RULE_OPERATORS.includes(node.op) ? node : null;
            })
            .filter(node => node && (!isGroup(node) || node.conditions.length > 0)),
    };
}

/**
 * A rule with valid fields only.
 *
 * @param {object} rule as stored
 * @returns {object|null}
 */
export function normalizeRule(rule) {
    if (!rule || typeof rule !== 'object')
        return null;
    const tree = cleanTree(rule);
    const placesOf = (value, fallback) =>
        Array.isArray(value) ? PLACES.filter(p => value.includes(p)) : fallback;
    // Places of the whole rule, in older versions.
    const places = placesOf(rule.places, [...PLACES]);
    const out = {...tree};
    if (seconds(rule.show) !== null)
        out.show = seconds(rule.show);
    // An effect of a rule out of the top bar never played.
    const effectShown = places.includes('panel') || rule.where !== undefined;
    if (effectShown && rule.effect &&
        (rule.effect.type === '' || EFFECTS.includes(rule.effect.type))) {
        out.effect = {
            type: rule.effect.type,
            color: isValidColor(rule.effect.color) ? rule.effect.color : undefined,
            duration: seconds(rule.effect.duration) ?? undefined,
        };
    }
    if (rule.color && typeof rule.color === 'object') {
        out.color = {
            icon: isValidColor(rule.color.icon) ? rule.color.icon : '',
            text: isValidColor(rule.color.text) ? rule.color.text : '',
        };
    }
    if (typeof rule.text === 'string')
        out.text = rule.text;
    if (seconds(rule.card) !== null)
        out.card = seconds(rule.card);
    if (rule.notify)
        out.notify = true;
    if (normalizeSound(rule.sound))
        out.sound = normalizeSound(rule.sound);
    const where = {};
    for (const action of PLACED_ACTIONS) {
        if (out[action] !== undefined)
            where[action] = placesOf(rule.where?.[action], places);
    }
    if (Object.keys(where).length)
        out.where = where;
    return out;
}

/**
 * Whether an action of a rule applies in a place.
 *
 * @param {object} rule normalized
 * @param {string} action one of PLACED_ACTIONS
 * @param {string} [place] 'panel' or 'menu', any place when omitted
 * @returns {boolean}
 */
export function appliesIn(rule, action, place) {
    return rule[action] !== undefined && (!place || Boolean(rule.where?.[action]?.includes(place)));
}

// =========================================================================
// Older versions
// =========================================================================

/**
 * Rules equivalent to the settings of older versions.
 *
 * @param {object} entry entry of entity-overrides
 * @param {string} entityId
 * @returns {{rules: object[], visibility: string}}
 */
export function legacyRules(entry, entityId) {
    const rules = [];
    let visibility = '';
    const self = c => ({entity: entityId, op: c.op, value: String(c.value ?? '')});
    if (!entry || typeof entry !== 'object')
        return {rules, visibility};

    // --- Display conditions ------------------------------------------------
    const display = (override, places) => {
        const tree = getConditionTree(override);
        const rule = {...tree, places, show: seconds(override?.visibleFor) ?? 0};
        if (tree.conditions.length && entry.notify)
            rule.notify = true;
        // "Open the menu when it appears" opens the card now.
        if (tree.conditions.length && entry.popup)
            rule.card = 0;
        return {rule, empty: tree.conditions.length === 0};
    };
    if (entry.menuOwn) {
        const panel = display(entry, ['panel']);
        const menu = display(forPlace(entry, 'menu'), ['menu']);
        if (!panel.empty || !menu.empty) {
            visibility = 'rules';
            rules.push(panel.rule, menu.rule);
        }
    } else {
        const shared = display(entry, [...PLACES]);
        if (!shared.empty) {
            visibility = 'rules';
            rules.push(shared.rule);
        }
    }

    // --- Texts depending on the state ---------------------------------------
    for (const label of Array.isArray(entry.stateLabels) ? entry.stateLabels : []) {
        if (label && OPERATORS.includes(label.op) && typeof label.text === 'string')
            rules.push({match: 'all', conditions: [self(label)], places: [...PLACES], text: label.text});
    }

    // --- Colors ----------------------------------------------------------------
    const colorRules = (spec, places) => {
        if (!spec || typeof spec !== 'object')
            return;
        const base = {
            icon: isValidColor(spec.icon) ? spec.icon : '',
            text: isValidColor(spec.text) ? spec.text : '',
        };
        for (const rule of Array.isArray(spec.rules) ? spec.rules : []) {
            if (!rule || !OPERATORS.includes(rule.op))
                continue;
            // A rule kept the base color it does not set.
            rules.push({
                match: 'all', conditions: [self(rule)], places,
                color: {
                    icon: isValidColor(rule.icon) ? rule.icon : base.icon,
                    text: isValidColor(rule.text) ? rule.text : base.text,
                },
            });
        }
        if (base.icon || base.text)
            rules.push({match: 'all', conditions: [], places, color: base});
    };
    if (hasSameColors(entry)) {
        colorRules(entry.colors, [...PLACES]);
    } else {
        colorRules(entry.colors, ['panel']);
        colorRules(entry.menuColors, ['menu']);
    }

    // --- Effects, in the top bar ----------------------------------------------
    const effect = spec => ({
        type: spec.changeEffect ?? '',
        ...isValidColor(spec.effectColor) ? {color: spec.effectColor} : {},
        ...seconds(spec.effectDuration) !== null ? {duration: seconds(spec.effectDuration)} : {},
    });
    for (const rule of getEffectRules(entry))
        rules.push({match: 'all', conditions: [self(rule)], places: ['panel'], effect: effect(rule)});
    if (EFFECTS.includes(entry.changeEffect)) {
        rules.push({
            match: 'all', conditions: [{entity: entityId, op: 'changed', value: ''}],
            places: ['panel'], effect: effect(entry),
        });
    }
    return {rules, visibility};
}

/**
 * Converts an entry of older versions; entries with rules are kept.
 *
 * @param {object} entry entry of entity-overrides
 * @param {string} entityId
 * @returns {{entry: object, changed: boolean}}
 */
export function migrateEntry(entry, entityId) {
    if (!entry || typeof entry !== 'object' || !LEGACY_FIELDS.some(field => field in entry))
        return {entry, changed: false};
    const out = {...entry};
    LEGACY_FIELDS.forEach(field => delete out[field]);
    // Next to rules (a file edited by hand), the old fields are not used:
    // they are only removed.
    if (Array.isArray(entry.rules))
        return {entry: out, changed: true};
    const {rules, visibility} = legacyRules(entry, entityId);
    if (rules.length)
        out.rules = rules;
    if (visibility)
        out.visibility = visibility;
    return {entry: out, changed: true};
}

/** Converts all the overrides of older versions. */
export function migrateRules(overrides) {
    let changed = false;
    const out = {};
    for (const [id, entry] of Object.entries(overrides ?? {})) {
        const result = migrateEntry(entry, id);
        out[id] = result.entry;
        changed ||= result.changed;
    }
    return {overrides: out, changed};
}

// =========================================================================
// Evaluation
// =========================================================================

/**
 * The rules of an entity, valid fields only. Entries of older versions are
 * converted on the fly.
 *
 * @param {object} entry entry of entity-overrides
 * @param {string} entityId
 * @returns {object[]}
 */
export function getRules(entry, entityId) {
    const rules = Array.isArray(entry?.rules) ? entry.rules : migrateEntry(entry, entityId).entry?.rules;
    return (rules ?? []).map(normalizeRule).filter(Boolean);
}

/** Whether the entity is shown only while a rule shows it. */
export function shownByRules(entry, entityId) {
    const visibility = entry?.visibility ?? migrateEntry(entry, entityId).entry?.visibility;
    return visibility === 'rules';
}

function evaluateNode(node, getEntity, changed) {
    if (isGroup(node)) {
        if (node.conditions.length === 0)
            return true;
        const test = child => evaluateNode(child, getEntity, changed);
        return node.match === 'any' ? node.conditions.some(test) : node.conditions.every(test);
    }
    if (node.op === 'changed')
        return Boolean(changed?.has(node.entity));
    return evaluateCondition(node, getEntity);
}

/**
 * Whether a rule is met.
 *
 * @param {object} rule normalized
 * @param {function(string): (object|undefined)} getEntity
 * @param {Set<string>} [changed] entities whose value just changed
 * @returns {boolean}
 */
export function isRuleMet(rule, getEntity, changed = null) {
    return evaluateNode(rule, getEntity, changed);
}

/** Whether a rule has a "changed" condition. */
export function hasChangedCondition(rule) {
    const walk = node => isGroup(node) ? node.conditions.some(walk) : node.op === 'changed';
    return walk(rule);
}

/** The entities the conditions of a rule depend on. */
export function ruleEntities(rule) {
    const ids = new Set();
    const walk = node => isGroup(node) ? node.conditions.forEach(walk) : ids.add(node.entity);
    walk(rule);
    return [...ids];
}

/**
 * The color of the icon and of the text of an entity: those of the highest
 * rule met that sets a color.
 *
 * @returns {{icon: (string|null), text: (string|null)}}
 */
export function ruleColors(rules, place, getEntity) {
    const rule = rules.find(r => r.color && appliesIn(r, 'color', place) && isRuleMet(r, getEntity));
    return {icon: rule?.color.icon || null, text: rule?.color.text || null};
}

/** The text replacing the state of an entity, or null. */
export function ruleText(rules, place, getEntity) {
    const rule = rules.find(r => typeof r.text === 'string' && appliesIn(r, 'text', place) &&
        isRuleMet(r, getEntity));
    return rule ? rule.text : null;
}

/**
 * The effect to play in the top bar after a change, or null.
 *
 * @param {object[]} rules
 * @param {function(string): (object|undefined)} getEntity
 * @param {Set<string>} changed entities whose value just changed
 * @returns {{type: string, rgb: number[], duration: number}|null}
 */
export function ruleEffect(rules, getEntity, changed) {
    const rule = rules.find(r => r.effect &&
        isRuleMet(r, getEntity, changed));
    return rule ? effectOf(rule) : null;
}

/** The effect of one rule, or null for "no effect". */
export function effectOf(rule) {
    if (!rule?.effect?.type)
        return null;
    return makeEffect({
        changeEffect: rule.effect.type,
        effectColor: rule.effect.color,
        effectDuration: rule.effect.duration,
    });
}

/** Whether an entity may play an effect in the top bar. */
export function rulesHaveEffect(rules) {
    return rules.some(r => r.effect?.type);
}

/** The entities all the rules and cards of the overrides depend on. */
export function getRuleEntities(overrides, cardEntities = () => []) {
    const ids = new Set();
    for (const [id, entry] of Object.entries(overrides ?? {})) {
        for (const rule of getRules(entry, id))
            ruleEntities(rule).forEach(e => ids.add(e));
        cardEntities(entry, id).forEach(e => ids.add(e));
    }
    return [...ids];
}
