// SPDX-License-Identifier: GPL-2.0-or-later
//
// Keyboard shortcuts page of the preferences.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {fmt, getEntityName} from './lib/entities.js';
import {applyEntryRow, completeActions, completeEntities} from './prefsCompletion.js';
import {
    SHORTCUT_TYPES, firstFreeSlot, isActionComplete, parseActionData, parseShortcutActions,
    slotKey,
} from './lib/shortcuts.js';

const escape = text => GLib.markup_escape_text(text ?? '', -1);

function typeNames() {
    return {
        toggle: _('Toggle an entity'),
        action: _('Run an action'),
        assist: _('Send a sentence to Assist'),
        menu: _('Open the menu'),
    };
}

/**
 * Window capturing a key combination.
 *
 * @param {Gtk.Window} parent
 * @param {function(string|null)} done - the accelerator, '' to remove it, null to cancel
 */
export function captureShortcut(parent, done) {
    const window = new Adw.Window({
        modal: true,
        transient_for: parent,
        resizable: false,
        title: _('Set Shortcut'),
    });
    // A plain box rather than an Adw.StatusPage: its large icon and margins
    // need more height than a small dialog has, and it scrolled out of view.
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 12,
        margin_top: 24,
        margin_bottom: 32,
        margin_start: 32,
        margin_end: 32,
        width_request: 360,
    });
    box.append(new Gtk.Image({
        icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
        pixel_size: 64,
        css_classes: ['dim-label'],
    }));
    box.append(new Gtk.Label({
        label: _('Press the new shortcut'),
        css_classes: ['title-2'],
        wrap: true,
        justify: Gtk.Justification.CENTER,
    }));
    box.append(new Gtk.Label({
        label: _('Escape to cancel, Backspace to remove the shortcut.'),
        css_classes: ['dim-label'],
        wrap: true,
        justify: Gtk.Justification.CENTER,
    }));
    const view = new Adw.ToolbarView({content: box});
    view.add_top_bar(new Adw.HeaderBar());
    window.content = view;

    let finished = false;
    const finish = value => {
        if (finished)
            return;
        finished = true;
        window.close();
        done(value);
    };

    // Capture phase: before the widgets of the window use the keys.
    const controller = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
    controller.connect('key-pressed', (_controller, keyval, keycode, state) => {
        let mask = state & Gtk.accelerator_get_default_mod_mask();
        mask &= ~Gdk.ModifierType.LOCK_MASK;
        if (!mask && keyval === Gdk.KEY_Escape) {
            finish(null);
            return Gdk.EVENT_STOP;
        }
        if (!mask && keyval === Gdk.KEY_BackSpace) {
            finish('');
            return Gdk.EVENT_STOP;
        }
        keyval = Gdk.keyval_to_lower(keyval);
        // Modifiers alone, or keys that can't be a shortcut.
        if (!Gtk.accelerator_valid(keyval, mask))
            return Gdk.EVENT_STOP;
        finish(Gtk.accelerator_name_with_keycode(null, keyval, keycode, mask));
        return Gdk.EVENT_STOP;
    });
    window.add_controller(controller);
    window.connect('close-request', () => {
        if (!finished) {
            finished = true;
            done(null);
        }
        return false;
    });
    window.present();
    return window;
}

export class ShortcutsPage {
    /**
     * @param {object} prefs - settings, window, states, getOverrides(), pushPage(), popPage()
     */
    constructor(prefs) {
        this._prefs = prefs;
        this._settings = prefs.settings;
        this.page = new Adw.PreferencesPage({
            title: _('Shortcuts'),
            name: 'shortcuts',
            icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
        });
        this._group = new Adw.PreferencesGroup({
            title: _('Keyboard Shortcuts'),
            description: _('Run Home Assistant actions from anywhere, for example to turn off everything when leaving.'),
        });
        this.page.add(this._group);
        this._rows = [];

        const id = this._settings.connect('changed::shortcut-actions', () => this._rebuild());
        const ids = [];
        for (let slot = 1; slot <= 10; slot++)
            ids.push(this._settings.connect(`changed::${slotKey(slot)}`, () => this._rebuild()));
        this.page.connect('destroy', () => [id, ...ids].forEach(i => this._settings.disconnect(i)));
        this._rebuild();
    }

