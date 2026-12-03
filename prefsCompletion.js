// SPDX-License-Identifier: GPL-2.0-or-later
//
// Completion popover for the text fields of the preferences: a list of
// suggestions with an icon, a label and a key, filtered as the user types.
// Arrows move in the list, Enter or a click picks, Escape closes.

import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

import {
    entityItems, lastSegment, matchItems, serviceItems, stateItems,
} from './lib/completion.js';
import {getEntityIcon} from './lib/entities.js';

/**
 * Saves an Adw.EntryRow whose text was picked in the list, as its apply
 * button would, and hides that button again.
 */
export function applyEntryRow(row) {
    row.emit('apply');
    if (row.show_apply_button) {
        row.show_apply_button = false;
        row.show_apply_button = true;
    }
}

/**
 * Adds suggestions to a Gtk.Entry or an Adw.EntryRow.
 *
 * @param {Gtk.Widget} widget Gtk.Entry or Adw.EntryRow
 * @param {function(): object[]} getItems items {key, label, detail, gicon, iconName}
 * @param {object} [options]
 * @param {boolean} [options.multi] values separated by commas
 * @param {function(string)} [options.onPick] after the text is set
 */
export function attachCompletion(widget, getItems, {multi = false, onPick = null} = {}) {
    const list = new Gtk.ListBox({
        selection_mode: Gtk.SelectionMode.SINGLE,
        css_classes: ['navigation-sidebar'],
    });
    const scrolled = new Gtk.ScrolledWindow({
        child: list,
        hscrollbar_policy: Gtk.PolicyType.NEVER,
        propagate_natural_height: true,
        max_content_height: 320,
        width_request: 360,
    });
    // Not modal: the field keeps the focus while the list is shown.
    const popover = new Gtk.Popover({
        child: scrolled,
        autohide: false,
        has_arrow: false,
        can_focus: false,
        position: Gtk.PositionType.BOTTOM,
        halign: Gtk.Align.START,
    });
    popover.set_parent(widget);
    widget.connect('destroy', () => popover.unparent());

    let items = [];
    let picking = false;
    // Number of suggestions the shown popover was sized for.
    let shownCount = 0;

    const query = () => (multi ? lastSegment(widget.text).query : widget.text.trim());

    const pick = item => {
        picking = true;
        widget.text = multi ? lastSegment(widget.text).replace(item.key) : item.key;
        widget.set_position(-1);
        picking = false;
        popover.popdown();
        onPick?.(widget.text);
    };

    const fill = () => {
        let child;
        while ((child = list.get_first_child()))
            list.remove(child);
        items = matchItems(getItems(), query());
        // Nothing to suggest, or exactly what is typed.
        if (!items.length || (items.length === 1 && items[0].key === query())) {
            popover.popdown();
            return;
        }
        for (const item of items) {
            const box = new Gtk.Box({spacing: 10, margin_top: 4, margin_bottom: 4});
            if (item.gicon || item.iconName) {
                box.append(item.gicon
                    ? new Gtk.Image({gicon: item.gicon, pixel_size: 16})
                    : new Gtk.Image({icon_name: item.iconName, pixel_size: 16}));
            }
            const texts = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, hexpand: true});
            texts.append(new Gtk.Label({
                label: item.label,
                xalign: 0,
                ellipsize: Pango.EllipsizeMode.END,
            }));
            if (item.detail && item.detail !== item.label) {
                texts.append(new Gtk.Label({
                    label: item.detail,
                    xalign: 0,
                    ellipsize: Pango.EllipsizeMode.END,
                    css_classes: ['dim-label', 'caption'],
                }));
            }
            box.append(texts);
            list.append(new Gtk.ListBoxRow({child: box, can_focus: false}));
        }
        list.select_row(list.get_row_at_index(0));
        scrolled.get_vadjustment().value = 0;
        // A shown popover keeps the size of its first list on recent GTK
        // versions, even after present(), which cut the new suggestions off:
        // show it again to fit it to the new list.
        if (popover.visible && items.length !== shownCount)
            popover.popdown();
        shownCount = items.length;
        if (!popover.visible)
            popover.popup();
    };

    list.connect('row-activated', (_list, row) => {
        const item = items[row.get_index()];
        if (item)
            pick(item);
    });

    widget.connect('changed', () => {
        if (!picking && isFocused())
            fill();
    });

    // Gtk.Entry and Adw.EntryRow hold the focus in an inner text widget.
    const isFocused = () => {
        const root = widget.get_root();
        const focus = root?.get_focus?.();
        return Boolean(focus && (focus === widget || focus.is_ancestor(widget)));
    };

    const keys = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
    keys.connect('key-pressed', (_c, keyval) => {
        if (keyval === Gdk.KEY_Down && !popover.visible) {
            fill();
            return Gdk.EVENT_STOP;
        }
        if (!popover.visible)
            return Gdk.EVENT_PROPAGATE;
        const selected = list.get_selected_row();
        const index = selected?.get_index() ?? -1;
        switch (keyval) {
        case Gdk.KEY_Down:
        case Gdk.KEY_Up: {
            const next = list.get_row_at_index(Math.max(0, Math.min(items.length - 1,
                index + (keyval === Gdk.KEY_Down ? 1 : -1))));
            if (next) {
                list.select_row(next);
                // Keep the selected row in view.
                const adj = scrolled.get_vadjustment();
                const [, y] = next.translate_coordinates(list, 0, 0) ?? [false, 0];
                const h = next.get_height();
                if (y < adj.value)
                    adj.value = y;
                else if (y + h > adj.value + adj.page_size)
                    adj.value = y + h - adj.page_size;
            }
            return Gdk.EVENT_STOP;
        }
        case Gdk.KEY_Return:
        case Gdk.KEY_KP_Enter:
        case Gdk.KEY_Tab:
            if (index >= 0 && items[index]) {
                pick(items[index]);
                return Gdk.EVENT_STOP;
            }
            return Gdk.EVENT_PROPAGATE;
        case Gdk.KEY_Escape:
            popover.popdown();
            return Gdk.EVENT_STOP;
        default:
            return Gdk.EVENT_PROPAGATE;
        }
    });
    widget.add_controller(keys);

    // Close when the field loses the focus (a click in the list keeps it).
    const focus = new Gtk.EventControllerFocus();
    focus.connect('leave', () => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            if (!isFocused())
                popover.popdown();
            return GLib.SOURCE_REMOVE;
        });
    });
    widget.add_controller(focus);

    return {popover, refresh: fill};
}

