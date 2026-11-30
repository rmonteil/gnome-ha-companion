// SPDX-License-Identifier: GPL-2.0-or-later
//
// Background effects of an entity in the top bar, played when its value
// changes. Stored in entity-overrides:
//   "sensor.power": {
//     "changeEffect": "heartbeat",   <- one of EFFECTS
//     "effectColor": "#3584e4",      <- optional
//     "effectDuration": 5,           <- seconds, 0 until the menu is opened
//     "effectRules": [               <- optional, by new value, first met wins
//       {"op": "gt", "value": "25", "changeEffect": "blink",
//        "effectColor": "#e01b24", "effectDuration": 0},
//       {"op": "eq", "value": "off", "changeEffect": ""}   <- no effect
//     ]
//   }
// The effect, color and duration above apply to the values no rule meets.

import {OPERATORS, evaluateCondition} from './conditions.js';

export const EFFECTS = Object.freeze([
    'static', 'heartbeat', 'breathing', 'blink', 'comet', 'ants', 'hue',
]);
export const DEFAULT_EFFECT_COLOR = '#3584e4';
export const DEFAULT_EFFECT_DURATION = 5;
export const MAX_EFFECT_DURATION = 3600;

/** Presets of the preferences: effect, color and duration in one click. */
export const EFFECT_PRESETS = Object.freeze([
    {id: 'alert', changeEffect: 'blink', effectColor: '#e01b24', effectDuration: 0},
    {id: 'motion', changeEffect: 'heartbeat', effectColor: '#ff7800', effectDuration: 10},
    {id: 'info', changeEffect: 'breathing', effectColor: '#3584e4', effectDuration: 5},
    {id: 'subtle', changeEffect: 'static', effectColor: '#9a9996', effectDuration: 3},
]);

const COLOR_RE = /^#([0-9a-f]{6})$/i;

/** The rules of an entity, without invalid ones. */
export function getEffectRules(override) {
    const rules = Array.isArray(override?.effectRules) ? override.effectRules : [];
    return rules.filter(rule => rule && OPERATORS.includes(rule.op) &&
        (rule.changeEffect === '' || EFFECTS.includes(rule.changeEffect)));
}

/** Whether an entity may play an effect, whatever its value. */
export function hasEffect(override) {
    return EFFECTS.includes(override?.changeEffect) ||
        getEffectRules(override).some(rule => rule.changeEffect);
}

/**
 * The effect of an entity for its current value, or null.
 *
 * @param {object} override entry of entity-overrides
 * @param {string} [entityId]
 * @param {function(string): (object|undefined)} [getEntity] for the rules
 * @returns {{type: string, rgb: number[], duration: number}|null}
 *   rgb in 0..1, duration in seconds (0: until the menu is opened)
 */
export function getEffect(override, entityId = null, getEntity = null) {
    if (entityId && getEntity) {
        for (const rule of getEffectRules(override)) {
            if (evaluateCondition({entity: entityId, op: rule.op, value: rule.value}, getEntity))
                return makeEffect(rule);
        }
    }
    return makeEffect(override);
}

export function makeEffect(spec) {
    const type = spec?.changeEffect;
    if (!EFFECTS.includes(type))
        return null;
    const match = COLOR_RE.exec(spec.effectColor ?? '') ??
        COLOR_RE.exec(DEFAULT_EFFECT_COLOR);
    const value = parseInt(match[1], 16);
    const rgb = [value >> 16, (value >> 8) & 0xff, value & 0xff].map(c => c / 255);
    let duration = Number(spec.effectDuration ?? DEFAULT_EFFECT_DURATION);
    if (!Number.isFinite(duration) || duration < 0)
        duration = DEFAULT_EFFECT_DURATION;
    return {type, rgb, duration: Math.min(Math.round(duration), MAX_EFFECT_DURATION)};
}

const bump = (x, center, width) => Math.exp(-(((x - center) / width) ** 2));

/**
 * Opacity of the background fill at time t (seconds), for the effects that
 * fill the whole block.
 */
export function effectAlpha(type, t) {
    switch (type) {
    case 'static':
    case 'hue':
        return 0.55;
    case 'heartbeat': {
        // Two beats, then a rest.
        const p = t % 1.2;
        return 0.08 + 0.62 * Math.max(bump(p, 0.1, 0.06), 0.75 * bump(p, 0.36, 0.06));
    }
    case 'breathing':
        return 0.08 + 0.55 * (0.5 - 0.5 * Math.cos(2 * Math.PI * t / 2.4));
    case 'blink':
        return t % 1 < 0.5 ? 0.65 : 0;
    case 'comet':
    case 'ants':
        return 0.12;
    default:
        return 0;
    }
}

/** The color rotated around the hue circle by `degrees`. */
export function rotateHue([r, g, b], degrees) {
    // Rotation around the grey axis of the RGB cube.
    const a = degrees * Math.PI / 180;
    const cos = Math.cos(a), sin = Math.sin(a), k = (1 - cos) / 3, s = Math.sqrt(1 / 3) * sin;
    const clamp = v => Math.min(1, Math.max(0, v));
    return [
        clamp(r * (cos + k) + g * (k - s) + b * (k + s)),
        clamp(r * (k + s) + g * (cos + k) + b * (k - s)),
        clamp(r * (k - s) + g * (k + s) + b * (cos + k)),
    ];
}

function roundedRect(cr, x, y, w, h, radius) {
    const r = Math.max(0, Math.min(radius, w / 2, h / 2));
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

/**
 * Paints an effect.
 *
 * @param {object} cr Cairo context
 * @param {object} Cairo the cairo module (for gradients)
 * @param {number} width
 * @param {number} height
 * @param {{type: string, rgb: number[]}} effect
 * @param {number} t seconds since the start
 */
export function paintEffect(cr, Cairo, width, height, effect, t) {
    const radius = Math.min(8, height / 2);
    const rgb = effect.type === 'hue' ? rotateHue(effect.rgb, t * 90) : effect.rgb;

    roundedRect(cr, 0, 0, width, height, radius);
    cr.setSourceRGBA(...rgb, effectAlpha(effect.type, t));
    cr.fillPreserve();

    if (effect.type === 'comet') {
        // A bright head with a fading tail, crossing the block.
        cr.save();
        cr.clip();
        const tail = Math.max(24, width * 0.6);
        const head = (t / 1.4 % 1) * (width + tail);
        const gradient = new Cairo.LinearGradient(head - tail, 0, head, 0);
        gradient.addColorStopRGBA(0, ...rgb, 0);
        gradient.addColorStopRGBA(0.85, ...rgb, 0.55);
        gradient.addColorStopRGBA(1, ...rgb, 0.95);
        cr.setSource(gradient);
        cr.rectangle(head - tail, 0, tail, height);
        cr.fill();
        cr.restore();
    } else if (effect.type === 'ants') {
        // A dashed outline moving around the block.
        cr.newPath();
        roundedRect(cr, 1, 1, width - 2, height - 2, radius - 1);
        cr.setSourceRGBA(...rgb, 0.95);
        cr.setLineWidth(2);
        cr.setDash([5, 4], -t * 18);
        cr.stroke();
    }
    cr.newPath();
}
