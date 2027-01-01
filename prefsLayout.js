// SPDX-License-Identifier: GPL-2.0-or-later
//
// Layout of the preferences window, like GNOME Settings: a sidebar with a
// search and the sections, and the selected section on the right, where
// sub-pages are pushed.

import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {matchItems} from './lib/completion.js';

const MAX_RESULTS = 60;

/** Text of a row title, which may hold escaped markup. */
function plainText(text, markup) {
    if (!markup)
        return text ?? '';
    return (text ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;/g, '\'').replace(/&apos;/g, '\'')
        .replace(/&amp;/g, '&');
}

/** Rows of preferences found under a widget. */
function collectRows(widget, found = []) {
    for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) {
        if (child instanceof Adw.PreferencesRow && child.title && child.visible && !child._noSearch)
            found.push(child);
        collectRows(child, found);
    }
    return found;
}

/** A page with a header bar, for the content side. */
function contentPage(title, content, tag = null) {
    const view = new Adw.ToolbarView({content});
    view.add_top_bar(new Adw.HeaderBar());
    const page = new Adw.NavigationPage({title, child: view});
    if (tag)
        page.tag = tag;
    return {page};
}

export class SidebarLayout {
    /**
     * @param {Adw.Window} window
     * @param {string} title shown above the sidebar
     */
    constructor(window, title) {
        this._window = window;
        this._sections = [];
        this._subpages = [];
        this._extraItems = () => [];

        // --- Content -------------------------------------------------------
        this._nav = new Adw.NavigationView();
        this._content = new Adw.NavigationPage({title, child: this._nav});

        // --- Sidebar -------------------------------------------------------
        this._search = new Gtk.SearchEntry({
            placeholder_text: _('Search'),
            margin_start: 12,
            margin_end: 12,
            margin_top: 6,
            margin_bottom: 6,
        });
        this._search.connect('search-changed', () => this._updateSearch());
        this._search.connect('activate', () => {
            const first = this._results.get_row_at_index(0);
            if (first)
                first._open();
        });
        this._search.connect('stop-search', () => {
            this._search.text = '';
        });

        this._list = new Gtk.ListBox({css_classes: ['navigation-sidebar']});
        this._list.connect('row-activated', (_l, row) => this.select(row._sectionId));
        this._list.set_header_func(row => {
            row.set_header(row._separated
                ? new Gtk.Separator({margin_top: 6, margin_bottom: 6, margin_start: 12, margin_end: 12})
                : null);
        });

        this._results = new Gtk.ListBox({css_classes: ['navigation-sidebar'], visible: false});
        this._results.connect('row-activated', (_l, row) => row._open());
        this._noResults = new Gtk.Label({
            label: _('No results'),
            css_classes: ['dim-label'],
            margin_top: 24,
            visible: false,
        });

        const lists = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
        lists.append(this._list);
        lists.append(this._results);
        lists.append(this._noResults);
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
        box.append(this._search);
        box.append(new Gtk.ScrolledWindow({
            child: lists,
            vexpand: true,
            hscrollbar_policy: Gtk.PolicyType.NEVER,
        }));
        const sidebarView = new Adw.ToolbarView({content: box});
        sidebarView.add_top_bar(new Adw.HeaderBar({
            title_widget: new Adw.WindowTitle({title}),
        }));

        this._split = new Adw.NavigationSplitView({
            sidebar: new Adw.NavigationPage({title, child: sidebarView}),
            content: this._content,
            min_sidebar_width: 220,
            max_sidebar_width: 280,
        });
        this._toasts = new Adw.ToastOverlay({child: this._split});
    }

    /** Puts the layout in the window, once the sections are added. */
    attach() {
        // Narrow windows show one side at a time.
        const breakpoint = new Adw.Breakpoint({
            condition: Adw.BreakpointCondition.parse('max-width: 600sp'),
        });
        breakpoint.add_setter(this._split, 'collapsed', true);
        this._window.add_breakpoint(breakpoint);
        // Needed by the breakpoints.
        this._window.width_request = 360;
        this._window.height_request = 360;
        this._window.set_content(this._toasts);

        const shortcuts = new Gtk.ShortcutController({scope: Gtk.ShortcutScope.GLOBAL});
        shortcuts.add_shortcut(new Gtk.Shortcut({
            trigger: Gtk.ShortcutTrigger.parse_string('<Control>f'),
            action: Gtk.CallbackAction.new(() => {
                this._split.show_content = false;
                this._search.grab_focus();
                return true;
            }),
        }));
        this._window.add_controller(shortcuts);
    }

