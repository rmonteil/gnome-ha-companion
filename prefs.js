// SPDX-License-Identifier: GPL-2.0-or-later
//
// Preferences window.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {pickIcon} from './iconPicker.js';
import {HAClient} from './lib/haClient.js';
import {setKeepLoaded, setMdiDir} from './lib/mdi.js';
import {NetworkMonitor, UrlLocation, resolveUrl} from './lib/network.js';
import {keyringAvailable, lookupToken, storeToken} from './lib/tokenStore.js';
import {
    fmt, getDomain, getDomainName, getEntityIcon, getEntityName, parseOverrides,
    setGettext,
} from './lib/entities.js';

const MAX_SEARCH_RESULTS = 100;

const escape = text => GLib.markup_escape_text(text ?? '', -1);

function makeButton(iconName, tooltip, callback, cssClasses = ['flat']) {
    const button = new Gtk.Button({
        icon_name: iconName,
        tooltip_text: tooltip,
        valign: Gtk.Align.CENTER,
        css_classes: cssClasses,
    });
    button.connect('clicked', callback);
    return button;
}

/** Binds an enum (nick) setting to an Adw.ComboRow. */
function bindCombo(settings, key, row, values) {
    const sync = () => {
        const index = values.indexOf(settings.get_string(key));
        row.selected = index >= 0 ? index : 0;
    };
    sync();
    const id = settings.connect(`changed::${key}`, sync);
    row.connect('notify::selected', () => {
        const value = values[row.selected];
        if (value && value !== settings.get_string(key))
            settings.set_string(key, value);
    });
    row.connect('destroy', () => settings.disconnect(id));
}

/** Binds a string setting to an Adw.EntryRow saved with its apply button. */
function bindEntry(settings, key, row) {
    row.text = settings.get_string(key);
    row.show_apply_button = true;
    row.connect('apply', () => settings.set_string(key, row.text.trim()));
}