/**
 * Suggests the entities of Home Assistant: name, entity id and state, with
 * their icon.
 *
 * @param {Gtk.Widget} widget
 * @param {object} source {states: Map, getOverrides()}
 * @param {object} [options] see attachCompletion
 */
export function completeEntities(widget, source, options = {}) {
    let cache = null;
    return attachCompletion(widget, () => {
        // The states are loaded once the preferences are connected.
        if (cache?.states !== source.states) {
            const overrides = source.getOverrides();
            cache = {
                states: source.states,
                items: entityItems(source.states.values()).map(item => ({
                    ...item,
                    detail: `${item.key} · ${item.state.state}`,
                    gicon: getEntityIcon(item.key, item.state, overrides),
                })),
            };
        }
        return cache.items;
    }, options);
}

/**
 * Suggests the actions of Home Assistant (domain.service), with their name.
 *
 * @param {Gtk.Widget} widget
 * @param {object} source {services}
 * @param {object} [options] see attachCompletion
 */
export function completeActions(widget, source, options = {}) {
    let cache = null;
    return attachCompletion(widget, () => {
        if (cache?.services !== source.services) {
            cache = {
                services: source.services,
                items: serviceItems(source.services).map(item => ({
                    ...item,
                    gicon: getEntityIcon(`${item.key.split('.')[0]}.action`, undefined),
                })),
            };
        }
        return cache.items;
    }, options);
}

/**
 * Suggests the values an entity can take, for fields holding several values
 * separated by commas.
 *
 * @param {Gtk.Widget} widget
 * @param {object} source {states: Map}
 * @param {function(): string} getEntityId the entity compared
 * @param {object} [options] see attachCompletion
 */
export function completeStates(widget, source, getEntityId, options = {}) {
    return attachCompletion(widget, () => {
        const entityId = getEntityId();
        return stateItems(source.states.get(entityId), entityId.split('.')[0]);
    }, {multi: true, ...options});
}