    /**
     * Adds a section to the sidebar.
     *
     * @param {object} section
     * @param {string} section.id
     * @param {string} section.title
     * @param {string} section.icon icon name
     * @param {Gtk.Widget} section.content usually an Adw.PreferencesPage
     * @param {boolean} [section.separated] separator above it
     * @param {function(): void} [section.onShown] called when it is selected
     */
    addSection({id, title, icon, content, separated = false, onShown = null}) {
        const {page} = contentPage(title, content, id);
        this._nav.add(page);

        const badge = new Gtk.Label({
            label: '●',
            visible: false,
            css_classes: ['ha-badge'],
        });
        const box = new Gtk.Box({spacing: 12, margin_top: 6, margin_bottom: 6, margin_start: 6});
        box.append(new Gtk.Image({icon_name: icon}));
        box.append(new Gtk.Label({label: title, xalign: 0, hexpand: true}));
        box.append(badge);
        const row = new Gtk.ListBoxRow({child: box});
        row._sectionId = id;
        row._separated = separated;
        this._list.append(row);

        this._sections.push({id, title, content, page, row, badge, onShown});
    }

    _section(id) {
        return this._sections.find(s => s.id === id);
    }

    get selected() {
        return this._selected ?? null;
    }

    /** Shows a section, with none of its sub-pages. */
    select(id) {
        const section = this._section(id);
        if (!section)
            return;
        this._selected = id;
        if (this._list.get_selected_row() !== section.row)
            this._list.select_row(section.row);
        this._content.title = section.title;
        this._nav.replace([section.page]);
        this._split.show_content = true;
        section.onShown?.();
    }

    /**
     * Dot after a section name, e.g. the state of the connection.
     *
     * @param {string} id
     * @param {string|null} style 'ok', 'error' or null to hide it
     * @param {string} [tooltip]
     */
    setBadge(id, style, tooltip = '') {
        const {badge} = this._section(id);
        badge.visible = Boolean(style);
        badge.tooltip_text = tooltip;
        badge.css_classes = ['ha-badge', style === 'error' ? 'error' : 'success'];
    }

    /** Pushes a page on the content side. */
    push(title, content) {
        const {page} = contentPage(title, content);
        this._nav.push(page);
        return page;
    }

    pop() {
        this._nav.pop();
    }

    /**
     * A sub-page kept for the whole life of the window, so that its rows
     * are found by the search.
     *
     * @returns {function(): void} opens it
     */
    addSubpage(sectionId, title, content) {
        const {page} = contentPage(title, content);
        this._nav.add(page);
        const subpage = {sectionId, title, content, page};
        this._subpages.push(subpage);
        return () => this._openSubpage(subpage);
    }

    _openSubpage(subpage) {
        if (this._selected !== subpage.sectionId)
            this.select(subpage.sectionId);
        if (this._nav.visible_page !== subpage.page)
            this._nav.push(subpage.page);
    }

    /**
     * @param {string} text
     * @param {object} [options]
     * @param {string} [options.button] label of a button, "Undo" for example
     * @param {Function} [options.onClicked] called when the button is clicked
     */
    toast(text, {button = null, onClicked = null} = {}) {
        const toast = new Adw.Toast({title: text, timeout: button ? 6 : 3});
        if (button) {
            toast.button_label = button;
            toast.connect('button-clicked', () => onClicked?.());
        }
        this._toasts.add_toast(toast);
    }

    /**
     * More results for the search: [{title, subtitle, open}].
     *
     * @param {function(): object[]} getItems
     */
    setExtraSearchItems(getItems) {
        this._extraItems = getItems;
    }

    _searchItems() {
        const items = [];
        const addRows = (content, sectionId, where, open) => {
            for (const row of collectRows(content)) {
                const title = plainText(row.title, row.use_markup);
                items.push({
                    key: title,
                    // The explanation under the title is searched too.
                    label: `${where} ${plainText(row.subtitle ?? '', true)}`.trim(),
                    title,
                    subtitle: where,
                    open: () => {
                        open();
                        // Once the page is shown, so that it scrolls to the row.
                        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                            row.grab_focus();
                            return GLib.SOURCE_REMOVE;
                        });
                    },
                });
            }
        };
        for (const section of this._sections)
            addRows(section.content, section.id, section.title, () => this.select(section.id));
        for (const subpage of this._subpages) {
            const section = this._section(subpage.sectionId);
            addRows(subpage.content, subpage.sectionId, `${section.title} › ${subpage.title}`,
                () => this._openSubpage(subpage));
        }
        for (const item of this._extraItems())
            items.push({key: item.title, label: item.subtitle, ...item});
        return items;
    }

    _updateSearch() {
        const query = this._search.text.trim();
        let child;
        while ((child = this._results.get_first_child()))
            this._results.remove(child);

        this._list.visible = !query;
        this._results.visible = false;
        this._noResults.visible = false;
        if (!query)
            return;

        const found = matchItems(this._searchItems(), query, MAX_RESULTS);
        for (const item of found) {
            const box = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                margin_top: 4,
                margin_bottom: 4,
                margin_start: 6,
            });
            box.append(new Gtk.Label({
                label: item.title,
                xalign: 0,
                ellipsize: Pango.EllipsizeMode.END,
            }));
            box.append(new Gtk.Label({
                label: item.subtitle,
                xalign: 0,
                ellipsize: Pango.EllipsizeMode.END,
                css_classes: ['dim-label', 'caption'],
            }));
            const row = new Gtk.ListBoxRow({child: box});
            row._open = item.open;
            this._results.append(row);
        }
        this._results.visible = found.length > 0;
        this._noResults.visible = found.length === 0;
    }
}
