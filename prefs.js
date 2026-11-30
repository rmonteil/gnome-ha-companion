// SPDX-License-Identifier: GPL-2.0-or-later
//
// Preferences window.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {pickIcon} from './iconPicker.js';
import {ShortcutsPage} from './prefsShortcuts.js';
import {
    addClickActionRows, addColorRows, addConditionRows, addEffectRuleRows, addStateLabelRows,
    clickActionSummary, colorsSummary, conditionsSummary, effectLabels, effectRulesSummary,
    stateLabelsSummary,
} from './prefsEditors.js';
import {forPlace} from './lib/conditions.js';
import {exportConfig, importConfig} from './lib/configFile.js';
import {notifyServiceName} from './lib/mobileApp.js';
import {
    DEFAULT_EFFECT_COLOR, DEFAULT_EFFECT_DURATION, EFFECTS, EFFECT_PRESETS, MAX_EFFECT_DURATION,
} from './lib/effects.js';
import {
    foldMenuSettings, joinMenuSettings, migrateOverrides, reconcileOrder, sortByOrder,
    splitMenuSettings,
} from './lib/entityList.js';
import {HAClient, normalizeBaseUrl} from './lib/haClient.js';
import {setKeepLoaded, setMdiDir} from './lib/mdi.js';
import {NetworkMonitor, UrlLocation, resolveUrl} from './lib/network.js';
import {keyringAvailable, lookupToken, storeToken} from './lib/tokenStore.js';
import {
    fmt, formatEntityState, getDomain, getDomainName, getEntityIcon, getEntityName,
    parseOverrides, setGettext,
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
        this._services = {};
        this._network = new NetworkMonitor();

        window.set_default_size(760, 820);
        window.search_enabled = true;

        const css = new Gtk.CssProvider();
        const style = `.ha-tag { font-size: 0.8em; font-weight: bold; padding: 2px 8px;
            border-radius: 99px; background: alpha(@accent_bg_color, 0.15); color: @accent_color; }
            .ha-tag-off { background: alpha(currentColor, 0.08); color: alpha(currentColor, 0.45); }
            .ha-dragged { opacity: 0.4; }
            .ha-drag-icon { padding: 8px 14px; border-radius: 8px;
                background: @card_bg_color; box-shadow: 0 2px 6px alpha(black, 0.3); }`;
        if (css.load_from_string)
            css.load_from_string(style);
        else
            css.load_from_data(style, -1);
        Gtk.StyleContext.add_provider_for_display(window.get_display(),
            css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);

        this._migrate();

        window.add(this._buildConnectionPage());
        window.add(this._buildEntitiesPage());
        window.add(this._buildAppearancePage());
        const prefs = this;
        window.add(new ShortcutsPage({
            settings: this._settings,
            window,
            get states() {
                return prefs._states;
            },
            get services() {
                return prefs._services;
            },
            getOverrides: () => this._getOverrides(),
            pushPage: (title, groups) => this._pushPage(title, groups),
        }).page);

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
            subtitle: _('For a self-signed certificate on the internal URL only. The external URL always needs a valid certificate.'),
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
        const device = new Adw.PreferencesGroup({
            title: _('This Computer in Home Assistant'),
            description: _('Registers this computer like the mobile app: Home Assistant can then send it notifications with buttons and receive its sensors. To remove it, delete the device in Home Assistant.'),
        });
        page.add(device);
        const deviceRow = new Adw.SwitchRow({title: _('Register this computer')});
        s.bind('mobile-app-enabled', deviceRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        device.add(deviceRow);
        const deviceNameRow = new Adw.EntryRow({
            title: fmt(_('Name in Home Assistant (empty: %s)'), GLib.get_host_name()),
        });
        bindEntry(s, 'mobile-app-device-name', deviceNameRow);
        device.add(deviceNameRow);
        const serviceRow = new Adw.ActionRow({
            title: _('Notification action'),
            subtitle_selectable: true,
        });
        const updateService = () => {
            const name = s.get_string('mobile-app-device-name').trim() || GLib.get_host_name();
            let registered = false;
            try {
                registered = Boolean(JSON.parse(s.get_string('mobile-app-registration') || '{}').webhook_id);
            } catch {}
            serviceRow.subtitle = s.get_boolean('mobile-app-enabled')
                ? `${notifyServiceName(name)}${registered ? '' : ` (${_('not registered yet')})`}`
                : _('Turn on the registration first');
        };
        updateService();
        const serviceIds = ['mobile-app-enabled', 'mobile-app-device-name', 'mobile-app-registration']
            .map(key => s.connect(`changed::${key}`, updateService));
        page.connect('destroy', () => serviceIds.forEach(id => s.disconnect(id)));
        device.add(serviceRow);
        const sensorsRow = new Adw.SwitchRow({
            title: _('Send the sensors of this computer'),
            subtitle: _('Screen locked, user active (input in the last 5 minutes), suspended, battery'),
        });
        s.bind('mobile-app-sensors', sensorsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        s.bind('mobile-app-enabled', sensorsRow, 'sensitive', Gio.SettingsBindFlags.GET);
        device.add(sensorsRow);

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
                // As in the extension: only for the internal URL.
                allowInsecure: this._settings.get_boolean('allow-insecure-tls') &&
                    normalizeBaseUrl(url) === normalizeBaseUrl(this._settings.get_string('internal-url')),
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

        this._entitiesGroup = new Adw.PreferencesGroup({
            title: _('Entities'),
            description: _('Click an entity to set it up. Drag it to change the order, used in the top bar and in the menu.'),
        });
        page.add(this._entitiesGroup);
        this._listRows = [];
        this._entitiesGroup.set_header_suffix(this._makeAddButton());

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
        const assistRow = new Adw.SwitchRow({
            title: _('Assist in the menu'),
            subtitle: _('Type a sentence for Home Assistant, e.g. “turn off the kitchen”'),
        });
        s.bind('show-assist', assistRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        options.add(assistRow);
        this._pipelineRow = new Adw.ComboRow({
            title: _('Assistant'),
            subtitle: _('Assist pipeline of Home Assistant used by the menu and the shortcuts'),
        });
        this._pipelineRow.connect('notify::selected', () => {
            if (this._syncingPipelines)
                return;
            const id = this._pipelineIds?.[this._pipelineRow.selected];
            if (id !== undefined)
                s.set_string('assist-pipeline', id);
        });
        this._setPipelines(null);
        options.add(this._pipelineRow);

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

        this._rebuildList();
        this._updateSearch();

        const ids = ['panel-entities', 'menu-entities', 'entity-order'].map(key =>
            s.connect(`changed::${key}`, () => {
                this._rebuildList();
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
                // For the suggestions of the action fields.
                // eslint-disable-next-line no-await-in-loop
                this._services = await result.client.fetchServices().catch(() => ({}));
                // eslint-disable-next-line no-await-in-loop
                this._setPipelines(await result.client.sendCommand(
                    {type: 'assist_pipeline/pipeline/list'}).catch(() => null));
                this._rebuildList();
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

    /** Fills the choice of Assist pipeline, from assist_pipeline/pipeline/list. */
    _setPipelines(result) {
        const current = this._settings.get_string('assist-pipeline');
        const pipelines = result?.pipelines ?? [];
        const preferred = pipelines.find(p => p.id === result?.preferred_pipeline);
        const ids = ['', ...pipelines.map(p => p.id)];
        const names = [
            preferred ? fmt(_('Preferred (%s)'), preferred.name) : _('Preferred'),
            ...pipelines.map(p => p.name || p.id),
        ];
        if (!ids.includes(current)) {
            ids.push(current);
            names.push(current);
        }
        this._syncingPipelines = true;
        this._pipelineIds = ids;
        this._pipelineRow.model = Gtk.StringList.new(names);
        this._pipelineRow.selected = ids.indexOf(current);
        this._syncingPipelines = false;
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

    // --- List of entities -------------------------------------------------

    /** Converts the settings of older versions, once. */
    _migrate() {
        const s = this._settings;
        const panel = s.get_strv('panel-entities');
        const {overrides, changed} = migrateOverrides(this._getOverrides(), panel);
        if (changed)
            s.set_string('entity-overrides', JSON.stringify(overrides));
        this._reconcile();
    }

    /**
     * Adds the entities of the top bar and of the menu missing from the
     * list (e.g. starred from the menu), and sorts both in its order.
     */
    _reconcile() {
        const s = this._settings;
        const panel = s.get_strv('panel-entities');
        const menu = s.get_strv('menu-entities');
        const order = reconcileOrder(s.get_strv('entity-order'), panel, menu);
        const set = (key, value) => {
            if (JSON.stringify(s.get_strv(key)) !== JSON.stringify(value))
                s.set_strv(key, value);
        };
        set('entity-order', order);
        set('panel-entities', sortByOrder(panel, order));
        set('menu-entities', sortByOrder(menu, order));
    }

    _placeKey(place) {
        return place === 'panel' ? 'panel-entities' : 'menu-entities';
    }

    _isIn(entityId, place) {
        return this._settings.get_strv(this._placeKey(place)).includes(entityId);
    }

    /** Shows or hides an entity in the top bar or the menu. */
    _setPlacement(entityId, place, shown) {
        const s = this._settings;
        if (shown && !s.get_strv('entity-order').includes(entityId))
            s.set_strv('entity-order', [...s.get_strv('entity-order'), entityId]);
        if (place === 'panel' && !shown) {
            // The settings of the menu become the only ones.
            const entry = this._getOverrides()[entityId];
            if (entry)
                this._setEntry(entityId, foldMenuSettings(entry));
        }
        const key = this._placeKey(place);
        const list = s.get_strv(key).filter(id => id !== entityId);
        if (shown)
            list.push(entityId);
        s.set_strv(key, list);
        this._reconcile();
    }

    _removeEntity(entityId) {
        const s = this._settings;
        for (const key of ['entity-order', 'panel-entities', 'menu-entities'])
            s.set_strv(key, s.get_strv(key).filter(id => id !== entityId));
    }

    _moveEntity(from, to) {
        const order = this._settings.get_strv('entity-order');
        const [item] = order.splice(from, 1);
        order.splice(to, 0, item);
        this._settings.set_strv('entity-order', order);
        this._reconcile();
    }

    _setEntry(entityId, entry) {
        const overrides = this._getOverrides();
        if (Object.keys(entry).length)
            overrides[entityId] = entry;
        else
            delete overrides[entityId];
        this._settings.set_string('entity-overrides', JSON.stringify(overrides));
    }

    _rebuildList() {
        this._listRows.forEach(row => this._entitiesGroup.remove(row));
        this._listRows = [];

        const order = this._settings.get_strv('entity-order');
        const overrides = this._getOverrides();

        if (order.length === 0) {
            const row = new Adw.ActionRow({
                title: escape(_('No entities yet')),
                subtitle: escape(_('Click “Add Entities” to choose some')),
                activatable: true,
            });
            row.add_suffix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
            row.connect('activated', () => this._showAddWindow());
            this._entitiesGroup.add(row);
            this._listRows.push(row);
            return;
        }

        order.forEach((entityId, index) => {
            const state = this._states.get(entityId);
            const name = getEntityName(entityId, state, overrides);
            const row = new Adw.ActionRow({
                title: escape(name),
                subtitle: name === entityId ? '' : escape(entityId),
                activatable: true,
                tooltip_text: _('Settings of the entity'),
            });
            row.add_prefix(new Gtk.Image({
                icon_name: 'list-drag-handle-symbolic',
                css_classes: ['dim-label'],
                tooltip_text: _('Drag to change the order'),
            }));
            row.add_prefix(new Gtk.Image({gicon: getEntityIcon(entityId, state, overrides)}));
            this._makeDraggable(row, index);

            const tags = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
            for (const [place, label] of [['panel', _('Top bar')], ['menu', _('Menu')]]) {
                const shown = this._isIn(entityId, place);
                tags.append(new Gtk.Label({
                    label,
                    css_classes: shown ? ['ha-tag'] : ['ha-tag', 'ha-tag-off'],
                    tooltip_text: shown
                        ? place === 'panel' ? _('Shown in the top bar') : _('Shown in the menu')
                        : place === 'panel' ? _('Not in the top bar') : _('Not in the menu'),
                }));
            }
            row.add_suffix(tags);

            const up = makeButton('go-up-symbolic', _('Move up'), () => this._moveEntity(index, index - 1));
            up.sensitive = index > 0;
            const down = makeButton('go-down-symbolic', _('Move down'), () => this._moveEntity(index, index + 1));
            down.sensitive = index < order.length - 1;
            row.add_suffix(up);
            row.add_suffix(down);
            row.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
            row.connect('activated', () => this._openEntityPage(entityId));

            this._entitiesGroup.add(row);
            this._listRows.push(row);
        });
    }

    /** Reordering by drag and drop, the arrows staying for the keyboard. */
    _makeDraggable(row, index) {
        row._listIndex = index;
        const source = new Gtk.DragSource({actions: Gdk.DragAction.MOVE});
        source.connect('prepare', () => Gdk.ContentProvider.new_for_value(row));
        source.connect('drag-begin', (_s, drag) => {
            const icon = Gtk.DragIcon.get_for_drag(drag);
            icon.child = new Gtk.Label({
                label: row.title, // already escaped
                use_markup: true,
                css_classes: ['ha-drag-icon'],
            });
            row.add_css_class('ha-dragged');
        });
        source.connect('drag-end', () => row.remove_css_class('ha-dragged'));
        row.add_controller(source);

        const target = Gtk.DropTarget.new(Gtk.ListBoxRow, Gdk.DragAction.MOVE);
        target.connect('drop', (_t, dropped) => {
            const from = dropped?._listIndex;
            if (from === undefined || from === index)
                return false;
            this._moveEntity(from, index);
            return true;
        });
        row.add_controller(target);
    }

    /** Pushes a page with a header bar and a back button. */
    _pushPage(title, groups) {
        const page = new Adw.PreferencesPage();
        groups.forEach(group => page.add(group));
        const view = new Adw.ToolbarView({content: page});
        view.add_top_bar(new Adw.HeaderBar());
        const navPage = new Adw.NavigationPage({title, child: view});
        this._window.push_subpage(navPage);
        return {navPage, page};
    }

    _editorContext() {
        const prefs = this;
        return {
            getOverrides: () => prefs._getOverrides(),
            setOverride: (...args) => prefs._setOverride(...args),
            get states() {
                return prefs._states;
            },
            get services() {
                return prefs._services;
            },
        };
    }

    /** Row opening an editor on its own page. */
    _editorRow(title, summary, pageTitle, build) {
        const row = new Adw.ActionRow({
            title: escape(title),
            subtitle: escape(summary),
            activatable: true,
        });
        row.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
        row.connect('activated', () => {
            const group = new Adw.PreferencesGroup();
            build(group);
            this._pushPage(pageTitle, [group]);
        });
        return row;
    }

    /** Rows of the background effect played when the value changes. */
    _addEffectRows(group, entityId, entry, refill) {
        const presetNames = {
            alert: _('Alert: red blink until the menu is opened'),
            motion: _('Motion: orange heartbeat for 10 s'),
            info: _('Info: blue breathing for 5 s'),
            subtle: _('Subtle: grey background for 3 s'),
        };
        const presetRow = new Adw.ComboRow({
            title: _('Effect preset'),
            subtitle: _('Fills the effect, its color and its duration'),
            model: Gtk.StringList.new([_('Choose…'), ...EFFECT_PRESETS.map(p => presetNames[p.id])]),
            selected: 0,
        });
        presetRow.connect('notify::selected', () => {
            const preset = EFFECT_PRESETS[presetRow.selected - 1];
            if (!preset)
                return;
            for (const field of ['changeEffect', 'effectColor', 'effectDuration'])
                this._setOverride(entityId, field, preset[field]);
            refill();
        });
        group.add(presetRow);

        const types = ['', ...EFFECTS];
        const effectRow = new Adw.ComboRow({
            title: _('Effect when the value changes'),
            subtitle: entry.effectRules?.length
                ? _('For the values that no rule meets')
                : _('Animated background behind the entity'),
            model: Gtk.StringList.new(effectLabels()),
            selected: Math.max(0, types.indexOf(entry.changeEffect ?? '')),
        });
        const tryButton = new Gtk.Button({
            label: _('Try'),
            valign: Gtk.Align.CENTER,
            sensitive: effectRow.selected > 0,
        });
        tryButton.connect('clicked', () =>
            this._settings.set_string('effect-preview', `${entityId}|${Date.now()}`));
        effectRow.add_suffix(tryButton);
        effectRow.connect('notify::selected', () => {
            this._setOverride(entityId, 'changeEffect', types[effectRow.selected] ?? '');
            refill();
        });
        group.add(effectRow);

        // Effects by value, after the rows of the base effect.
        const preview = () =>
            this._settings.set_string('effect-preview', `${entityId}|${Date.now()}`);
        const addRulesRow = () => group.add(this._editorRow(_('Effects by value'),
            effectRulesSummary(entry.effectRules), _('Effects by value'),
            g => addEffectRuleRows(this._editorContext(), g, entityId, preview)));
        if (!entry.changeEffect) {
            addRulesRow();
            return;
        }

        const colorRow = new Adw.ActionRow({title: _('Effect color')});
        const rgba = new Gdk.RGBA();
        if (!rgba.parse(entry.effectColor ?? DEFAULT_EFFECT_COLOR))
            rgba.parse(DEFAULT_EFFECT_COLOR);
        const colorButton = new Gtk.ColorDialogButton({
            dialog: new Gtk.ColorDialog({with_alpha: false, modal: true}),
            rgba,
            valign: Gtk.Align.CENTER,
        });
        colorButton.connect('notify::rgba', () => {
            const c = colorButton.rgba;
            this._setOverride(entityId, 'effectColor', `#${[c.red, c.green, c.blue]
                .map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`);
        });
        colorRow.add_suffix(colorButton);
        colorRow.activatable_widget = colorButton;
        group.add(colorRow);

        const durationRow = new Adw.SpinRow({
            title: _('Effect duration'),
            subtitle: _('In seconds, 0 to keep it until the menu is opened'),
            adjustment: new Gtk.Adjustment({
                lower: 0, upper: MAX_EFFECT_DURATION, step_increment: 1, page_increment: 10,
                value: entry.effectDuration ?? DEFAULT_EFFECT_DURATION,
            }),
        });
        durationRow.connect('notify::value', () =>
            this._setOverride(entityId, 'effectDuration', Math.round(durationRow.value)));
        group.add(durationRow);
        addRulesRow();
    }

    /** Page with the settings of an entity, in the top bar and in the menu. */
    _openEntityPage(entityId) {
        const name = () => getEntityName(entityId, this._states.get(entityId), this._getOverrides());
        const {navPage, page} = this._pushPage(name(), []);
        let groups = [];
        const fill = () => {
            groups.forEach(group => page.remove(group));
            groups = this._entityGroups(entityId, navPage, fill);
            groups.forEach(group => page.add(group));
            navPage.title = name();
        };
        fill();
        // Summaries change in the editor pages.
        navPage.connect('showing', () => fill());
        return navPage;
    }

    _entityGroups(entityId, navPage, refill) {
        const state = this._states.get(entityId);
        const overrides = this._getOverrides();
        const entry = overrides[entityId] ?? {};
        const ctx = this._editorContext();
        const entityName = getEntityName(entityId, state, overrides);
        const inPanel = this._isIn(entityId, 'panel');
        const inMenu = this._isIn(entityId, 'menu');
        const menuOwn = inPanel && Boolean(entry.menuOwn || entry.separateColors);

        // --- General -------------------------------------------------------
        const general = new Adw.PreferencesGroup({
            title: _('General'),
            description: escape(state
                ? `${entityId} · ${formatEntityState(state, entityId, {}).value}`
                : entityId),
        });

        const nameRow = new Adw.EntryRow({
            title: _('Custom name'),
            text: entry.name ?? '',
            show_apply_button: true,
        });
        nameRow.connect('apply', () => {
            this._setOverride(entityId, 'name', nameRow.text);
            navPage.title = getEntityName(entityId, state, this._getOverrides());
        });
        general.add(nameRow);

        const iconRow = new Adw.EntryRow({
            title: _('Custom icon (mdi:name, icon name or image path)'),
            text: entry.icon ?? '',
            show_apply_button: true,
        });
        const preview = new Gtk.Image({gicon: getEntityIcon(entityId, state, overrides)});
        iconRow.add_prefix(preview);
        const applyIcon = value => {
            iconRow.text = value;
            this._setOverride(entityId, 'icon', value);
            preview.gicon = getEntityIcon(entityId, state, this._getOverrides());
        };
        iconRow.connect('apply', () => applyIcon(iconRow.text));
        iconRow.add_suffix(makeButton('edit-clear-symbolic', _('Default icon'),
            () => applyIcon('')));
        iconRow.add_suffix(makeButton('view-app-grid-symbolic', _('Choose an icon'),
            () => pickIcon(this._window, iconRow.text.trim(), applyIcon)));
        general.add(iconRow);

        general.add(this._editorRow(_('Text depending on the state'),
            stateLabelsSummary(entry.stateLabels), entityName,
            group => addStateLabelRows(ctx, group, entityId)));

        // --- Places ----------------------------------------------------------
        const displayRow = place => {
            const field = place === 'panel' ? 'panelDisplay' : 'menuDisplay';
            const legacyField = place === 'panel' ? 'panelIcon' : 'menuIcon';
            const values = ['', 'both', 'icon', 'text'];
            const current = entry[field] ?? {show: 'both', hide: 'text'}[entry[legacyField]] ?? '';
            const row = new Adw.ComboRow({
                title: _('Show'),
                model: Gtk.StringList.new([
                    _('Default (Appearance tab)'), _('Icon and text'), _('Icon only'), _('Text only'),
                ]),
                selected: Math.max(0, values.indexOf(current)),
            });
            row.connect('notify::selected', () => {
                this._setOverride(entityId, legacyField, '');
                this._setOverride(entityId, field, values[row.selected] ?? '');
            });
            return row;
        };
        const colorsRow = menu => {
            const field = menu ? 'menuColors' : 'colors';
            return this._editorRow(_('Colors'), colorsSummary(entry[field]), entityName,
                group => addColorRows(ctx, group, entityId, field));
        };
        const conditionsRow = menu => this._editorRow(_('Display conditions'),
            conditionsSummary(forPlace(entry, menu ? 'menu' : 'panel')), entityName,
            group => addConditionRows(ctx, group, entityId, {menu}));
        const placementRow = (place, title) => {
            const row = new Adw.SwitchRow({title, active: this._isIn(entityId, place)});
            row.connect('notify::active', () => {
                this._setPlacement(entityId, place, row.active);
                refill();
            });
            return row;
        };

        const clickRow = place => this._editorRow(_('Action on click'),
            clickActionSummary(entry, place), entityName,
            group => addClickActionRows(ctx, group, entityId, place));

        const panel = new Adw.PreferencesGroup({title: _('Top Bar')});
        panel.add(placementRow('panel', _('Show in the top bar')));
        if (inPanel) {
            panel.add(displayRow('panel'));
            panel.add(clickRow('panel'));
            panel.add(colorsRow(false));
            panel.add(conditionsRow(false));
            this._addEffectRows(panel, entityId, entry, refill);
        }

        const menu = new Adw.PreferencesGroup({title: _('Menu')});
        menu.add(placementRow('menu', _('Show in the menu')));
        if (inMenu) {
            menu.add(displayRow('menu'));
            menu.add(clickRow('menu'));
            if (inPanel) {
                const sameRow = new Adw.SwitchRow({
                    title: _('Same settings as in the top bar'),
                    subtitle: _('Colors and display conditions'),
                    active: !menuOwn,
                });
                sameRow.connect('notify::active', () => {
                    const current = this._getOverrides()[entityId] ?? {};
                    this._setEntry(entityId, sameRow.active
                        ? joinMenuSettings(current) : splitMenuSettings(current));
                    refill();
                });
                menu.add(sameRow);
            }
            if (!inPanel || menuOwn) {
                menu.add(colorsRow(menuOwn));
                menu.add(conditionsRow(menuOwn));
            }
            if (getDomain(entityId) === 'camera') {
                const modes = ['', 'stream', 'snapshot'];
                const cameraRow = new Adw.ComboRow({
                    title: _('Camera'),
                    model: Gtk.StringList.new([
                        _('Default (Appearance tab)'), _('Live video'), _('Refreshed image'),
                    ]),
                    selected: Math.max(0, modes.indexOf(entry.cameraMode ?? '')),
                });
                cameraRow.connect('notify::selected', () =>
                    this._setOverride(entityId, 'cameraMode', modes[cameraRow.selected] ?? ''));
                menu.add(cameraRow);
            }
        }

        // --- Removal ---------------------------------------------------------
        const removal = new Adw.PreferencesGroup();
        const removeRow = new Adw.ActionRow({
            title: escape(_('Remove from the list')),
            subtitle: escape(_('Hides it from the top bar and the menu. Its settings are kept.')),
            activatable: true,
        });
        removeRow.add_prefix(new Gtk.Image({icon_name: 'user-trash-symbolic'}));
        removeRow.connect('activated', () => {
            this._removeEntity(entityId);
            this._window.pop_subpage();
        });
        removal.add(removeRow);

        return [general, panel, menu, removal];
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
                    this._setPlacement(entityId,
                        key === 'panel-entities' ? 'panel' : 'menu', toggle.active);
                    // Shown nowhere: no longer in the list.
                    if (!this._isIn(entityId, 'panel') && !this._isIn(entityId, 'menu'))
                        this._removeEntity(entityId);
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
            subtitle: _('-1 uses the display precision set in Home Assistant'),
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

        const historyRow = new Adw.SpinRow({
            title: _('History graphs'),
            subtitle: _('Hours drawn next to the numeric sensors, 0 to hide the graphs'),
            adjustment: new Gtk.Adjustment({lower: 0, upper: 168, step_increment: 1, page_increment: 24}),
        });
        s.bind('menu-history-hours', historyRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        menu.add(historyRow);

        const cameraModeRow = new Adw.ComboRow({
            title: _('Cameras'),
            subtitle: _('Live video uses the MJPEG stream of Home Assistant while the menu is open'),
            model: Gtk.StringList.new([_('Live video'), _('Refreshed image')]),
        });
        bindCombo(s, 'camera-mode', cameraModeRow, ['stream', 'snapshot']);
        menu.add(cameraModeRow);

        const cameraRow = new Adw.SpinRow({
            title: _('Camera refresh interval'),
            subtitle: _('Seconds between two images while the menu is open, for refreshed images and cameras without video'),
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
        const backup = new Adw.PreferencesGroup({
            title: _('Backup'),
            description: _('Save the settings to a file, or load them on another computer. The access token is not included.'),
        });
        page.add(backup);
        const exportRow = new Adw.ActionRow({
            title: _('Export the settings'),
            activatable: true,
        });
        exportRow.add_suffix(new Gtk.Image({icon_name: 'document-save-symbolic'}));
        exportRow.connect('activated', () => this._exportSettings());
        backup.add(exportRow);
        const importRow = new Adw.ActionRow({
            title: _('Import settings'),
            subtitle: _('Replaces the current settings, except the connection token'),
            activatable: true,
        });
        importRow.add_suffix(new Gtk.Image({icon_name: 'document-open-symbolic'}));
        importRow.connect('activated', () => this._importSettings());
        backup.add(importRow);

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

    _configFilter() {
        const filter = new Gtk.FileFilter({name: _('Settings (JSON)')});
        filter.add_pattern('*.json');
        const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
        filters.append(filter);
        return filters;
    }

    _exportSettings() {
        const dialog = new Gtk.FileDialog({
            title: _('Export the settings'),
            initial_name: 'ha-companion-settings.json',
            filters: this._configFilter(),
            modal: true,
        });
        dialog.save(this._window, null, (d, result) => {
            let file;
            try {
                file = d.save_finish(result);
            } catch {
                return; // Cancelled.
            }
            try {
                file.replace_contents(new TextEncoder().encode(exportConfig(this._settings)),
                    null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
                this._toast(_('Settings exported'));
            } catch (e) {
                this._toast(fmt(_('Could not export the settings: %s'), e.message));
            }
        });
    }

    _importSettings() {
        const dialog = new Gtk.FileDialog({
            title: _('Import settings'),
            filters: this._configFilter(),
            modal: true,
        });
        dialog.open(this._window, null, (d, result) => {
            let file;
            try {
                file = d.open_finish(result);
            } catch {
                return; // Cancelled.
            }
            try {
                const [, bytes] = file.load_contents(null);
                const {applied} = importConfig(this._settings, new TextDecoder().decode(bytes));
                this._toast(fmt(_('%d settings imported'), applied.length));
            } catch (e) {
                this._toast(fmt(_('Could not import the settings: %s'), e.message));
            }
        });
    }
}