export default class HACompanionPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        setGettext(_);
        setMdiDir(this.dir.get_child('icons').get_child('mdi').get_path());
        setKeepLoaded(true);
        this._window = window;
        this._settings = this.getSettings();
        this._token = '';
        this._states = new Map();
        this._network = new NetworkMonitor();

        window.set_default_size(760, 820);
        window.search_enabled = true;

        window.add(this._buildConnectionPage());
        window.add(this._buildEntitiesPage());
        window.add(this._buildAppearancePage());

        const networkId = this._network.connect('changed', () => this._updateNetworkRows());
        this._network.init().then(() => this._updateNetworkRows()).catch(logError);

        lookupToken(this._settings).then(token => {
            this._token = token;
            this._tokenRow.text = token;
            this._updateNetworkRows();
            if (token)
                this._loadEntities({silent: true});
        }).catch(logError);

        window.connect('close-request', () => {
            this._network.disconnect(networkId);
            this._network.destroy();
            return false;
        });
    }

    _toast(text) {
        this._window.add_toast(new Adw.Toast({title: text, timeout: 3}));
    }

    _connectionConfig() {
        const s = this._settings;
        return {
            mode: s.get_string('connection-mode'),
            internalUrl: s.get_string('internal-url'),
            externalUrl: s.get_string('external-url'),
            homeSsids: s.get_strv('home-ssids'),
            wiredIsHome: s.get_boolean('wired-is-home'),
        };
    }

    // =====================================================================
    // Connection page
    // =====================================================================

    _buildConnectionPage() {
        const s = this._settings;
        const page = new Adw.PreferencesPage({
            title: _('Connection'),
            name: 'connection',
            icon_name: 'network-server-symbolic',
        });

        // --- Server ------------------------------------------------------
        const server = new Adw.PreferencesGroup({
            title: _('Home Assistant Server'),
            description: _('Create a long-lived access token from your Home Assistant profile page, in the Security tab.'),
        });
        page.add(server);

        const internalRow = new Adw.EntryRow({title: _('Internal URL (home network)')});
        bindEntry(s, 'internal-url', internalRow);
        internalRow.input_purpose = Gtk.InputPurpose.URL;
        server.add(internalRow);

        const externalRow = new Adw.EntryRow({title: _('External URL (everywhere else)')});
        bindEntry(s, 'external-url', externalRow);
        externalRow.input_purpose = Gtk.InputPurpose.URL;
        server.add(externalRow);

        this._tokenRow = new Adw.PasswordEntryRow({
            title: _('Long-lived access token'),
            show_apply_button: true,
        });
        this._tokenRow.connect('apply', async () => {
            this._token = this._tokenRow.text.trim();
            const where = await storeToken(s, this._token);
            if (!this._token)
                this._toast(_('Access token removed'));
            else if (where === 'keyring')
                this._toast(_('Access token saved in the GNOME keyring'));
            else
                this._toast(_('Access token saved in the extension settings'));
        });
        server.add(this._tokenRow);
        keyringAvailable().then(available => {
            if (!available) {
                this._tokenRow.title = _('Long-lived access token (keyring unavailable)');
            }
        });

        const tlsRow = new Adw.SwitchRow({
            title: _('Accept invalid certificates'),
            subtitle: _('Only enable this for self-signed certificates you trust'),
        });
        s.bind('allow-insecure-tls', tlsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        server.add(tlsRow);

        const testRow = new Adw.ActionRow({
            title: _('Test the connection'),
            subtitle: _('Checks the internal and the external URL'),
        });
        const testButton = new Gtk.Button({
            label: _('Test'),
            valign: Gtk.Align.CENTER,
        });
        testButton.connect('clicked', () => this._testConnection(testRow, testButton));
        testRow.add_suffix(testButton);
        testRow.activatable_widget = testButton;
        server.add(testRow);

        // --- Network detection ---------------------------------------------
        const network = new Adw.PreferencesGroup({
            title: _('Network Detection'),
            description: _('Like the official Android app, the internal URL is used while connected to one of your home Wi-Fi networks, and the external URL everywhere else.'),
        });
        page.add(network);

        const modeRow = new Adw.ComboRow({
            title: _('URL to use'),
            model: Gtk.StringList.new([
                _('Automatic'),
                _('Always the internal URL'),
                _('Always the external URL'),
            ]),
        });
        bindCombo(s, 'connection-mode', modeRow, ['auto', 'internal', 'external']);
        network.add(modeRow);

        this._currentNetworkRow = new Adw.ActionRow({
            title: _('Current network'),
            subtitle: _('Detecting…'),
        });
        this._addCurrentButton = new Gtk.Button({
            label: _('Add as home network'),
            valign: Gtk.Align.CENTER,
            sensitive: false,
        });
        this._addCurrentButton.connect('clicked', () => {
            const ssids = s.get_strv('home-ssids');
            for (const ssid of this._network.ssids) {
                if (!ssids.includes(ssid))
                    ssids.push(ssid);
            }
            s.set_strv('home-ssids', ssids);
        });
        this._currentNetworkRow.add_suffix(this._addCurrentButton);
        network.add(this._currentNetworkRow);

        this._urlInUseRow = new Adw.ActionRow({title: _('URL in use')});
        this._urlInUseRow.subtitle_selectable = true;
        network.add(this._urlInUseRow);

        const wiredRow = new Adw.SwitchRow({
            title: _('Wired connections are at home'),
            subtitle: _('Use the internal URL whenever an Ethernet cable is plugged in'),
        });
        s.bind('wired-is-home', wiredRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        network.add(wiredRow);

        // --- Home networks --------------------------------------------------
        this._ssidGroup = new Adw.PreferencesGroup({
            title: _('Home Wi-Fi Networks'),
            description: _('Network names (SSID), case sensitive'),
        });
        page.add(this._ssidGroup);
        this._ssidRows = [];

        this._addSsidRow = new Adw.EntryRow({
            title: _('Add a network'),
            show_apply_button: true,
        });
        this._addSsidRow.connect('apply', () => {
            const ssid = this._addSsidRow.text.trim();
            const ssids = s.get_strv('home-ssids');
            if (ssid && !ssids.includes(ssid))
                s.set_strv('home-ssids', [...ssids, ssid]);
            this._addSsidRow.text = '';
        });
        this._ssidGroup.add(this._addSsidRow);
        this._rebuildSsids();

        // --- Advanced -----------------------------------------------------
        const advanced = new Adw.PreferencesGroup({title: _('Advanced')});
        page.add(advanced);
        const delayRow = new Adw.SpinRow({
            title: _('Maximum delay between reconnection attempts'),
            subtitle: _('In seconds'),
            adjustment: new Gtk.Adjustment({lower: 5, upper: 600, step_increment: 5, page_increment: 30}),
        });
        s.bind('reconnect-max-delay', delayRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        advanced.add(delayRow);

        const ids = [
            s.connect('changed::home-ssids', () => {
                this._rebuildSsids();
                this._updateNetworkRows();
            }),
            ...['internal-url', 'external-url', 'connection-mode', 'wired-is-home']
                .map(key => s.connect(`changed::${key}`, () => this._updateNetworkRows())),
        ];
        page.connect('destroy', () => ids.forEach(id => s.disconnect(id)));

        return page;
    }

    _rebuildSsids() {
        this._ssidRows.forEach(row => this._ssidGroup.remove(row));
        this._ssidRows = [];

        for (const ssid of this._settings.get_strv('home-ssids')) {
            const row = new Adw.ActionRow({title: escape(ssid)});
            row.add_prefix(new Gtk.Image({icon_name: 'network-wireless-symbolic'}));
            row.add_suffix(makeButton('user-trash-symbolic', _('Remove'), () => {
                this._settings.set_strv('home-ssids',
                    this._settings.get_strv('home-ssids').filter(x => x !== ssid));
            }));
            this._ssidGroup.add(row);
            this._ssidRows.push(row);
        }
        // Keep the "add" row last.
        this._ssidGroup.remove(this._addSsidRow);
        this._ssidGroup.add(this._addSsidRow);
    }

    _updateNetworkRows() {
        if (!this._currentNetworkRow)
            return;
        const net = this._network;
        const homeSsids = this._settings.get_strv('home-ssids');

        let subtitle;
        if (!net.available)
            subtitle = _('NetworkManager is not available');
        else if (net.ssids.length)
            subtitle = fmt(_('Wi-Fi: %s'), net.ssids.join(', '));
        else if (net.wired)
            subtitle = _('Wired connection');
        else
            subtitle = _('Not connected to a Wi-Fi network');
        this._currentNetworkRow.subtitle = escape(subtitle);
        this._addCurrentButton.sensitive = net.ssids.some(ssid => !homeSsids.includes(ssid));

        const info = resolveUrl(this._connectionConfig(), net);
        let where;
        if (info.location === UrlLocation.INTERNAL)
            where = _('Internal URL');
        else if (info.location === UrlLocation.EXTERNAL)
            where = _('External URL');
        else
            where = _('No URL configured');
        const home = info.atHome ? _('at home') : _('away from home');
        this._urlInUseRow.subtitle = escape(info.url
            ? `${where} (${home}) · ${info.url}`
            : where);
    }

    async _testConnection(row, button) {
        const s = this._settings;
        const token = this._token;
        if (!token) {
            row.subtitle = escape(_('Save an access token first'));
            return;
        }

        const targets = [
            [_('Internal'), s.get_string('internal-url')],
            [_('External'), s.get_string('external-url')],
        ].filter(([, url]) => url.trim());
        if (!targets.length) {
            row.subtitle = escape(_('Enter at least one URL'));
            return;
        }

        button.sensitive = false;
        row.subtitle = escape(_('Testing…'));
        const results = [];
        for (const [label, url] of targets) {
            // eslint-disable-next-line no-await-in-loop
            const result = await this._tryConnect(url, token);
            result.client?.destroy();
            results.push(result.ok
                ? fmt(_('%s: connected to %s (%s)'), label,
                    result.config?.location_name ?? 'Home Assistant',
                    result.config?.version ?? '?')
                : fmt(_('%s: %s'), label, result.error));
        }
        row.subtitle = escape(results.join('\n'));
        button.sensitive = true;
    }

    async _tryConnect(url, token) {
        const client = new HAClient({autoReconnect: false, subscribe: false});
        try {
            client.configure({
                url,
                token,
                allowInsecure: this._settings.get_boolean('allow-insecure-tls'),
            });
            await client.waitForConnection();
            return {ok: true, client, config: client.config};
        } catch (e) {
            let error = e.message;
            if (client.state === 'auth-failed')
                error = _('invalid access token');
            else if (client.state === 'invalid-url')
                error = _('invalid URL');
            else if (error === 'timeout')
                error = _('no answer');
            client.destroy();
            return {ok: false, error};
        }
    }

    // =====================================================================
    // Entities page
    // =====================================================================

    _buildEntitiesPage() {
        const s = this._settings;
        const page = new Adw.PreferencesPage({
            title: _('Entities'),
            name: 'entities',
            icon_name: 'view-list-symbolic',
        });

        this._panelGroup = new Adw.PreferencesGroup({
            title: _('Top Bar'),
            description: _('Entities shown next to the icon in the top bar'),
        });
        page.add(this._panelGroup);
        this._panelRows = [];
        this._panelGroup.set_header_suffix(this._makeAddButton());

        this._menuGroup = new Adw.PreferencesGroup({
            title: _('Menu'),
            description: _('Entities listed when the indicator is clicked'),
        });
        page.add(this._menuGroup);
        this._menuRows = [];
        this._menuGroup.set_header_suffix(this._makeAddButton());

        const options = new Adw.PreferencesGroup({title: _('Options')});
        page.add(options);
        const actionsRow = new Adw.SwitchRow({
            title: _('Control entities from the menu'),
            subtitle: _('Toggle lights and switches, lock or unlock, activate scenes and scripts, press buttons'),
        });
        s.bind('enable-actions', actionsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        options.add(actionsRow);
        const allRow = new Adw.SwitchRow({
            title: _('Show all entities'),
            subtitle: _('Adds a submenu per domain listing every entity of Home Assistant'),
        });
        s.bind('show-all-entities', allRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        options.add(allRow);
        const richRow = new Adw.SwitchRow({
            title: _('Rich controls'),
            subtitle: _('Sliders for brightness, volume, cover position and numbers, buttons for thermostats'),
        });
        s.bind('show-rich-controls', richRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        options.add(richRow);
        const notificationsRow = new Adw.SwitchRow({
            title: _('Home Assistant notifications'),
            subtitle: _('Show new Home Assistant notifications on the desktop and list them in the menu'),
        });
        s.bind('relay-notifications', notificationsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        options.add(notificationsRow);

        // --- Search (shown in the "Add Entities" window) -----------------
        this._searchGroup = new Adw.PreferencesGroup({
            description: _('Entities are loaded from Home Assistant. Use the Top Bar and Menu buttons to show or hide an entity.'),
        });
        const reloadButton = makeButton('view-refresh-symbolic', _('Reload entities'),
            () => this._loadEntities());
        this._searchGroup.set_header_suffix(reloadButton);

        this._searchEntry = new Gtk.SearchEntry({
            placeholder_text: _('Search by name or entity id'),
            hexpand: true,
            margin_bottom: 12,
        });
        this._searchEntry.connect('search-changed', () => this._updateSearch());
        this._searchGroup.add(this._searchEntry);

        this._searchStatus = new Gtk.Label({
            xalign: 0,
            wrap: true,
            css_classes: ['dim-label'],
            margin_bottom: 6,
        });
        this._searchGroup.add(this._searchStatus);

        this._searchList = new Gtk.ListBox({
            selection_mode: Gtk.SelectionMode.NONE,
            css_classes: ['boxed-list'],
        });
        this._searchGroup.add(this._searchList);

        this._rebuildSelected();
        this._updateSearch();

        const ids = ['panel-entities', 'menu-entities'].map(key =>
            s.connect(`changed::${key}`, () => {
                this._rebuildSelected();
                this._syncSearchToggles();
            }));
        page.connect('destroy', () => ids.forEach(id => s.disconnect(id)));

        return page;
    }

    _makeAddButton() {
        const content = new Adw.ButtonContent({
            icon_name: 'list-add-symbolic',
            label: _('Add Entities'),
        });
        const button = new Gtk.Button({
            child: content,
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        button.connect('clicked', () => this._showAddWindow());
        return button;
    }

    /** Window to search the entities and add them to the top bar or menu. */
    _showAddWindow() {
        if (!this._addWindow) {
            const page = new Adw.PreferencesPage();
            page.add(this._searchGroup);
            const view = new Adw.ToolbarView({content: page});
            view.add_top_bar(new Adw.HeaderBar());
            this._addWindow = new Adw.Window({
                title: _('Add Entities'),
                modal: true,
                transient_for: this._window,
                hide_on_close: true,
                default_width: 640,
                default_height: 720,
                content: view,
            });
            this._window.connect('close-request', () => {
                this._addWindow.destroy();
                return false;
            });
        }
        this._addWindow.present();
        this._searchEntry.grab_focus();
    }

    async _loadEntities({silent = false} = {}) {
        if (!this._token) {
            if (!silent)
                this._toast(_('Save an access token first'));
            return;
        }
        this._searchStatus.label = _('Loading entities…');

        const preferred = resolveUrl(this._connectionConfig(), this._network).url;
        const urls = [...new Set([preferred,
            this._settings.get_string('internal-url'),
            this._settings.get_string('external-url')].filter(u => u.trim()))];

        let lastError = _('No URL configured');
        for (const url of urls) {
            // eslint-disable-next-line no-await-in-loop
            const result = await this._tryConnect(url, this._token);
            if (!result.ok) {
                lastError = result.error;
                continue;
            }
            try {
                // eslint-disable-next-line no-await-in-loop
                const states = await result.client.fetchStates();
                this._states = new Map(states.map(state => [state.entity_id, state]));
                this._rebuildSelected();
                this._updateSearch();
                if (!silent)
                    this._toast(fmt(_('%d entities loaded'), states.length));
                return;
            } catch (e) {
                lastError = e.message;
            } finally {
                result.client.destroy();
            }
        }
        this._searchStatus.label = fmt(_('Could not load the entities: %s'), lastError);
    }

    _getOverrides() {
        return parseOverrides(this._settings.get_string('entity-overrides'));
    }

    _setOverride(entityId, field, value) {
        const overrides = this._getOverrides();
        const entry = {...overrides[entityId]};
        if (typeof value === 'string')
            value = value.trim();
        const empty = value === '' || value === false || value === null ||
            (Array.isArray(value) && value.length === 0);
        if (empty)
            delete entry[field];
        else
            entry[field] = value;
        if (Object.keys(entry).length)
            overrides[entityId] = entry;
        else
            delete overrides[entityId];
        this._settings.set_string('entity-overrides', JSON.stringify(overrides));
    }

    _rebuildSelected() {
        this._rebuildSelectedGroup('panel-entities', this._panelGroup, '_panelRows');
        this._rebuildSelectedGroup('menu-entities', this._menuGroup, '_menuRows');
    }

    _rebuildSelectedGroup(key, group, rowsField) {
        this[rowsField].forEach(row => group.remove(row));
        this[rowsField] = [];

        const ids = this._settings.get_strv(key);
        const overrides = this._getOverrides();

        if (ids.length === 0) {
            const row = new Adw.ActionRow({
                title: escape(_('No entities yet')),
                subtitle: escape(_('Click “Add Entities” to choose some')),
                activatable: true,
            });
            row.add_suffix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
            row.connect('activated', () => this._showAddWindow());
            group.add(row);
            this[rowsField].push(row);
            return;
        }

        const move = (from, to) => {
            const list = this._settings.get_strv(key);
            const [item] = list.splice(from, 1);
            list.splice(to, 0, item);
            this._settings.set_strv(key, list);
        };

        ids.forEach((entityId, index) => {
            const state = this._states.get(entityId);
            const name = getEntityName(entityId, state, overrides);
            const row = new Adw.ExpanderRow({
                title: escape(name),
                subtitle: name === entityId ? '' : escape(entityId),
            });
            const preview = new Gtk.Image({gicon: getEntityIcon(entityId, state, overrides)});
            row.add_prefix(preview);

            const up = makeButton('go-up-symbolic', _('Move up'), () => move(index, index - 1));
            up.sensitive = index > 0;
            const down = makeButton('go-down-symbolic', _('Move down'), () => move(index, index + 1));
            down.sensitive = index < ids.length - 1;
            const remove = makeButton('user-trash-symbolic', _('Remove'), () => {
                this._settings.set_strv(key,
                    this._settings.get_strv(key).filter((_x, i) => i !== index));
            });
            // Adw.ExpanderRow prepends suffixes: add them right to left.
            row.add_suffix(remove);
            row.add_suffix(down);
            row.add_suffix(up);

            const nameRow = new Adw.EntryRow({
                title: _('Custom name'),
                text: overrides[entityId]?.name ?? '',
                show_apply_button: true,
            });
            nameRow.connect('apply', () => {
                this._setOverride(entityId, 'name', nameRow.text);
                row.title = escape(getEntityName(entityId, state, this._getOverrides()));
            });
            row.add_row(nameRow);

            const iconRow = new Adw.EntryRow({
                title: _('Custom icon (mdi:name, icon name or image path)'),
                text: overrides[entityId]?.icon ?? '',
                show_apply_button: true,
            });
            const applyIcon = value => {
                iconRow.text = value;
                this._setOverride(entityId, 'icon', value);
                preview.gicon = getEntityIcon(entityId, state, this._getOverrides());
            };
            iconRow.connect('apply', () => applyIcon(iconRow.text));
            const resetIcon = makeButton('edit-clear-symbolic', _('Default icon'),
                () => applyIcon(''));
            const chooseIcon = makeButton('view-app-grid-symbolic', _('Choose an icon'),
                () => pickIcon(this._window, iconRow.text.trim(), applyIcon));
            iconRow.add_suffix(resetIcon);
            iconRow.add_suffix(chooseIcon);
            row.add_row(iconRow);

            const inPanel = key === 'panel-entities';
            const field = inPanel ? 'panelIcon' : 'menuIcon';
            const showValues = ['', 'show', 'hide'];
            const showIconRow = new Adw.ComboRow({
                title: inPanel ? _('Icon in the top bar') : _('Icon in the menu'),
                model: Gtk.StringList.new([
                    _('Default (Appearance tab)'), _('Show'), _('Hide'),
                ]),
                selected: Math.max(0, showValues.indexOf(overrides[entityId]?.[field] ?? '')),
            });
            showIconRow.connect('notify::selected', () =>
                this._setOverride(entityId, field, showValues[showIconRow.selected] ?? ''));
            row.add_row(showIconRow);

            this._addConditionRows(row, entityId);

            group.add(row);
            this[rowsField].push(row);
        });
    }

    /**
     * Rows editing the display conditions of an entity, inside its
     * expander row.
     */
    _addConditionRows(expander, entityId) {
        const override = this._getOverrides()[entityId] ?? {};
        const conditions = (override.conditions ?? []).map(c => ({...c}));
        const conditionRows = [];
        let saveId = 0;

        const save = () => {
            if (saveId)
                GLib.source_remove(saveId);
            // Typing would otherwise resubscribe the extension on every key.
            saveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                saveId = 0;
                this._setOverride(entityId, 'conditions',
                    conditions.filter(c => c.entity.trim()).map(c => ({
                        entity: c.entity.trim(), op: c.op, value: c.value.trim(),
                    })));
                return GLib.SOURCE_REMOVE;
            });
        };
        expander.connect('destroy', () => {
            if (saveId) {
                GLib.source_remove(saveId);
                saveId = 0;
            }
        });

        const header = new Adw.ActionRow({
            title: escape(_('Display conditions')),
            subtitle: escape(_('Show this entity only while other entities are in a given state, e.g. a camera while motion is detected')),
        });
        const addButton = makeButton('list-add-symbolic', _('Add a condition'), () => {
            const condition = {entity: '', op: 'eq', value: 'on'};
            conditions.push(condition);
            insertConditionRow(condition, true);
            updateOptions();
        });
        header.add_suffix(addButton);
        expander.add_row(header);

        const matchRow = new Adw.ComboRow({
            title: _('Show when'),
            model: Gtk.StringList.new([_('All conditions are met'), _('Any condition is met')]),
            selected: override.match === 'any' ? 1 : 0,
        });
        matchRow.connect('notify::selected', () =>
            this._setOverride(entityId, 'match', matchRow.selected === 1 ? 'any' : ''));

        const notifyRow = new Adw.SwitchRow({
            title: _('Notify when it appears'),
            active: Boolean(override.notify),
        });
        notifyRow.connect('notify::active', () =>
            this._setOverride(entityId, 'notify', notifyRow.active));

        const popupRow = new Adw.SwitchRow({
            title: _('Open the menu when it appears'),
            subtitle: _('Only for entities shown in the menu'),
            active: Boolean(override.popup),
        });
        popupRow.connect('notify::active', () =>
            this._setOverride(entityId, 'popup', popupRow.active));

        const operators = ['eq', 'ne', 'gt', 'lt'];
        const operatorLabels = [_('is'), _('is not'), _('is above'), _('is below')];

        const insertConditionRow = (condition, focus = false) => {
            const box = new Gtk.Box({
                spacing: 6,
                margin_start: 12,
                margin_end: 12,
                margin_top: 6,
                margin_bottom: 6,
            });
            const entityEntry = new Gtk.Entry({
                text: condition.entity,
                placeholder_text: 'binary_sensor.motion',
                hexpand: true,
                tooltip_text: _('Entity id'),
            });
            const operator = Gtk.DropDown.new_from_strings(operatorLabels);
            operator.selected = Math.max(0, operators.indexOf(condition.op));
            operator.valign = Gtk.Align.CENTER;
            const valueEntry = new Gtk.Entry({
                text: condition.value ?? '',
                placeholder_text: 'on',
                width_chars: 8,
                max_width_chars: 10,
                hexpand: false,
                tooltip_text: _('State to compare with. Several values can be separated by commas.'),
            });
            const hint = new Gtk.Label({
                xalign: 0,
                css_classes: ['dim-label', 'caption'],
                margin_start: 12,
                margin_bottom: 6,
                ellipsize: 3, // Pango.EllipsizeMode.END
            });
            const updateHint = () => {
                const id = entityEntry.text.trim();
                const state = this._states.get(id);
                if (!id)
                    hint.label = '';
                else if (state)
                    hint.label = fmt(_('%s, currently: %s'), getEntityName(id, state, {}), state.state);
                else if (this._states.size)
                    hint.label = _('Unknown entity');
                else
                    hint.label = '';
            };
            updateHint();

            entityEntry.connect('changed', () => {
                condition.entity = entityEntry.text;
                updateHint();
                save();
            });
            operator.connect('notify::selected', () => {
                condition.op = operators[operator.selected];
                save();
            });
            valueEntry.connect('changed', () => {
                condition.value = valueEntry.text;
                save();
            });

            const container = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
            const listRow = new Gtk.ListBoxRow({activatable: false, child: container});
            const remove = makeButton('user-trash-symbolic', _('Remove'), () => {
                conditions.splice(conditions.indexOf(condition), 1);
                expander.remove(listRow);
                conditionRows.splice(conditionRows.indexOf(listRow), 1);
                save();
                updateOptions();
            });

            box.append(new Gtk.Label({label: _('If'), css_classes: ['dim-label']}));
            box.append(entityEntry);
            box.append(operator);
            box.append(valueEntry);
            box.append(remove);
            container.append(box);
            container.append(hint);

            // Keep the conditions above the option rows.
            [matchRow, notifyRow, popupRow].forEach(r => r.get_parent() && expander.remove(r));
            expander.add_row(listRow);
            conditionRows.push(listRow);
            [matchRow, notifyRow, popupRow].forEach(r => expander.add_row(r));
            if (focus)
                entityEntry.grab_focus();
        };

        const updateOptions = () => {
            matchRow.visible = conditions.length > 1;
            notifyRow.visible = conditions.length > 0;
            popupRow.visible = conditions.length > 0;
        };

        [matchRow, notifyRow, popupRow].forEach(r => expander.add_row(r));
        conditions.forEach(c => insertConditionRow(c));
        updateOptions();
    }

    _updateSearch() {
        let child;
        while ((child = this._searchList.get_first_child()))
            this._searchList.remove(child);
        this._searchToggles = [];

        if (this._states.size === 0) {
            this._searchStatus.label = this._token
                ? _('No entities loaded yet. Check the connection, then press the reload button.')
                : _('Configure the connection first, then press the reload button.');
            this._searchList.visible = false;
            return;
        }

        const query = this._searchEntry.text.trim().toLowerCase();
        const all = [...this._states.values()]
            .filter(state => {
                if (!query)
                    return true;
                const name = String(state.attributes?.friendly_name ?? '').toLowerCase();
                return state.entity_id.includes(query) || name.includes(query) ||
                    getDomainName(getDomain(state.entity_id)).toLowerCase().includes(query);
            })
            .sort((a, b) => a.entity_id.localeCompare(b.entity_id));

        const shown = all.slice(0, MAX_SEARCH_RESULTS);
        this._searchStatus.label = all.length > shown.length
            ? fmt(_('%d entities match, showing the first %d. Refine the search.'), all.length, shown.length)
            : fmt(_('%d entities'), all.length);
        this._searchList.visible = shown.length > 0;

        const overrides = this._getOverrides();
        for (const state of shown) {
            const entityId = state.entity_id;
            const value = `${state.state}${state.attributes?.unit_of_measurement
                ? ` ${state.attributes.unit_of_measurement}` : ''}`;
            const row = new Adw.ActionRow({
                title: escape(getEntityName(entityId, state, overrides)),
                subtitle: escape(`${entityId} · ${value}`),
            });
            row.add_prefix(new Gtk.Image({gicon: getEntityIcon(entityId, state, overrides)}));

            for (const [key, label, tooltip] of [
                ['panel-entities', _('Top bar'), _('Show in the top bar')],
                ['menu-entities', _('Menu'), _('Show in the menu')],
            ]) {
                const toggle = new Gtk.ToggleButton({
                    label,
                    tooltip_text: tooltip,
                    valign: Gtk.Align.CENTER,
                    active: this._settings.get_strv(key).includes(entityId),
                });
                toggle.connect('toggled', () => {
                    if (this._syncingToggles)
                        return;
                    const list = this._settings.get_strv(key).filter(id => id !== entityId);
                    if (toggle.active)
                        list.push(entityId);
                    this._settings.set_strv(key, list);
                });
                row.add_suffix(toggle);
                this._searchToggles.push({toggle, key, entityId});
            }
            this._searchList.append(row);
        }
    }

    _syncSearchToggles() {
        this._syncingToggles = true;
        for (const {toggle, key, entityId} of this._searchToggles ?? [])
            toggle.active = this._settings.get_strv(key).includes(entityId);
        this._syncingToggles = false;
    }

    // =====================================================================
    // Appearance page
    // =====================================================================

    _buildAppearancePage() {
        const s = this._settings;
        const page = new Adw.PreferencesPage({
            title: _('Appearance'),
            name: 'appearance',
            icon_name: 'applications-graphics-symbolic',
        });

        const panel = new Adw.PreferencesGroup({title: _('Top Bar')});
        page.add(panel);

        const positionRow = new Adw.ComboRow({
            title: _('Position'),
            model: Gtk.StringList.new([_('Left'), _('Center'), _('Right')]),
        });
        bindCombo(s, 'panel-position', positionRow, ['left', 'center', 'right']);
        panel.add(positionRow);

        const indexRow = new Adw.SpinRow({
            title: _('Order'),
            subtitle: _('Place among the visible indicators of the area, 0 is the first one'),
            adjustment: new Gtk.Adjustment({lower: 0, upper: 20, step_increment: 1}),
        });
        s.bind('panel-index', indexRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        panel.add(indexRow);

        const iconRow = new Adw.SwitchRow({
            title: _('Show the Home Assistant icon'),
            subtitle: _('Always shown when no entity is selected for the top bar'),
        });
        s.bind('show-panel-icon', iconRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        panel.add(iconRow);

        const entityIconsRow = new Adw.SwitchRow({
            title: _('Show entity icons'),
            subtitle: _('Can be changed for each entity in the Entities tab'),
        });
        s.bind('show-entity-icons', entityIconsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        panel.add(entityIconsRow);

        const formatRow = new Adw.EntryRow({title: _('Text format')});
        bindEntry(s, 'panel-format', formatRow);
        panel.add(formatRow);

        const formatHelp = new Adw.ActionRow({
            title: _('Available placeholders'),
            subtitle: escape(_('{value}: state with its unit, {state}: state only, {unit}: unit, {name}: entity name. Example: {name} {value}')),
        });
        formatHelp.add_css_class('property');
        panel.add(formatHelp);

        const separatorRow = new Adw.EntryRow({title: _('Separator between entities')});
        bindEntry(s, 'panel-separator', separatorRow);
        panel.add(separatorRow);

        const decimalsRow = new Adw.SpinRow({
            title: _('Decimal places'),
            subtitle: _('-1 keeps the value sent by Home Assistant'),
            adjustment: new Gtk.Adjustment({lower: -1, upper: 6, step_increment: 1}),
        });
        s.bind('decimal-places', decimalsRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        panel.add(decimalsRow);

        const menu = new Adw.PreferencesGroup({title: _('Menu')});
        page.add(menu);

        const groupRow = new Adw.ComboRow({
            title: _('Group entities'),
            model: Gtk.StringList.new([_('No grouping'), _('By domain'), _('By area (room)')]),
        });
        bindCombo(s, 'menu-group-by', groupRow, ['none', 'domain', 'area']);
        menu.add(groupRow);

        const menuIconsRow = new Adw.SwitchRow({
            title: _('Show entity icons'),
            subtitle: _('Can be changed for each entity in the Entities tab'),
        });
        s.bind('show-menu-entity-icons', menuIconsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        menu.add(menuIconsRow);

        const lastChangedRow = new Adw.SwitchRow({
            title: _('Show when entities last changed'),
        });
        s.bind('menu-show-last-changed', lastChangedRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        menu.add(lastChangedRow);

        const cameraRow = new Adw.SpinRow({
            title: _('Camera refresh interval'),
            subtitle: _('Seconds between two images while the menu is open'),
            adjustment: new Gtk.Adjustment({lower: 1, upper: 60, step_increment: 1}),
        });
        s.bind('camera-refresh-interval', cameraRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        menu.add(cameraRow);

        const cameraWidthRow = new Adw.SpinRow({
            title: _('Camera image width'),
            subtitle: _('In pixels'),
            adjustment: new Gtk.Adjustment({lower: 160, upper: 960, step_increment: 20}),
        });
        s.bind('camera-width', cameraWidthRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        menu.add(cameraWidthRow);

        // --- About ------------------------------------------------------
        const about = new Adw.PreferencesGroup({title: _('About')});
        page.add(about);
        const aboutRow = new Adw.ActionRow({
            title: escape(this.metadata.name),
            subtitle: escape(fmt(_('Version %s'), this.metadata['version-name'] ?? this.metadata.version ?? '')),
        });
        const linkButton = new Gtk.LinkButton({
            label: _('Website'),
            uri: this.metadata.url,
            valign: Gtk.Align.CENTER,
        });
        aboutRow.add_suffix(linkButton);
        about.add(aboutRow);

        return page;
    }
}
