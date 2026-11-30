// SPDX-License-Identifier: GPL-2.0-or-later
//
// Dialog to pick an icon from the icon theme, or an image file.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {getMdiIcon, isMdiName, listMdiIcons} from './lib/mdi.js';

let iconNames = null;

/** Symbolic icon names of the current icon theme, sorted. */
export function getSymbolicIconNames() {
    if (!iconNames) {
        const theme = Gtk.IconTheme.get_for_display(Gdk.Display.get_default());
        iconNames = [...new Set(theme.get_icon_names()
            .filter(name => name.endsWith('-symbolic')))].sort();
    }
    return iconNames;
}

let mdiKeywords = null;

/** Home Assistant icons, as "mdi:name", sorted. */
function getMdiNames() {
    if (!mdiKeywords) {
        mdiKeywords = new Map(listMdiIcons().map(([name, keywords]) =>
            [`mdi:${name}`, keywords]));
    }
    return [...mdiKeywords.keys()].sort();
}

/** Short name shown under an icon. */
export function iconLabel(name) {
    return name.replace(/^mdi:/, '').replace(/-symbolic$/, '').replace(/[-_]/g, ' ');
}

/** Text used to match an icon name against the search terms. */
export function iconSearchText(name) {
    const keywords = mdiKeywords?.get(name);
    return keywords ? `${iconLabel(name)} ${keywords}` : iconLabel(name);
}

/**
 * Opens the icon picker. `onPicked` receives an icon name or an absolute
 * file path.
 */
