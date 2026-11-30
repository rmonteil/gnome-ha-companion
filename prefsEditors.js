// SPDX-License-Identifier: GPL-2.0-or-later
//
// Editors of the preferences window: display conditions (with nested
// and/or groups) and colors of an entity.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    MAX_DEPTH, MAX_VISIBLE_FOR, MENU_CONDITION_FIELDS, OPERATORS, getConditionTree, getVisibleFor,
    isGroup,
} from './lib/conditions.js';
import {isValidColor} from './lib/colors.js';
import {
    applyEntryRow, completeActions, completeEntities, completeStates,
} from './prefsCompletion.js';
import {
    CLICK_FIELDS, CLICK_TARGETS, CLICK_TYPES, getClickAction, isValidClickUrl,
} from './lib/clickActions.js';
import {
    DEFAULT_EFFECT_COLOR, DEFAULT_EFFECT_DURATION, EFFECTS, MAX_EFFECT_DURATION,
} from './lib/effects.js';
import {fmt, getEntityName} from './lib/entities.js';

const INDENT = 24;


function operatorLabels() {
    return [_('is'), _('is not'), _('is above'), _('is below')];
}

function button(iconName, tooltip, callback) {
    const b = new Gtk.Button({
        icon_name: iconName,
        tooltip_text: tooltip,
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
    b.connect('clicked', callback);
    return b;
}

function dropDown(labels, selected) {
    const d = Gtk.DropDown.new_from_strings(labels);
    d.selected = Math.max(0, selected);
    d.valign = Gtk.Align.CENTER;
    return d;
}

function line(depth) {
    return new Gtk.Box({
        spacing: 6,
        margin_start: 12 + depth * INDENT,
        margin_end: 12,
        margin_top: 6,
        margin_bottom: 6,
    });
}

/** Calls `callback` once typing has paused. */
function debouncer(widget, callback, delay = 600) {
    let id = 0;
    widget.connect('destroy', () => {
        if (id) {
            GLib.source_remove(id);
            id = 0;
            callback();
        }
    });
    return () => {
        if (id)
            GLib.source_remove(id);
        id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            id = 0;
            callback();
            return GLib.SOURCE_REMOVE;
        });
    };
}

/** Clears a box. */
function clear(box) {
    let child;
    while ((child = box.get_first_child()))
        box.remove(child);
}

// =========================================================================
// Display conditions
// =========================================================================

/** Copy of a tree, for editing. */
function cloneGroup(group) {
    return {
        match: group.match === 'any' ? 'any' : 'all',
        conditions: (Array.isArray(group.conditions) ? group.conditions : [])
            .filter(Boolean)
            .map(node => isGroup(node)
                ? cloneGroup(node)
                : {entity: node.entity ?? '', op: node.op ?? 'eq', value: node.value ?? ''}),
    };
}

/** Tree as saved: without blank conditions and empty groups. */
function cleanGroup(group) {
    return {
        match: group.match,
        conditions: group.conditions
            .map(node => isGroup(node)
                ? cleanGroup(node)
                : {entity: node.entity.trim(), op: node.op, value: node.value.trim()})
            .filter(node => isGroup(node) ? node.conditions.length > 0 : node.entity !== ''),
    };
}

function countConditions(group) {
    return group.conditions.reduce((n, node) =>
        n + (isGroup(node) ? countConditions(node) : 1), 0);
}

/**
 * Rows editing the display conditions of an entity, in a preferences group.
 *
 * @param {object} ctx {getOverrides, setOverride, states}
 * @param {Adw.PreferencesGroup} group
 * @param {string} entityId
 */