    _actions() {
        return parseShortcutActions(this._settings.get_string('shortcut-actions'));
    }

    _setAction(slot, action) {
        const actions = this._actions();
        if (action)
            actions[slot] = action;
        else
            delete actions[slot];
        this._settings.set_string('shortcut-actions', JSON.stringify(actions));
    }

    _accelerator(slot) {
        return this._settings.get_strv(slotKey(slot))[0] ?? '';
    }

    _entityName(entityId) {
        return getEntityName(entityId, this._prefs.states.get(entityId), this._prefs.getOverrides());
    }

    /** Short description of what a shortcut does. */
    describe(action) {
        switch (action.type) {
        case 'toggle':
            return action.entity
                ? fmt(_('Toggle %s'), this._entityName(action.entity)) : typeNames().toggle;
        case 'action': {
            const target = action.entity ? ` (${this._entityName(action.entity)})` : '';
            return action.action ? `${action.action}${target}` : typeNames().action;
        }
        case 'assist':
            return action.text ? fmt(_('Assist: “%s”'), action.text) : typeNames().assist;
        default:
            return typeNames().menu;
        }
    }

    _rebuild() {
        this._rows.forEach(row => this._group.remove(row));
        this._rows = [];
        const actions = this._actions();
        for (const [slot, action] of Object.entries(actions)) {
            const row = new Adw.ActionRow({
                title: escape(this.describe(action)),
                // Not bound to its keys until it is complete.
                subtitle: isActionComplete(action) ? '' : _('Incomplete: does nothing yet'),
                activatable: true,
            });
            row.add_suffix(new Gtk.ShortcutLabel({
                accelerator: this._accelerator(slot),
                disabled_text: _('No shortcut'),
                valign: Gtk.Align.CENTER,
            }));
            row.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
            row.connect('activated', () => this._openEditor(Number(slot)));
            this._group.add(row);
            this._rows.push(row);
        }

        const free = firstFreeSlot(actions);
        const add = new Adw.ActionRow({
            title: free ? _('Add a Shortcut') : _('All the shortcuts are used'),
            activatable: free > 0,
            sensitive: free > 0,
        });
        add.add_prefix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
        add.connect('activated', () => {
            this._settings.set_strv(slotKey(free), []);
            this._setAction(free, {type: 'toggle', entity: ''});
            this._openEditor(free, {capture: true});
        });
        this._group.add(add);
        this._rows.push(add);
    }