export function pickIcon(parent, current, onPicked) {
    const window = new Adw.Window({
        title: _('Choose an icon'),
        modal: true,
        transient_for: parent,
        default_width: 560,
        default_height: 600,
    });

    const done = value => {
        onPicked(value);
        window.close();
    };

    const header = new Adw.HeaderBar();
    const fileButton = new Gtk.Button({
        label: _('Image file…'),
        tooltip_text: _('Use an image file as icon'),
    });
    fileButton.connect('clicked', () => {
        const filter = new Gtk.FileFilter({name: _('Images')});
        filter.add_pixbuf_formats();
        const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
        filters.append(filter);
        const dialog = new Gtk.FileDialog({
            title: _('Choose an image'),
            filters,
            default_filter: filter,
        });
        if (current?.startsWith('/'))
            dialog.initial_file = Gio.File.new_for_path(current);
        dialog.open(window, null, (_d, result) => {
            try {
                const path = dialog.open_finish(result)?.get_path();
                if (path)
                    done(path);
            } catch (e) {
                if (!e.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                    logError(e);
            }
        });
    });
    header.pack_end(fileButton);

    const search = new Gtk.SearchEntry({
        placeholder_text: _('Search icons (in English: lightbulb, lock, door…)'),
        hexpand: true,
    });
    const searchBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 6,
        margin_top: 6, margin_bottom: 6, margin_start: 12, margin_end: 12,
    });
    const sourceBox = new Gtk.Box({
        css_classes: ['linked'],
        halign: Gtk.Align.CENTER,
    });
    const mdiButton = new Gtk.ToggleButton({label: _('Home Assistant')});
    const themeButton = new Gtk.ToggleButton({label: _('GNOME'), group: mdiButton});
    sourceBox.append(mdiButton);
    sourceBox.append(themeButton);
    searchBox.append(sourceBox);
    searchBox.append(search);

    const sources = {
        mdi: getMdiNames(),
        theme: getSymbolicIconNames(),
    };
    const list = new Gtk.StringList();
    const filter = Gtk.CustomFilter.new(null);
    // Best matches first: names starting with the search, then the others.
    let rankTerm = '';
    const rank = name => {
        const label = iconLabel(name);
        if (!rankTerm)
            return 0;
        if (label === rankTerm)
            return 0;
        return label.startsWith(rankTerm) ? 1 : 2;
    };
    const sorter = Gtk.CustomSorter.new((a, b) =>
        rank(a.string) - rank(b.string) || (a.string < b.string ? -1 : a.string > b.string ? 1 : 0));
    const sorted = new Gtk.SortListModel({model: list, sorter});
    const filtered = new Gtk.FilterListModel({model: sorted, filter});
    const selection = new Gtk.SingleSelection({
        model: filtered, autoselect: false, can_unselect: true,
    });

    const factory = new Gtk.SignalListItemFactory();
    factory.connect('setup', (_f, item) => {
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            margin_top: 8, margin_bottom: 8, margin_start: 4, margin_end: 4,
        });
        box.append(new Gtk.Image({pixel_size: 32}));
        box.append(new Gtk.Label({
            css_classes: ['caption', 'dim-label'],
            ellipsize: Pango.EllipsizeMode.END,
            max_width_chars: 12,
            width_chars: 12,
        }));
        item.child = box;
    });
    factory.connect('bind', (_f, item) => {
        const name = item.item.string;
        const image = item.child.get_first_child();
        if (isMdiName(name))
            image.gicon = getMdiIcon(name);
        else
            image.icon_name = name;
        image.get_next_sibling().label = iconLabel(name);
        item.child.tooltip_text = name;
    });

    const grid = new Gtk.GridView({
        model: selection,
        factory,
        max_columns: 8,
        min_columns: 3,
        single_click_activate: true,
    });
    grid.connect('activate', (_g, position) => {
        const item = filtered.get_item(position);
        if (item)
            done(item.string);
    });

    const empty = new Adw.StatusPage({
        icon_name: 'edit-find-symbolic',
        title: _('No icon found'),
        description: _('Icon names are in English. Try the other icon set, or use an image file.'),
        vexpand: true,
        visible: false,
    });

    const scrolled = new Gtk.ScrolledWindow({
        child: grid,
        vexpand: true,
        hscrollbar_policy: Gtk.PolicyType.NEVER,
    });

    const applyFilter = () => {
        const terms = search.text.toLowerCase().split(/\s+/).filter(t => t);
        rankTerm = terms.join(' ');
        sorter.changed(Gtk.SorterChange.DIFFERENT);
        filter.set_filter_func(terms.length
            ? item => {
                const text = iconSearchText(item.string);
                return terms.every(term => text.includes(term));
            }
            : null);
        const none = filtered.get_n_items() === 0;
        empty.visible = none;
        scrolled.visible = !none;
        if (!none && terms.length)
            grid.scroll_to?.(0, Gtk.ListScrollFlags.NONE, null);
    };

    const showSource = source => {
        const names = sources[source];
        list.splice(0, list.get_n_items(), names);
        applyFilter();
        // Select the current icon when it is in this list.
        let position = Gtk.INVALID_LIST_POSITION;
        for (let i = 0; i < filtered.get_n_items(); i++) {
            if (filtered.get_item(i).string === current) {
                position = i;
                break;
            }
        }
        selection.selected = position;
        if (position !== Gtk.INVALID_LIST_POSITION)
            grid.scroll_to?.(position, Gtk.ListScrollFlags.NONE, null);
    };
    mdiButton.connect('toggled', () => mdiButton.active && showSource('mdi'));
    themeButton.connect('toggled', () => themeButton.active && showSource('theme'));

    let searchId = 0;
    search.connect('search-changed', () => {
        if (searchId)
            GLib.source_remove(searchId);
        searchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            searchId = 0;
            applyFilter();
            return GLib.SOURCE_REMOVE;
        });
    });
    // Enter picks the first match.
    search.connect('activate', () => {
        const item = filtered.get_item(0);
        if (item)
            done(item.string);
    });
    window.connect('close-request', () => {
        if (searchId)
            GLib.source_remove(searchId);
        searchId = 0;
        return false;
    });

    const content = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
    content.append(header);
    content.append(searchBox);
    content.append(scrolled);
    content.append(empty);
    window.content = content;

    const keys = new Gtk.EventControllerKey();
    keys.connect('key-pressed', (_c, keyval) => {
        if (keyval === Gdk.KEY_Escape) {
            window.close();
            return Gdk.EVENT_STOP;
        }
        return Gdk.EVENT_PROPAGATE;
    });
    window.add_controller(keys);

    // Home Assistant icons first, unless the current icon is a GNOME one.
    const fromTheme = current && !isMdiName(current) && !current.startsWith('/');
    (fromTheme ? themeButton : mdiButton).active = true;

    window.present();
    search.grab_focus();
    return window;
}