export function addConditionRows(ctx, group, entityId, {menu = false} = {}) {
    const fields = menu ? MENU_CONDITION_FIELDS
        : {match: 'match', conditions: 'conditions', visibleFor: 'visibleFor'};
    const stored = ctx.getOverrides()[entityId] ?? {};
    const override = {
        ...stored,
        match: stored[fields.match],
        conditions: stored[fields.conditions],
        visibleFor: stored[fields.visibleFor],
    };
    const tree = cloneGroup({match: override.match, conditions: override.conditions});

    group.title = _('Display conditions');
    group.description = _('Show this entity only while other entities are in a given state, e.g. a camera while motion is detected');
    const header = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
    group.set_header_suffix(header);

    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, margin_bottom: 6});
    const treeRow = new Gtk.ListBoxRow({activatable: false, child: box});
    group.add(treeRow);

    const notifyRow = new Adw.SwitchRow({
        title: _('Notify when it appears'),
        active: Boolean(override.notify),
    });
    notifyRow.connect('notify::active', () =>
        ctx.setOverride(entityId, 'notify', notifyRow.active));
    group.add(notifyRow);

    const durationRow = new Adw.ComboRow({
        title: _('Display time'),
        model: Gtk.StringList.new([
            _('As long as the conditions are met'), _('A set time'),
        ]),
        selected: override.visibleFor > 0 ? 1 : 0,
    });
    group.add(durationRow);
    const secondsRow = new Adw.SpinRow({
        title: _('Seconds'),
        subtitle: _('Counted from when the conditions become met. It shows again the next time they do.'),
        adjustment: new Gtk.Adjustment({
            lower: 1, upper: MAX_VISIBLE_FOR, step_increment: 5, page_increment: 60,
            value: override.visibleFor > 0 ? override.visibleFor : 30,
        }),
    });
    group.add(secondsRow);
    const saveDuration = () => {
        secondsRow.visible = durationRow.visible && durationRow.selected === 1;
        ctx.setOverride(entityId, fields.visibleFor,
            durationRow.selected === 1 ? Math.round(secondsRow.value) : null);
    };
    durationRow.connect('notify::selected', saveDuration);
    secondsRow.connect('notify::value', saveDuration);

    const popupRow = new Adw.SwitchRow({
        title: _('Open the menu when it appears'),
        subtitle: _('Only for entities shown in the menu'),
        active: Boolean(override.popup),
    });
    popupRow.connect('notify::active', () =>
        ctx.setOverride(entityId, 'popup', popupRow.active));
    group.add(popupRow);

    const saveNow = () => {
        const clean = cleanGroup(tree);
        ctx.setOverride(entityId, fields.conditions, clean.conditions);
        ctx.setOverride(entityId, fields.match, clean.match === 'any' ? 'any' : '');
    };
    // Typing would otherwise resubscribe the extension on every key.
    const save = debouncer(treeRow, saveNow);

    let focusNext = null;
    const rebuild = () => {
        clear(box);
        renderGroup(tree, 0, null);
        treeRow.visible = tree.conditions.length > 0;
        durationRow.visible = countConditions(tree) > 0;
        // Notifications are set once, with the shared conditions.
        notifyRow.visible = popupRow.visible = durationRow.visible && !menu;
        secondsRow.visible = durationRow.visible && durationRow.selected === 1;
    };
    const change = (structural = false) => {
        if (structural) {
            rebuild();
            saveNow();
        } else {
            save();
        }
    };

    const addCondition = group => {
        const condition = {entity: '', op: 'eq', value: 'on'};
        group.conditions.push(condition);
        focusNext = condition;
        change(true);
    };
    const addGroup = group => {
        const sub = {match: 'any', conditions: [{entity: '', op: 'eq', value: 'on'}]};
        group.conditions.push(sub);
        focusNext = sub.conditions[0];
        change(true);
    };

    const addButtons = (target, group, depth) => {
        target.append(button('list-add-symbolic', _('Add a condition'), () => addCondition(group)));
        if (depth < MAX_DEPTH) {
            target.append(button('view-list-bullet-symbolic', _('Add a group of conditions'),
                () => addGroup(group)));
        }
    };
    header.append(button('view-list-bullet-symbolic', _('Add a group of conditions'),
        () => addGroup(tree)));
    header.append(button('list-add-symbolic', _('Add a condition'), () => addCondition(tree)));

    const matchDropDown = group => {
        const d = dropDown([_('all of'), _('any of')], group.match === 'any' ? 1 : 0);
        d.connect('notify::selected', () => {
            group.match = d.selected === 1 ? 'any' : 'all';
            change();
        });
        return d;
    };

    function renderGroup(group, depth, parent) {
        // Header of the group: how its conditions combine.
        if (parent || group.conditions.length > 1) {
            const head = line(depth);
            head.append(new Gtk.Label({
                label: parent ? _('Group: when') : _('Show when'),
                css_classes: parent ? ['heading'] : [],
            }));
            head.append(matchDropDown(group));
            head.append(new Gtk.Label({
                label: _('the following conditions are met'),
                hexpand: true,
                xalign: 0,
                ellipsize: Pango.EllipsizeMode.END,
            }));
            if (parent) {
                addButtons(head, group, depth + 1);
                head.append(button('user-trash-symbolic', _('Remove the group'), () => {
                    parent.conditions.splice(parent.conditions.indexOf(group), 1);
                    change(true);
                }));
            }
            box.append(head);
        }
        const childDepth = parent || group.conditions.length > 1 ? depth + 1 : depth;
        for (const node of group.conditions) {
            if (isGroup(node))
                renderGroup(node, childDepth, group);
            else
                renderCondition(node, childDepth, group);
        }
    }

    function renderCondition(condition, depth, group) {
        const row = line(depth);
        const entityEntry = new Gtk.Entry({
            text: condition.entity,
            placeholder_text: 'binary_sensor.motion',
            hexpand: true,
            tooltip_text: _('Entity id'),
        });
        completeEntities(entityEntry, ctx);
        const operator = dropDown(operatorLabels(), OPERATORS.indexOf(condition.op));
        const valueEntry = new Gtk.Entry({
            text: condition.value ?? '',
            placeholder_text: 'on',
            width_chars: 8,
            max_width_chars: 10,
            tooltip_text: _('State to compare with. Several values can be separated by commas.'),
        });
        completeStates(valueEntry, ctx, () => condition.entity.trim());
        const hint = new Gtk.Label({
            xalign: 0,
            css_classes: ['dim-label', 'caption'],
            margin_start: 12 + depth * INDENT,
            margin_bottom: 6,
            ellipsize: Pango.EllipsizeMode.END,
        });
        const updateHint = () => {
            const id = entityEntry.text.trim();
            const state = ctx.states.get(id);
            if (!id)
                hint.label = '';
            else if (state)
                hint.label = fmt(_('%s, currently: %s'), getEntityName(id, state, {}), state.state);
            else
                hint.label = ctx.states.size ? _('Unknown entity') : '';
            hint.visible = hint.label !== '';
        };
        updateHint();

        entityEntry.connect('changed', () => {
            condition.entity = entityEntry.text;
            updateHint();
            change();
        });
        operator.connect('notify::selected', () => {
            condition.op = OPERATORS[operator.selected];
            change();
        });
        valueEntry.connect('changed', () => {
            condition.value = valueEntry.text;
            change();
        });

        row.append(new Gtk.Label({label: _('If'), css_classes: ['dim-label']}));
        row.append(entityEntry);
        row.append(operator);
        row.append(valueEntry);
        row.append(button('user-trash-symbolic', _('Remove'), () => {
            group.conditions.splice(group.conditions.indexOf(condition), 1);
            change(true);
        }));
        box.append(row);
        box.append(hint);
        if (focusNext === condition) {
            focusNext = null;
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                entityEntry.grab_focus();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    rebuild();
}

// =========================================================================
// Colors
// =========================================================================

function toHex(rgba) {
    return `#${[rgba.red, rgba.green, rgba.blue]
        .map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;
}

function toRgba(hex) {
    const rgba = new Gdk.RGBA();
    if (!isValidColor(hex) || !rgba.parse(hex))
        rgba.parse('#3584e4');
    return rgba;
}

/**
 * A color button with a check box: unchecked means "theme color".
 *
 * @returns {Gtk.Box}
 */
function colorChooser(label, value, onChange) {
    const box = new Gtk.Box({spacing: 4, valign: Gtk.Align.CENTER});
    const check = new Gtk.CheckButton({
        label,
        active: isValidColor(value),
        tooltip_text: _('Unchecked: color of the theme'),
    });
    const colorButton = new Gtk.ColorDialogButton({
        dialog: new Gtk.ColorDialog({with_alpha: false, modal: true}),
        rgba: toRgba(value),
        sensitive: check.active,
        valign: Gtk.Align.CENTER,
    });
    const emit = () => onChange(check.active ? toHex(colorButton.rgba) : '');
    check.connect('toggled', () => {
        colorButton.sensitive = check.active;
        emit();
    });
    colorButton.connect('notify::rgba', emit);
    box.append(check);
    box.append(colorButton);
    return box;
}

/**
 * Rows editing the colors of an entity, in a preferences group.
 *
 * @param {object} ctx {getOverrides, setOverride, states}
 * @param {Adw.PreferencesGroup} group
 * @param {string} entityId
 * @param {string} field 'colors', or 'menuColors' for a menu with its own
 */
export function addColorRows(ctx, group, entityId, field = 'colors') {
    group.title = _('Colors');
    group.description = _('Color of the icon and of the text, possibly depending on the state');

    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, margin_bottom: 6});
    const colorsRow = new Gtk.ListBoxRow({activatable: false, child: box});
    group.add(colorsRow);

    let spec;
    const key = () => field;
    const load = () => {
        const value = ctx.getOverrides()[entityId]?.[key()];
        spec = {
            icon: value?.icon ?? '',
            text: value?.text ?? '',
            rules: (Array.isArray(value?.rules) ? value.rules : []).map(r => ({
                op: OPERATORS.includes(r?.op) ? r.op : 'eq',
                value: r?.value ?? '',
                icon: r?.icon ?? '',
                text: r?.text ?? '',
            })),
        };
    };
    const saveNow = () => {
        const out = {};
        if (isValidColor(spec.icon))
            out.icon = spec.icon;
        if (isValidColor(spec.text))
            out.text = spec.text;
        const rules = spec.rules
            .filter(r => isValidColor(r.icon) || isValidColor(r.text))
            .map(r => {
                const rule = {op: r.op, value: r.value.trim()};
                if (isValidColor(r.icon))
                    rule.icon = r.icon;
                if (isValidColor(r.text))
                    rule.text = r.text;
                return rule;
            });
        if (rules.length)
            out.rules = rules;
        ctx.setOverride(entityId, key(), Object.keys(out).length ? out : null);
    };
    const save = debouncer(colorsRow, saveNow);

    const rebuild = () => {
        clear(box);

        const base = line(0);
        base.append(new Gtk.Label({
            label: _('Colors'),
            hexpand: true,
            xalign: 0,
        }));
        base.append(colorChooser(_('Icon'), spec.icon, value => {
            spec.icon = value;
            saveNow();
        }));
        base.append(colorChooser(_('Text'), spec.text, value => {
            spec.text = value;
            saveNow();
        }));
        box.append(base);

        const rulesHead = line(0);
        rulesHead.append(new Gtk.Label({
            label: _('Depending on the state (first rule met)'),
            css_classes: ['dim-label'],
            hexpand: true,
            xalign: 0,
        }));
        rulesHead.append(button('list-add-symbolic', _('Add a rule'), () => {
            spec.rules.push({op: 'eq', value: 'on', icon: '#e01b24', text: ''});
            rebuild();
            saveNow();
        }));
        box.append(rulesHead);

        for (const rule of spec.rules) {
            const row = line(1);
            row.append(new Gtk.Label({label: _('If the state'), css_classes: ['dim-label']}));
            const operator = dropDown(operatorLabels(), OPERATORS.indexOf(rule.op));
            operator.connect('notify::selected', () => {
                rule.op = OPERATORS[operator.selected];
                saveNow();
            });
            const valueEntry = new Gtk.Entry({
                text: rule.value,
                placeholder_text: 'on',
                width_chars: 6,
                hexpand: true,
                tooltip_text: _('State to compare with. Several values can be separated by commas.'),
            });
            completeStates(valueEntry, ctx, () => entityId);
            valueEntry.connect('changed', () => {
                rule.value = valueEntry.text;
                save();
            });
            row.append(operator);
            row.append(valueEntry);
            row.append(colorChooser(_('Icon'), rule.icon, value => {
                rule.icon = value;
                saveNow();
            }));
            row.append(colorChooser(_('Text'), rule.text, value => {
                rule.text = value;
                saveNow();
            }));
            row.append(button('user-trash-symbolic', _('Remove'), () => {
                spec.rules.splice(spec.rules.indexOf(rule), 1);
                rebuild();
                saveNow();
            }));
            box.append(row);
        }
    };

    load();
    rebuild();
}

// =========================================================================
// Text depending on the state
// =========================================================================

/**
 * Rows editing the texts shown instead of the state, e.g. "Enabled" for
 * "on", in a preferences group.
 *
 * @param {object} ctx {getOverrides, setOverride, states}
 * @param {Adw.PreferencesGroup} group
 * @param {string} entityId
 */
export function addStateLabelRows(ctx, group, entityId) {
    group.title = _('Text depending on the state');
    group.description = _('Replaces the state shown in the top bar and the menu. The first rule met applies. The text can use {value}, {state} and {unit}.');

    const labels = (ctx.getOverrides()[entityId]?.stateLabels ?? [])
        .filter(Boolean)
        .map(l => ({
            op: OPERATORS.includes(l.op) ? l.op : 'eq',
            value: l.value ?? '',
            text: l.text ?? '',
        }));

    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, margin_top: 6, margin_bottom: 6});
    const row = new Gtk.ListBoxRow({activatable: false, child: box});
    group.add(row);

    const saveNow = () => ctx.setOverride(entityId, 'stateLabels', labels
        .filter(l => l.text.trim() !== '')
        .map(l => ({op: l.op, value: l.value.trim(), text: l.text.trim()})));
    const save = debouncer(row, saveNow);

    const state = ctx.states.get(entityId);
    const rebuild = () => {
        clear(box);
        for (const label of labels) {
            const r = line(0);
            r.append(new Gtk.Label({label: _('If the state'), css_classes: ['dim-label']}));
            const operator = dropDown(operatorLabels(), OPERATORS.indexOf(label.op));
            operator.connect('notify::selected', () => {
                label.op = OPERATORS[operator.selected];
                saveNow();
            });
            const valueEntry = new Gtk.Entry({
                text: label.value,
                placeholder_text: state?.state ?? 'on',
                width_chars: 8,
                tooltip_text: _('State to compare with. Several values can be separated by commas.'),
            });
            completeStates(valueEntry, ctx, () => entityId);
            valueEntry.connect('changed', () => {
                label.value = valueEntry.text;
                save();
            });
            const textEntry = new Gtk.Entry({
                text: label.text,
                placeholder_text: _('Enabled'),
                hexpand: true,
                tooltip_text: _('Text to show'),
            });
            textEntry.connect('changed', () => {
                label.text = textEntry.text;
                save();
            });
            r.append(operator);
            r.append(valueEntry);
            r.append(new Gtk.Label({label: '→', css_classes: ['dim-label']}));
            r.append(textEntry);
            r.append(button('user-trash-symbolic', _('Remove'), () => {
                labels.splice(labels.indexOf(label), 1);
                rebuild();
                saveNow();
            }));
            box.append(r);
        }
        if (labels.length === 0) {
            box.append(new Gtk.Label({
                label: state
                    ? fmt(_('No custom text. Current state: %s'), state.state)
                    : _('No custom text'),
                css_classes: ['dim-label'],
                margin_top: 6,
                margin_bottom: 6,
            }));
        }
    };

    group.set_header_suffix(button('list-add-symbolic', _('Add a text'), () => {
        labels.push({op: 'eq', value: state?.state ?? 'on', text: ''});
        rebuild();
    }));
    rebuild();
}

// =========================================================================
// =========================================================================
// Action on click
// =========================================================================

function clickTypeLabels(place) {
    return {
        default: place === 'panel' ? _('Open the menu (default)')
            : _('Default (toggle, run or show the history)'),
        none: _('Nothing'),
        toggle: _('Toggle the entity'),
        history: _('Show its history in Home Assistant'),
        url: _('Open a page'),
        action: _('Run an action'),
    };
}

/** One line describing the click action of an entity in a place. */
export function clickActionSummary(override, place) {
    const action = getClickAction(override, place);
    if (!action)
        return clickTypeLabels(place).default;
    if (action.type === 'url' && action.url)
        return fmt(_('Open %s'), action.url);
    if (action.type === 'action' && action.action)
        return action.action;
    return clickTypeLabels(place)[action.type];
}

/**
 * Rows editing what a click on an entity does in the top bar ('panel') or
 * the menu ('menu'), in a preferences group.
 *
 * @param {object} ctx {getOverrides, setOverride, states}
 * @param {Adw.PreferencesGroup} group
 * @param {string} entityId
 * @param {string} place 'panel' or 'menu'
 */
export function addClickActionRows(ctx, group, entityId, place) {
    group.title = place === 'panel' ? _('Click in the top bar') : _('Click in the menu');
    group.description = place === 'panel'
        ? _('What a click on the entity in the top bar does. Other clicks open the menu.')
        : _('What a click on the entity in the menu does.');

    const field = CLICK_FIELDS[place];
    const stored = getClickAction(ctx.getOverrides()[entityId], place);
    const action = {
        type: stored?.type ?? 'default',
        url: stored?.url ?? '',
        action: stored?.action ?? '',
        target: stored?.target ?? 'self',
        entity: stored?.entity ?? '',
        data: stored?.data ?? {},
    };
    const save = () => {
        if (action.type === 'default') {
            ctx.setOverride(entityId, field, null);
            return;
        }
        const out = {type: action.type};
        if (action.type === 'url')
            out.url = action.url;
        if (action.type === 'action') {
            Object.assign(out, {action: action.action, target: action.target});
            if (action.target === 'other')
                out.entity = action.entity;
            if (Object.keys(action.data).length)
                out.data = action.data;
        }
        ctx.setOverride(entityId, field, out);
    };

    const labels = clickTypeLabels(place);
    const typeRow = new Adw.ComboRow({
        title: _('On click'),
        model: Gtk.StringList.new(CLICK_TYPES.map(t => labels[t])),
        selected: Math.max(0, CLICK_TYPES.indexOf(action.type)),
    });
    group.add(typeRow);

    const urlRow = new Adw.EntryRow({
        title: _('Page (for example /lovelace/energy) or URL'),
        text: action.url,
        show_apply_button: true,
    });
    const checkUrl = () => {
        if (!urlRow.text.trim() || isValidClickUrl(urlRow.text.trim()))
            urlRow.remove_css_class('error');
        else
            urlRow.add_css_class('error');
    };
    urlRow.connect('changed', checkUrl);
    urlRow.connect('apply', () => {
        action.url = urlRow.text.trim();
        save();
    });
    checkUrl();
    group.add(urlRow);

    const actionRow = new Adw.EntryRow({
        title: _('Action (for example input_number.set_value or light.turn_on)'),
        text: action.action,
        show_apply_button: true,
    });
    actionRow.connect('apply', () => {
        action.action = actionRow.text.trim();
        save();
    });
    completeActions(actionRow, ctx, {onPick: () => applyEntryRow(actionRow)});
    group.add(actionRow);

    const targetRow = new Adw.ComboRow({
        title: _('Applies to'),
        model: Gtk.StringList.new([_('This entity'), _('Another entity'), _('No entity')]),
        selected: Math.max(0, CLICK_TARGETS.indexOf(action.target)),
    });
    group.add(targetRow);

    const entityRow = new Adw.EntryRow({
        title: _('Entity'),
        text: action.entity,
        show_apply_button: true,
    });
    entityRow.connect('apply', () => {
        action.entity = entityRow.text.trim();
        save();
    });
    completeEntities(entityRow, ctx, {onPick: () => applyEntryRow(entityRow)});
    group.add(entityRow);

    const dataRow = new Adw.EntryRow({
        title: _('Data (JSON, for example {"value": 20})'),
        text: Object.keys(action.data).length ? JSON.stringify(action.data) : '',
        show_apply_button: true,
    });
    const parseData = () => {
        const text = dataRow.text.trim();
        if (!text)
            return {};
        try {
            const value = JSON.parse(text);
            return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
        } catch {
            return null;
        }
    };
    dataRow.connect('changed', () => {
        if (parseData())
            dataRow.remove_css_class('error');
        else
            dataRow.add_css_class('error');
    });
    dataRow.connect('apply', () => {
        const data = parseData();
        if (!data)
            return;
        action.data = data;
        save();
    });
    group.add(dataRow);

    const update = () => {
        urlRow.visible = action.type === 'url';
        actionRow.visible = targetRow.visible = dataRow.visible = action.type === 'action';
        entityRow.visible = action.type === 'action' && action.target === 'other';
    };
    typeRow.connect('notify::selected', () => {
        action.type = CLICK_TYPES[typeRow.selected] ?? 'default';
        update();
        save();
    });
    targetRow.connect('notify::selected', () => {
        action.target = CLICK_TARGETS[targetRow.selected] ?? 'self';
        update();
        save();
    });
    update();
}

// =========================================================================
// Background effects depending on the new value
// =========================================================================

/** Labels of '' (no effect) and of EFFECTS, in that order. */
export function effectLabels() {
    return [
        _('No effect'), _('Static'), _('Heartbeat'), _('Breathing'), _('Blink'),
        _('Comet'), _('Marching ants'), _('Hue shift'),
    ];
}

/**
 * Rows editing the effects played depending on the new value of an entity
 * (effectRules), in a preferences group.
 *
 * @param {object} ctx {getOverrides, setOverride, states}
 * @param {Adw.PreferencesGroup} group
 * @param {string} entityId
 * @param {function(): void} preview plays the effect of the current value
 */
export function addEffectRuleRows(ctx, group, entityId, preview) {
    group.title = _('Effects by value');
    group.description = _('The first rule met by the new value chooses the effect. The other values use the effect of the entity page.');

    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, margin_bottom: 6});
    group.add(new Gtk.ListBoxRow({activatable: false, child: box}));

    const types = ['', ...EFFECTS];
    const rules = (ctx.getOverrides()[entityId]?.effectRules ?? [])
        .filter(r => r && OPERATORS.includes(r.op))
        .map(r => ({
            op: r.op,
            value: r.value ?? '',
            changeEffect: types.includes(r.changeEffect) ? r.changeEffect : '',
            effectColor: isValidColor(r.effectColor) ? r.effectColor : DEFAULT_EFFECT_COLOR,
            effectDuration: Number.isFinite(r.effectDuration) ? r.effectDuration : DEFAULT_EFFECT_DURATION,
        }));
    const saveNow = () => ctx.setOverride(entityId, 'effectRules', rules.length
        ? rules.map(r => ({...r, value: String(r.value).trim()})) : null);
    const save = debouncer(box, saveNow);

    const rebuild = () => {
        clear(box);
        const head = line(0);
        head.append(new Gtk.Label({
            label: _('Depending on the new value (first rule met)'),
            css_classes: ['dim-label'],
            hexpand: true,
            xalign: 0,
        }));
        head.append(button('media-playback-start-symbolic', _('Try with the current value'), preview));
        head.append(button('list-add-symbolic', _('Add a rule'), () => {
            rules.push({op: 'eq', value: 'on', changeEffect: 'blink', effectColor: '#e01b24',
                effectDuration: DEFAULT_EFFECT_DURATION});
            rebuild();
            saveNow();
        }));
        box.append(head);

        for (const rule of rules) {
            const first = line(1);
            first.append(new Gtk.Label({label: _('If the value'), css_classes: ['dim-label']}));
            const operator = dropDown(operatorLabels(), OPERATORS.indexOf(rule.op));
            operator.connect('notify::selected', () => {
                rule.op = OPERATORS[operator.selected];
                saveNow();
            });
            const valueEntry = new Gtk.Entry({
                text: rule.value,
                placeholder_text: 'on',
                width_chars: 6,
                hexpand: true,
                tooltip_text: _('Value to compare with. Several values can be separated by commas.'),
            });
            completeStates(valueEntry, ctx, () => entityId);
            valueEntry.connect('changed', () => {
                rule.value = valueEntry.text;
                save();
            });
            first.append(operator);
            first.append(valueEntry);
            first.append(button('user-trash-symbolic', _('Remove'), () => {
                rules.splice(rules.indexOf(rule), 1);
                rebuild();
                saveNow();
            }));
            box.append(first);

            const second = line(2);
            const effect = dropDown(effectLabels(), types.indexOf(rule.changeEffect));
            effect.hexpand = true;
            const colorButton = new Gtk.ColorDialogButton({
                dialog: new Gtk.ColorDialog({with_alpha: false, modal: true}),
                rgba: toRgba(rule.effectColor),
                valign: Gtk.Align.CENTER,
                tooltip_text: _('Effect color'),
            });
            colorButton.connect('notify::rgba', () => {
                rule.effectColor = toHex(colorButton.rgba);
                saveNow();
            });
            const duration = new Gtk.SpinButton({
                adjustment: new Gtk.Adjustment({
                    lower: 0, upper: MAX_EFFECT_DURATION, step_increment: 1, page_increment: 10,
                    value: rule.effectDuration,
                }),
                valign: Gtk.Align.CENTER,
                tooltip_text: _('In seconds, 0 to keep it until the menu is opened'),
            });
            duration.connect('value-changed', () => {
                rule.effectDuration = Math.round(duration.value);
                save();
            });
            const seconds = new Gtk.Label({label: _('s'), css_classes: ['dim-label']});
            const sync = () => {
                colorButton.sensitive = duration.sensitive = rule.changeEffect !== '';
            };
            effect.connect('notify::selected', () => {
                rule.changeEffect = types[effect.selected] ?? '';
                sync();
                saveNow();
            });
            sync();
            second.append(effect);
            second.append(colorButton);
            second.append(duration);
            second.append(seconds);
            box.append(second);
        }
    };
    rebuild();
}

/** One line describing the effects by value. */
export function effectRulesSummary(rules) {
    const count = Array.isArray(rules) ? rules.length : 0;
    return count ? fmt(_('Rules: %d'), count) : _('Same effect for every value');
}

// Summaries, shown under the rows that open the editors
// =========================================================================

/** One line describing the colors of an entity. */
export function colorsSummary(spec) {
    const parts = [];
    if (isValidColor(spec?.icon) || isValidColor(spec?.text))
        parts.push(_('Custom colors'));
    const rules = Array.isArray(spec?.rules) ? spec.rules.length : 0;
    if (rules)
        parts.push(fmt(_('state rules: %d'), rules));
    return parts.length ? parts.join(', ') : _('Theme colors');
}

/** One line describing the display conditions of an override. */
export function conditionsSummary(override) {
    const count = countConditions(getConditionTree(override));
    if (count === 0)
        return _('Always shown');
    const parts = [fmt(_('Conditions: %d'), count)];
    const seconds = getVisibleFor(override);
    if (seconds)
        parts.push(fmt(_('shown for %d s'), seconds));
    return parts.join(', ');
}

/** One line describing the texts depending on the state. */
export function stateLabelsSummary(labels) {
    const count = (labels ?? []).filter(Boolean).length;
    return count ? fmt(_('Rules: %d'), count) : _('State from Home Assistant');
}