    _openEditor(slot, {capture = false} = {}) {
        const action = {...this._actions()[slot] ?? {type: 'toggle'}};
        const save = () => this._setAction(slot, {...action});

        const keyGroup = new Adw.PreferencesGroup();
        const keyRow = new Adw.ActionRow({
            title: _('Shortcut'),
            subtitle: _('Click to change'),
            activatable: true,
        });
        const keyLabel = new Gtk.ShortcutLabel({
            accelerator: this._accelerator(slot),
            disabled_text: _('No shortcut'),
            valign: Gtk.Align.CENTER,
        });
        keyRow.add_suffix(keyLabel);
        const capturing = () => captureShortcut(this._prefs.window, accel => {
            if (accel === null)
                return;
            this._settings.set_strv(slotKey(slot), accel ? [accel] : []);
            keyLabel.accelerator = accel;
        });
        keyRow.connect('activated', capturing);
        keyGroup.add(keyRow);

        const what = new Adw.PreferencesGroup({title: _('Action')});
        const types = [...SHORTCUT_TYPES];
        const names = typeNames();
        const typeRow = new Adw.ComboRow({
            title: _('When pressed'),
            model: Gtk.StringList.new(types.map(t => names[t])),
            selected: Math.max(0, types.indexOf(action.type)),
        });
        what.add(typeRow);

        const entityRow = new Adw.EntryRow({
            title: _('Entity'),
            text: action.entity ?? '',
            show_apply_button: true,
        });
        entityRow.add_suffix(this._entityMenu(entityId => {
            entityRow.text = entityId;
            entityRow.emit('apply');
        }));
        entityRow.connect('apply', () => {
            action.entity = entityRow.text.trim();
            save();
        });
        completeEntities(entityRow, this._prefs, {onPick: () => applyEntryRow(entityRow)});
        what.add(entityRow);

        const actionRow = new Adw.EntryRow({
            title: _('Action (for example light.turn_off or script.leave)'),
            text: action.action ?? '',
            show_apply_button: true,
        });
        actionRow.connect('apply', () => {
            action.action = actionRow.text.trim();
            save();
        });
        completeActions(actionRow, this._prefs, {onPick: () => applyEntryRow(actionRow)});
        what.add(actionRow);

        const dataRow = new Adw.EntryRow({
            title: _('Data (JSON, optional)'),
            text: action.data && Object.keys(action.data).length ? JSON.stringify(action.data) : '',
            show_apply_button: true,
        });
        dataRow.connect('changed', () => {
            if (parseActionData(dataRow.text))
                dataRow.remove_css_class('error');
            else
                dataRow.add_css_class('error');
        });
        dataRow.connect('apply', () => {
            const data = parseActionData(dataRow.text);
            if (!data) {
                this._prefs.toast?.(_('Not saved: the data is not a JSON object'));
                return;
            }
            action.data = data;
            save();
        });
        what.add(dataRow);

        const textRow = new Adw.EntryRow({
            title: _('Sentence'),
            text: action.text ?? '',
            show_apply_button: true,
        });
        textRow.connect('apply', () => {
            action.text = textRow.text.trim();
            save();
        });
        what.add(textRow);

        const updateRows = () => {
            entityRow.visible = action.type === 'toggle' || action.type === 'action';
            entityRow.title = action.type === 'action'
                ? _('Entity (optional)') : _('Entity');
            actionRow.visible = dataRow.visible = action.type === 'action';
            textRow.visible = action.type === 'assist';
        };
        typeRow.connect('notify::selected', () => {
            action.type = types[typeRow.selected];
            updateRows();
            save();
        });
        updateRows();

        const removeGroup = new Adw.PreferencesGroup();
        const removeButton = new Gtk.Button({
            label: _('Remove the Shortcut'),
            halign: Gtk.Align.CENTER,
            css_classes: ['destructive-action', 'pill'],
        });
        removeGroup.add(removeButton);

        const {navPage} = this._prefs.pushPage(_('Shortcut'), [keyGroup, what, removeGroup]);
        removeButton.connect('clicked', () => {
            const keys = this._settings.get_strv(slotKey(slot));
            const removed = this._actions()[slot];
            this._settings.set_strv(slotKey(slot), []);
            this._setAction(slot, null);
            this._prefs.popPage();
            if (!removed)
                return;
            this._prefs.toast?.(_('Shortcut removed'), {
                button: _('Undo'),
                onClicked: () => {
                    if (this._actions()[slot])
                        return; // The place was taken meanwhile.
                    this._settings.set_strv(slotKey(slot), keys);
                    this._setAction(slot, removed);
                    this._rebuild();
                },
            });
        });
        navPage.connect('hidden', () => this._rebuild());
        if (capture)
            capturing();
    }

    /** Button listing the entities of the extension, to pick one. */
    _entityMenu(onPick) {
        const button = new Gtk.MenuButton({
            icon_name: 'view-list-symbolic',
            tooltip_text: _('Choose an entity'),
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        const list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.NONE});
        const scrolled = new Gtk.ScrolledWindow({
            child: list,
            propagate_natural_height: true,
            max_content_height: 360,
            // Without a width the popover shrinks to one letter per line.
            width_request: 360,
            propagate_natural_width: true,
            hscrollbar_policy: Gtk.PolicyType.NEVER,
        });
        const popover = new Gtk.Popover({child: scrolled});
        button.popover = popover;
        popover.connect('show', () => {
            let child;
            while ((child = list.get_first_child()))
                list.remove(child);
            const ids = this._settings.get_strv('entity-order');
            if (!ids.length)
                list.append(new Gtk.Label({label: _('No entity in the list'), margin_top: 8, margin_bottom: 8}));
            for (const entityId of ids) {
                const row = new Adw.ActionRow({
                    title: escape(this._entityName(entityId)),
                    subtitle: escape(entityId),
                    activatable: true,
                });
                row.connect('activated', () => {
                    popover.popdown();
                    onPick(entityId);
                });
                list.append(row);
            }
        });
        return button;
    }
}
