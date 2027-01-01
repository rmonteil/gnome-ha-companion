// SPDX-License-Identifier: GPL-2.0-or-later
//
// Editors of the preferences window: conditions of a rule (with nested
// and/or groups), colors and the action on click of an entity.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {MAX_DEPTH, isGroup} from './lib/conditions.js';
import {isValidColor} from './lib/colors.js';
import {RULE_OPERATORS} from './lib/rules.js';
import {
    applyEntryRow, completeActions, completeEntities, completeStates,
} from './prefsCompletion.js';
import {
    CLICK_FIELDS, CLICK_TARGETS, CLICK_TYPES, getClickAction, isValidClickUrl,
} from './lib/clickActions.js';
import {fmt, getEntityName} from './lib/entities.js';

const INDENT = 24;


/** Labels of RULE_OPERATORS, in that order. */
export function operatorLabels() {
    return [_('is'), _('is not'), _('is above'), _('is below'), _('changes')];
}

export function button(iconName, tooltip, callback) {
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
export function debouncer(widget, callback, delay = 600) {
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
export function clear(box) {
    let child;
    while ((child = box.get_first_child()))
        box.remove(child);
}

// =========================================================================
// Conditions of the rules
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


/**
 * Rows editing the conditions of a rule, in a preferences group.
 *
 * @param {object} ctx {states, services}
 * @param {Adw.PreferencesGroup} group
 * @param {{match: string, conditions: object[]}} stored the conditions
 * @param {function({match: string, conditions: object[]}): void} onChange
 *   receives the conditions to save
 * @param {string} entityId entity of the rule, for new conditions
 */
export function addConditionTreeRows(ctx, group, stored, onChange, entityId) {
    const tree = cloneGroup(stored);
    const header = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
    group.set_header_suffix(header);

    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, margin_bottom: 6});
    const treeRow = new Gtk.ListBoxRow({activatable: false, child: box});
    group.add(treeRow);
    const alwaysRow = new Adw.ActionRow({
        title: _('Always'),
        subtitle: _('Without conditions, the rule is always met. Add a condition on this entity or on another one.'),
    });
    group.add(alwaysRow);

    const saveNow = () => {
        const clean = cleanGroup(tree);
        onChange({match: clean.match, conditions: clean.conditions});
    };
    const save = debouncer(treeRow, saveNow);

    let focusNext = null;
    const rebuild = () => {
        clear(box);
        renderGroup(tree, 0, null);
        treeRow.visible = tree.conditions.length > 0;
        alwaysRow.visible = !treeRow.visible;
    };
    const change = (structural = false) => {
        if (structural) {
            rebuild();
            saveNow();
        } else {
            save();
        }
    };

    const newCondition = () => ({entity: entityId, op: 'eq', value: ''});
    const addCondition = target => {
        const condition = newCondition();
        target.conditions.push(condition);
        focusNext = condition;
        change(true);
    };
    const addGroup = target => {
        const sub = {match: 'any', conditions: [newCondition()]};
        target.conditions.push(sub);
        focusNext = sub.conditions[0];
        change(true);
    };

    const addButtons = (target, group_, depth) => {
        target.append(button('list-add-symbolic', _('Add a condition'), () => addCondition(group_)));
        if (depth < MAX_DEPTH) {
            target.append(button('view-list-bullet-symbolic', _('Add a group of conditions'),
                () => addGroup(group_)));
        }
    };
    header.append(button('view-list-bullet-symbolic', _('Add a group of conditions'),
        () => addGroup(tree)));
    header.append(button('list-add-symbolic', _('Add a condition'), () => addCondition(tree)));

    const matchDropDown = node => {
        const d = dropDown([_('all of'), _('any of')], node.match === 'any' ? 1 : 0);
        d.connect('notify::selected', () => {
            node.match = d.selected === 1 ? 'any' : 'all';
            change();
        });
        return d;
    };

    function renderGroup(node, depth, parent) {
        // Header of the group: how its conditions combine.
        if (parent || node.conditions.length > 1) {
            const head = line(depth);
            head.append(new Gtk.Label({
                label: parent ? _('Group: when') : _('When'),
                css_classes: parent ? ['heading'] : [],
            }));
            head.append(matchDropDown(node));
            head.append(new Gtk.Label({
                label: _('the following conditions are met'),
                hexpand: true,
                xalign: 0,
                ellipsize: Pango.EllipsizeMode.END,
            }));
            if (parent) {
                addButtons(head, node, depth + 1);
                head.append(button('user-trash-symbolic', _('Remove the group'), () => {
                    parent.conditions.splice(parent.conditions.indexOf(node), 1);
                    change(true);
                }));
            }
            box.append(head);
        }
        const childDepth = parent || node.conditions.length > 1 ? depth + 1 : depth;
        for (const child of node.conditions) {
            if (isGroup(child))
                renderGroup(child, childDepth, node);
            else
                renderCondition(child, childDepth, node);
        }
    }

    function renderCondition(condition, depth, parent) {
        const row = line(depth);
        const entityEntry = new Gtk.Entry({
            text: condition.entity,
            placeholder_text: 'binary_sensor.motion',
            hexpand: true,
            tooltip_text: _('Entity id'),
        });
        completeEntities(entityEntry, ctx);
        const operator = dropDown(operatorLabels(), RULE_OPERATORS.indexOf(condition.op));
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
        const syncValue = () => {
            valueEntry.visible = condition.op !== 'changed';
        };
        syncValue();

        entityEntry.connect('changed', () => {
            condition.entity = entityEntry.text;
            updateHint();
            change();
        });
        operator.connect('notify::selected', () => {
            condition.op = RULE_OPERATORS[operator.selected];
            syncValue();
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
            parent.conditions.splice(parent.conditions.indexOf(condition), 1);
            change(true);
        }));
        box.append(row);
        box.append(hint);
        if (focusNext === condition) {
            focusNext = null;
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                valueEntry.grab_focus();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    rebuild();
}

/**
 * One line describing the conditions of a rule, e.g. "When it is above 25".
 *
 * @param {{match: string, conditions: object[]}} tree
 * @param {string} entityId entity of the rule
 * @param {function(string): string} nameOf name of another entity
 * @returns {string}
 */
export function conditionsText(tree, entityId, nameOf) {
    const labels = operatorLabels();
    const describe = node => {
        if (isGroup(node))
            return `(${node.conditions.map(describe).join(node.match === 'any' ? _(' or ') : _(' and '))})`;
        const op = labels[RULE_OPERATORS.indexOf(node.op)] ?? node.op;
        const who = node.entity === entityId ? _('it') : nameOf(node.entity);
        return node.op === 'changed' ? fmt(_('%s %s'), who, op)
            : fmt(_('%s %s “%s”'), who, op, node.value);
    };
    if (!tree.conditions.length)
        return _('Always');
    const text = tree.conditions.map(describe).join(tree.match === 'any' ? _(' or ') : _(' and '));
    return fmt(_('When %s'), text);
}

// =========================================================================
// Colors
// =========================================================================

export function toHex(rgba) {
    return `#${[rgba.red, rgba.green, rgba.blue]
        .map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;
}

export function toRgba(hex) {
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
export function colorChooser(label, value, onChange) {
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

// =========================================================================
// =========================================================================
// Action on click
// =========================================================================

function clickTypeLabels(place) {
    return {
        default: place === 'panel' ? _('Open the menu (default)')
            : _('Default (toggle, run or show the history)'),
        card: _('Open its card'),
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
        const url = urlRow.text.trim();
        if (url && !isValidClickUrl(url)) {
            ctx.toast?.(_('Not saved: enter a path of Home Assistant such as /lovelace, or a full URL'));
            return;
        }
        action.url = url;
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
        if (!data) {
            ctx.toast?.(_('Not saved: the data is not a JSON object'));
            return;
        }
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
// Background effects
// =========================================================================

/** Labels of '' (no effect) and of EFFECTS, in that order. */
export function effectLabels() {
    return [
        _('No effect'), _('Static'), _('Heartbeat'), _('Breathing'), _('Blink'),
        _('Comet'), _('Marching ants'), _('Hue shift'),
    ];
}

