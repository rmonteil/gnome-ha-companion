// SPDX-License-Identifier: GPL-2.0-or-later
//
// Preferences window: a sidebar with the sections, like GNOME Settings.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {pickIcon} from './iconPicker.js';
import {SidebarLayout} from './prefsLayout.js';
import {ShortcutsPage} from './prefsShortcuts.js';
import {EntityRules} from './prefsRules.js';
import {
    addClickActionRows, clickActionSummary,
} from './prefsEditors.js';
import {exportConfig, importConfig, parseConfig} from './lib/configFile.js';
import {configFilePath} from './lib/configSync.js';
import {notifyServiceName} from './lib/mobileApp.js';
import {SENSOR_SWITCHES} from './lib/pcSensors.js';
import {migrateOverrides, reconcileOrder, sortByOrder} from './lib/entityList.js';
import {PLACES, getRules, migrateRules, shownByRules} from './lib/rules.js';
import {HAClient, normalizeBaseUrl} from './lib/haClient.js';
import {setKeepLoaded, setMdiDir} from './lib/mdi.js';
import {NetworkMonitor, UrlLocation, insecureTlsOk, resolveUrl} from './lib/network.js';
import {keyringAvailable, lookupToken, storeToken} from './lib/tokenStore.js';
import {
    describeError, fmt, formatEntityState, getDomain, getDomainName, getEntityIcon,
    getEntityName, parseOverrides, setGettext,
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
function bindEntry(settings, key, row, {trim = true} = {}) {
    const clean = text => trim ? text.trim() : text;
    row.text = settings.get_string(key);
    row.show_apply_button = true;
    row.connect('apply', () => settings.set_string(key, clean(row.text)));
    // Follows the setting: an import, the configuration file.
    const id = settings.connect(`changed::${key}`, () => {
        if (clean(row.text) !== settings.get_string(key))
            row.text = settings.get_string(key);
    });
    row.connect('destroy', () => settings.disconnect(id));
}

/** Boolean setting shown as an Adw.SwitchRow. */
function switchRow(settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

/** Integer setting shown as an Adw.SpinRow. */
function spinRow(settings, key, title, subtitle, lower, upper, step = 1, pageStep = 10) {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment: new Gtk.Adjustment({
            lower, upper, step_increment: step, page_increment: pageStep,
        }),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

/** Row with a chevron, opening another page. */
function navigationRow(title, subtitle, callback) {
    const row = new Adw.ActionRow({
        title: escape(title),
        subtitle: escape(subtitle),
        activatable: true,
    });
    row.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
    row.connect('activated', callback);
    return row;
}

function makeGroup(rows, props = {}) {
    const group = new Adw.PreferencesGroup(props);
    rows.forEach(row => group.add(row));
    return group;
}

function makePage(groups) {
    const page = new Adw.PreferencesPage();
    groups.forEach(group => page.add(group));
    return page;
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

        window.set_default_size(960, 760);
        window.search_enabled = false;

        const css = new Gtk.CssProvider();
        const style = `.ha-tag { font-size: 0.8em; font-weight: bold; padding: 2px 8px;
            border-radius: 99px; background: alpha(@accent_bg_color, 0.15); color: @accent_color; }
            .ha-tag-off { background: alpha(currentColor, 0.08); color: alpha(currentColor, 0.45); }
            .ha-dragged { opacity: 0.4; }
            .ha-drag-icon { padding: 8px 14px; border-radius: 8px;
                background: @card_bg_color; box-shadow: 0 2px 6px alpha(black, 0.3); }
            .ha-badge { font-size: 0.7em; }
            .ha-badge.success { color: @success_color; }
            .ha-badge.error { color: @error_color; }`;
        if (css.load_from_string)
            css.load_from_string(style);
        else
            css.load_from_data(style, -1);
        Gtk.StyleContext.add_provider_for_display(window.get_display(),
            css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);

        this._migrate();

        const layout = this._layout = new SidebarLayout(window, _('Home Assistant'));
        const prefs = this;
        const shortcuts = new ShortcutsPage({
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
            popPage: () => layout.pop(),
            toast: (...args) => layout.toast(...args),
        });

        const sections = [
            ['server', _('Server'), 'network-server-symbolic', () => this._buildServerSection()],
            ['entities', _('Entities'), 'view-list-symbolic', () => this._buildEntitiesSection()],
            ['panel', _('Top Bar'), 'focus-top-bar-symbolic', () => this._buildTopBarSection()],
            ['menu', _('Menu'), 'open-menu-symbolic', () => this._buildMenuSection()],
            ['assist', _('Assist'), 'user-available-symbolic', () => this._buildAssistSection()],
            ['notifications', _('Notifications'), 'preferences-system-notifications-symbolic',
                () => this._buildNotificationsSection()],
            ['computer', _('This Computer'), 'computer-symbolic', () => this._buildComputerSection()],
            ['shortcuts', _('Keyboard Shortcuts'), 'preferences-desktop-keyboard-shortcuts-symbolic',
                () => shortcuts.page],
            ['backup', _('Backup'), 'document-save-symbolic', () => this._buildBackupSection()],
            ['about', _('About'), 'help-about-symbolic', () => this._buildAboutSection()],
        ];
        for (const [id, title, icon, build] of sections) {
            layout.addSection({
                id, title, icon,
                content: build(),
                separated: id === 'backup',
                onShown: id === 'entities' ? () => this._rebuildList() : null,
            });
        }
        layout.setExtraSearchItems(() => this._settings.get_strv('entity-order').map(entityId => ({
            title: getEntityName(entityId, this._states.get(entityId), this._getOverrides()),
            subtitle: `${_('Entities')} › ${entityId}`,
            open: () => {
                layout.select('entities');
                this._openEntityPage(entityId);
            },
        })));

        // GNOME Shell checks that the window got a page; the sidebar
        // layout then replaces the content of the window.
        if (window.add)
            window.add(new Adw.PreferencesPage());
        layout.attach();
        const configured = this._settings.get_string('internal-url') ||
            this._settings.get_string('external-url');
        layout.select(configured ? 'entities' : 'server');

        const networkId = this._network.connect('changed', () => this._updateNetworkRows());
        this._network.init().then(() => this._updateNetworkRows()).catch(logError);

        lookupToken(this._settings).then(token => {
            this._token = token;
            this._tokenRow.text = token;
            this._updateNetworkRows();
            if (token)
                this._loadEntities({silent: true});
            else
                this._setStatus('none');
        }).catch(logError);

        window.connect('close-request', () => {
            this._network.disconnect(networkId);
            this._network.destroy();
            return false;
        });
    }

    _toast(text) {
        this._layout.toast(text);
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

    /** Pushes a page with the given groups. */
    _pushPage(title, groups) {
        const page = makePage(groups);
        const navPage = this._layout.push(title, page);
        return {navPage, page};
    }

    /**
     * Pushes a page whose groups are built again when it shows again (the
     * summaries change in the editor pages) or when refill() is called.
     *
     * @param {function(): string} getTitle
     * @param {function(function(): void): Adw.PreferencesGroup[]} build
     */
    _pushLivePage(getTitle, build) {
        const {navPage, page} = this._pushPage(getTitle(), []);
        let groups = [];
        const refill = () => {
            groups.forEach(group => page.remove(group));
            groups = build(refill);
            groups.forEach(group => page.add(group));
            navPage.title = getTitle();
        };
        refill();
        navPage.connect('showing', () => refill());
        return navPage;
    }

    // =====================================================================
    // Server
    // =====================================================================

    _buildServerSection() {
        const s = this._settings;

        // --- State of the connection ------------------------------------------
        this._statusRow = new Adw.ActionRow({title: escape(_('Connecting…'))});
        this._statusRow.subtitle_selectable = true;
        this._statusIcon = new Gtk.Image({icon_name: 'content-loading-symbolic'});
        this._statusRow.add_prefix(this._statusIcon);
        this._testButton = new Gtk.Button({
            label: _('Test'),
            valign: Gtk.Align.CENTER,
            tooltip_text: _('Checks the internal and the external URL'),
        });
        this._testButton.connect('clicked', () => this._testConnection());
        this._statusRow.add_suffix(this._testButton);
        this._statusDetail = '';

        // --- Addresses -----------------------------------------------------
        const internalRow = new Adw.EntryRow({title: _('Internal URL (home network)')});
        bindEntry(s, 'internal-url', internalRow);
        internalRow.input_purpose = Gtk.InputPurpose.URL;

        const externalRow = new Adw.EntryRow({title: _('External URL (everywhere else)')});
        bindEntry(s, 'external-url', externalRow);
        externalRow.input_purpose = Gtk.InputPurpose.URL;
        this._urlRows = [['internal-url', internalRow], ['external-url', externalRow]];

        this._tokenRow = new Adw.PasswordEntryRow({
            title: _('Long-lived access token'),
            show_apply_button: true,
        });
        this._tokenRow.connect('apply', () => this._saveToken());
        this._saveToken = async ({load = true} = {}) => {
            this._token = this._tokenRow.text.trim();
            const where = await storeToken(s, this._token);
            if (!this._token)
                this._toast(_('Access token removed'));
            else if (where === 'keyring')
                this._toast(_('Access token saved in the GNOME keyring'));
            else
                this._toast(_('Access token saved in the extension settings'));
            if (!this._token)
                this._setStatus('none');
            else if (load)
                this._loadEntities({silent: true});
        };
        keyringAvailable().then(available => {
            if (!available)
                this._tokenRow.title = _('Long-lived access token (keyring unavailable)');
        });

        const addresses = makeGroup([internalRow, externalRow, this._tokenRow], {
            title: _('Addresses'),
            description: _('Create a long-lived access token from your Home Assistant profile page, in the Security tab.'),
        });

        // --- Choice of the address ------------------------------------------
        const modeRow = new Adw.ComboRow({
            title: _('URL to use'),
            model: Gtk.StringList.new([
                _('Automatic'),
                _('Always the internal URL'),
                _('Always the external URL'),
            ]),
        });
        bindCombo(s, 'connection-mode', modeRow, ['auto', 'internal', 'external']);

        const openNetworks = this._layout.addSubpage('server', _('Home Networks'),
            this._buildHomeNetworksPage());
        this._homeNetworksRow = navigationRow(_('Home networks'), '', openNetworks);

        const choice = makeGroup([modeRow, this._homeNetworksRow], {
            title: _('Choice of the Address'),
            description: _('Like the official Android app, the internal URL is used while connected to one of your home networks, and the external URL everywhere else.'),
        });

        // --- Advanced ------------------------------------------------------
        const tlsRow = switchRow(s, 'allow-insecure-tls', _('Accept invalid certificates'),
            _('For a self-signed certificate on the internal URL only, and only on a home network when some are set. The external URL always needs a valid certificate.'));
        const delayRow = spinRow(s, 'reconnect-max-delay',
            _('Maximum delay between reconnection attempts'), _('In seconds'), 5, 600, 5, 30);
        const openAdvanced = this._layout.addSubpage('server', _('Advanced'),
            makePage([makeGroup([tlsRow, delayRow])]));
        const advanced = makeGroup([navigationRow(_('Advanced'),
            _('Certificates, reconnection delay'), openAdvanced)]);

        const page = makePage([makeGroup([this._statusRow]), addresses, choice, advanced]);

        const ids = [
            s.connect('changed::home-ssids', () => {
                this._rebuildSsids();
                this._updateNetworkRows();
            }),
            ...['internal-url', 'external-url', 'connection-mode', 'wired-is-home']
                .map(key => s.connect(`changed::${key}`, () => this._updateNetworkRows())),
            // A URL saved after the token: the status and the entities follow.
            ...['internal-url', 'external-url', 'connection-mode']
                .map(key => s.connect(`changed::${key}`, () => {
                    if (this._token && !this._testing)
                        this._loadEntities({silent: true});
                })),
        ];
        page.connect('destroy', () => ids.forEach(id => s.disconnect(id)));
        this._updateNetworkRows();
        return page;
    }

    _buildHomeNetworksPage() {
        const s = this._settings;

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

        const wiredRow = switchRow(s, 'wired-is-home', _('Wired connections are at home'),
            _('Use the internal URL whenever an Ethernet cable is plugged in'));

        this._ssidGroup = new Adw.PreferencesGroup({
            title: _('Home Wi-Fi Networks'),
            description: _('Network names (SSID), case sensitive'),
        });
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

        return makePage([makeGroup([this._currentNetworkRow, wiredRow]), this._ssidGroup]);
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
        if (!this._currentNetworkRow || !this._statusRow)
            return;
        const s = this._settings;
        const net = this._network;
        const homeSsids = s.get_strv('home-ssids');

        let network;
        if (!net.available)
            network = _('NetworkManager is not available');
        else if (net.ssids.length)
            network = fmt(_('Wi-Fi: %s'), net.ssids.join(', '));
        else if (net.wired)
            network = _('Wired connection');
        else
            network = _('Not connected to a Wi-Fi network');
        this._currentNetworkRow.subtitle = escape(network);
        this._addCurrentButton.sensitive = net.ssids.some(ssid => !homeSsids.includes(ssid));

        const homes = [...homeSsids];
        if (s.get_boolean('wired-is-home'))
            homes.push(_('wired connections'));
        this._homeNetworksRow.subtitle = escape(homes.length
            ? homes.join(', ') : _('None: the external URL is always used in automatic mode'));

        const info = resolveUrl(this._connectionConfig(), net);
        let where;
        if (info.location === UrlLocation.INTERNAL)
            where = _('Internal URL');
        else if (info.location === UrlLocation.EXTERNAL)
            where = _('External URL');
        else
            where = _('No URL configured');
        this._urlLine = info.url ? `${where} · ${info.url} · ${network}` : where;
        this._showStatusText();
    }

    /**
     * State shown at the top of the Server section and as a dot in the
     * sidebar.
     *
     * @param {string} kind 'none', 'connecting', 'ok' or 'error'
     * @param {string} [title]
     * @param {string} [detail] line above the URL in use
     */
    _setStatus(kind, title = '', detail = '') {
        const titles = {
            none: _('Not set up'),
            connecting: _('Connecting…'),
            ok: _('Connected'),
            error: _('Could not connect'),
        };
        const icons = {
            none: 'dialog-information-symbolic',
            connecting: 'content-loading-symbolic',
            ok: 'emblem-ok-symbolic',
            error: 'dialog-warning-symbolic',
        };
        this._statusRow.title = escape(title || titles[kind]);
        this._statusIcon.icon_name = icons[kind];
        this._statusIcon.css_classes = kind === 'ok' ? ['success']
            : kind === 'error' ? ['error'] : [];
        this._statusDetail = kind === 'none' && !detail
            ? _('Enter the address of Home Assistant and an access token')
            : detail;
        this._showStatusText();
        this._layout.setBadge('server', kind === 'ok' || kind === 'error' ? kind : null,
            title || titles[kind]);
    }

    _showStatusText() {
        this._statusRow.subtitle = escape([this._statusDetail, this._urlLine]
            .filter(Boolean).join('\n'));
    }

    async _testConnection() {
        const s = this._settings;
        // What is typed is tested, even when not applied yet.
        this._testing = true;
        try {
            for (const [key, row] of this._urlRows) {
                if (row.text.trim() !== s.get_string(key))
                    s.set_string(key, row.text.trim());
            }
            const typed = this._tokenRow.text.trim();
            if (typed && typed !== this._token)
                await this._saveToken({load: false});
        } finally {
            this._testing = false;
        }
        const token = this._token;
        if (!token) {
            this._setStatus('none', '', _('Save an access token first'));
            return;
        }

        const targets = [
            [_('Internal'), s.get_string('internal-url')],
            [_('External'), s.get_string('external-url')],
        ].filter(([, url]) => url.trim());
        if (!targets.length) {
            this._setStatus('none', '', _('Enter at least one URL'));
            return;
        }

        this._testButton.sensitive = false;
        this._setStatus('connecting', _('Testing…'));
        const results = [];
        let connected = null;
        for (const [label, url] of targets) {
            // eslint-disable-next-line no-await-in-loop
            const result = await this._tryConnect(url, token);
            result.client?.destroy();
            if (result.ok)
                connected ??= result.config;
            results.push(result.ok
                ? fmt(_('%s: connected to %s (%s)'), label,
                    result.config?.location_name ?? 'Home Assistant',
                    result.config?.version ?? '?')
                : fmt(_('%s: %s'), label, result.error));
        }
        const ok = results.length && connected;
        this._setStatus(ok ? 'ok' : 'error',
            ok ? fmt(_('Connected to %s'), connected.location_name ?? 'Home Assistant') : '',
            results.join('\n'));
        this._testButton.sensitive = true;
        // The entities to add come with a working connection.
        if (ok && this._states.size === 0)
            this._loadEntities({silent: true});
    }

    async _tryConnect(url, token) {
        const client = new HAClient({autoReconnect: false, subscribe: false});
        try {
            client.configure({
                url,
                token,
                // As in the extension: only for the internal URL, where it
                // is meant to be used.
                allowInsecure: this._settings.get_boolean('allow-insecure-tls') &&
                    normalizeBaseUrl(url) === normalizeBaseUrl(this._settings.get_string('internal-url')) &&
                    insecureTlsOk(this._connectionConfig(), this._network),
            });
            await client.waitForConnection();
            return {ok: true, client, config: client.config};
        } catch (e) {
            let error = describeError(e.message);
            if (client.state === 'auth-failed')
                error = _('invalid access token');
            else if (client.state === 'invalid-url')
                error = _('invalid URL');
            else if (/certificate/i.test(e.message) || e.matches?.(Gio.TlsError, Gio.TlsError.BAD_CERTIFICATE))
                error = fmt(_('%s (for a self-signed certificate on the internal URL, see Advanced › Accept invalid certificates)'), error);
            client.destroy();
            return {ok: false, error};
        }
    }

    // =====================================================================
    // Entities
    // =====================================================================

    _buildEntitiesSection() {
        const s = this._settings;

        this._entitiesGroup = new Adw.PreferencesGroup({
            description: _('Click an entity to set it up. Drag it to change the order, used in the top bar and in the menu.'),
        });
        this._listRows = [];

        const addButton = new Gtk.Button({
            label: _('Add Entities'),
            halign: Gtk.Align.CENTER,
            css_classes: ['suggested-action', 'pill'],
        });
        addButton.connect('clicked', () => this._showAddWindow());
        const addGroup = new Adw.PreferencesGroup();
        addGroup.add(addButton);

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

        const page = makePage([this._entitiesGroup, addGroup]);
        this._rebuildList();
        this._updateSearch();

        const ids = ['panel-entities', 'menu-entities', 'entity-order', 'entity-overrides'].map(key =>
            s.connect(`changed::${key}`, () => {
                // An entity starred in the menu joins the list.
                if (key !== 'entity-order' && key !== 'entity-overrides')
                    this._reconcile();
                this._rebuildList();
                this._syncSearchToggles();
            }));
        page.connect('destroy', () => ids.forEach(id => s.disconnect(id)));
        return page;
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
        this._setStatus('connecting');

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
                const config = result.config ?? {};
                this._setStatus('ok',
                    fmt(_('Connected to %s'), config.location_name ?? 'Home Assistant'),
                    fmt(_('Home Assistant %s · %d entities'), config.version ?? '?', states.length));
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
        this._setStatus('error', '', lastError);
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
        const old = migrateOverrides(this._getOverrides(), panel);
        const {overrides, changed} = migrateRules(old.overrides);
        if (changed || old.changed)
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
        if (to < 0 || to >= order.length)
            return;
        const [item] = order.splice(from, 1);
        order.splice(to, 0, item);
        this._settings.set_strv('entity-order', order);
        this._reconcile();
    }

    _stateText(entityId) {
        const state = this._states.get(entityId);
        return state ? formatEntityState(state, entityId, {}).value : '';
    }

    _rebuildList() {
        if (!this._entitiesGroup)
            return;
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
            const value = this._stateText(entityId);
            const row = new Adw.ActionRow({
                title: escape(name),
                subtitle: escape(value ? `${entityId} · ${value}` : entityId),
                activatable: true,
                tooltip_text: _('Settings of the entity'),
            });
            // Found by the search as entities, opening their page.
            row._noSearch = true;
            row.add_prefix(new Gtk.Image({gicon: getEntityIcon(entityId, state, overrides)}));
            row.add_prefix(new Gtk.Image({
                icon_name: 'list-drag-handle-symbolic',
                css_classes: ['dim-label'],
                tooltip_text: _('Drag to change the order, or press Alt+Up and Alt+Down'),
            }));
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
            row.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
            row.connect('activated', () => this._openEntityPage(entityId));

            // Keyboard reordering.
            const keys = new Gtk.EventControllerKey();
            keys.connect('key-pressed', (_c, keyval, _code, mods) => {
                if (!(mods & Gdk.ModifierType.ALT_MASK))
                    return false;
                const to = keyval === Gdk.KEY_Up ? index - 1
                    : keyval === Gdk.KEY_Down ? index + 1 : null;
                if (to === null)
                    return false;
                this._focusIndex = to;
                this._moveEntity(index, to);
                return true;
            });
            row.add_controller(keys);

            this._entitiesGroup.add(row);
            this._listRows.push(row);
        });

        if (this._focusIndex !== undefined) {
            this._listRows[this._focusIndex]?.grab_focus();
            this._focusIndex = undefined;
        }
    }

    /** Reordering by drag and drop. */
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

    _editorContext() {
        const prefs = this;
        return {
            getOverrides: () => prefs._getOverrides(),
            setOverride: (...args) => prefs._setOverride(...args),
            toast: (...args) => prefs._layout.toast(...args),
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
        return navigationRow(title, summary, () => {
            const group = new Adw.PreferencesGroup();
            build(group);
            this._pushPage(pageTitle, [group]);
        });
    }

    // --- Page of an entity ------------------------------------------------

    _entityName(entityId) {
        return getEntityName(entityId, this._states.get(entityId), this._getOverrides());
    }

    /** Page with the settings of an entity, in the top bar and in the menu. */
    _openEntityPage(entityId) {
        return this._pushLivePage(() => this._entityName(entityId),
            refill => this._entityGroups(entityId, refill));
    }

    /** Rules and card editors, shared by the pages of the entities. */
    get _rulesUi() {
        if (!this._entityRules) {
            const prefs = this;
            this._entityRules = new EntityRules({
                get settings() {
                    return prefs._settings;
                },
                get layout() {
                    return prefs._layout;
                },
                get states() {
                    return prefs._states;
                },
                getOverrides: () => prefs._getOverrides(),
                setOverride: (...args) => prefs._setOverride(...args),
                pushLivePage: (...args) => prefs._pushLivePage(...args),
                entityName: id => prefs._entityName(id),
                editorContext: () => prefs._editorContext(),
            });
        }
        return this._entityRules;
    }

    _entityGroups(entityId, refill) {
        const state = this._states.get(entityId);
        const overrides = this._getOverrides();
        const entry = overrides[entityId] ?? {};
        const ctx = this._editorContext();
        const entityName = this._entityName(entityId);
        const inPanel = this._isIn(entityId, 'panel');
        const inMenu = this._isIn(entityId, 'menu');
        const shownIn = PLACES.filter(place => place === 'panel' ? inPanel : inMenu);

        // --- Header ------------------------------------------------------------
        const hero = new Gtk.Box({spacing: 16, margin_bottom: 6});
        hero.append(new Gtk.Image({
            gicon: getEntityIcon(entityId, state, overrides),
            pixel_size: 48,
        }));
        const heroText = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            valign: Gtk.Align.CENTER,
            spacing: 2,
        });
        heroText.append(new Gtk.Label({
            label: entityName,
            xalign: 0,
            wrap: true,
            css_classes: ['title-2'],
        }));
        const value = this._stateText(entityId);
        heroText.append(new Gtk.Label({
            label: value ? `${entityId} · ${value}` : entityId,
            xalign: 0,
            wrap: true,
            selectable: true,
            css_classes: ['dim-label'],
        }));
        hero.append(heroText);
        const header = new Adw.PreferencesGroup();
        header.add(hero);

        // --- Appearance --------------------------------------------------------
        const placesRow = new Adw.ActionRow({title: _('Shown in')});
        const places = new Gtk.Box({css_classes: ['linked'], valign: Gtk.Align.CENTER});
        for (const [place, label, shown] of [
            ['panel', _('Top Bar'), inPanel], ['menu', _('Menu'), inMenu],
        ]) {
            const toggle = new Gtk.ToggleButton({label, active: shown});
            toggle.connect('toggled', () => {
                this._setPlacement(entityId, place, toggle.active);
                refill();
            });
            places.append(toggle);
        }
        placesRow.add_suffix(places);

        const nameRow = new Adw.EntryRow({
            title: _('Custom name'),
            text: entry.name ?? '',
            show_apply_button: true,
        });
        nameRow.connect('apply', () => {
            this._setOverride(entityId, 'name', nameRow.text);
            refill();
        });

        const iconRow = navigationRow(_('Icon'), entry.icon || _('Icon from Home Assistant'),
            () => this._openIconPage(entityId));
        iconRow.add_prefix(new Gtk.Image({gicon: getEntityIcon(entityId, state, overrides)}));

        const appearance = makeGroup([placesRow, nameRow, iconRow], {title: _('Appearance')});

        for (const place of shownIn) {
            const field = place === 'panel' ? 'panelDisplay' : 'menuDisplay';
            const legacyField = place === 'panel' ? 'panelIcon' : 'menuIcon';
            const values = ['', 'both', 'icon', 'text'];
            const current = entry[field] ?? {show: 'both', hide: 'text'}[entry[legacyField]] ?? '';
            const row = new Adw.ComboRow({
                title: shownIn.length > 1
                    ? place === 'panel' ? _('Display in the top bar') : _('Display in the menu')
                    : _('Display'),
                model: Gtk.StringList.new([
                    place === 'panel' ? _('Default (Top Bar section)') : _('Default (Menu section)'),
                    _('Icon and text'), _('Icon only'), _('Text only'),
                ]),
                selected: Math.max(0, values.indexOf(current)),
            });
            row.connect('notify::selected', () => {
                this._setOverride(entityId, legacyField, '');
                this._setOverride(entityId, field, values[row.selected] ?? '');
            });
            appearance.add(row);
        }

        if (inMenu && getDomain(entityId) === 'camera') {
            const modes = ['', 'stream', 'snapshot'];
            const cameraRow = new Adw.ComboRow({
                title: _('Camera in the menu'),
                model: Gtk.StringList.new([
                    _('Default (Menu section)'), _('Live video'), _('Refreshed image'),
                ]),
                selected: Math.max(0, modes.indexOf(entry.cameraMode ?? '')),
            });
            cameraRow.connect('notify::selected', () =>
                this._setOverride(entityId, 'cameraMode', modes[cameraRow.selected] ?? ''));
            appearance.add(cameraRow);
        }

        const rules = getRules(entry, entityId);
        const byRules = shownByRules(entry, entityId);
        const visibleRow = new Adw.ComboRow({
            title: _('Visible'),
            subtitle: byRules && !rules.some(rule => rule.show !== undefined)
                ? _('No rule shows it yet: add one with “Show the entity”') : '',
            model: Gtk.StringList.new([_('Always'), _('When a rule shows it')]),
            selected: byRules ? 1 : 0,
        });
        visibleRow.connect('notify::selected', () => {
            this._setOverride(entityId, 'visibility', visibleRow.selected === 1 ? 'rules' : '');
            refill();
        });
        appearance.add(visibleRow);

        // --- Card -----------------------------------------------------------
        const cardRow = navigationRow(_('Card'), this._rulesUi.cardSummary(entityId),
            () => this._rulesUi.openCardPage(entityId));
        cardRow.add_prefix(new Gtk.Image({icon_name: 'view-paged-symbolic'}));
        const card = makeGroup([cardRow], {
            title: _('Card'),
            description: _('A small window under the entity in the top bar, with a camera, a graph or other entities. It opens on a click or with a rule.'),
        });

        // --- Click -------------------------------------------------------
        const click = makeGroup([], {title: _('On Click')});
        for (const place of shownIn) {
            click.add(this._editorRow(
                shownIn.length > 1
                    ? place === 'panel' ? _('In the top bar') : _('In the menu')
                    : _('Action on click'),
                clickActionSummary(entry, place), entityName,
                group => addClickActionRows(ctx, group, entityId, place)));
        }

        const groups = [header, appearance, this._rulesUi.rulesGroup(entityId, refill), card];
        if (shownIn.length)
            groups.push(click);

        // --- Removal ---------------------------------------------------------
        const removeRow = new Adw.ActionRow({
            title: escape(_('Remove from the list')),
            subtitle: escape(_('Hides it from the top bar and the menu. Its settings are kept.')),
            activatable: true,
        });
        removeRow.add_prefix(new Gtk.Image({icon_name: 'user-trash-symbolic'}));
        removeRow.connect('activated', () => {
            this._removeEntity(entityId);
            this._layout.pop();
        });
        groups.push(makeGroup([removeRow]));

        return groups;
    }

    _openIconPage(entityId) {
        const state = this._states.get(entityId);
        const entry = this._getOverrides()[entityId] ?? {};
        const iconRow = new Adw.EntryRow({
            title: _('Custom icon (mdi:name, icon name or image path)'),
            text: entry.icon ?? '',
            show_apply_button: true,
        });
        const preview = new Gtk.Image({gicon: getEntityIcon(entityId, state, this._getOverrides())});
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
        const chooseButton = new Gtk.Button({
            label: _('Choose an Icon…'),
            halign: Gtk.Align.CENTER,
            css_classes: ['pill'],
        });
        chooseButton.connect('clicked', () =>
            pickIcon(this._window, iconRow.text.trim(), applyIcon));
        this._pushPage(fmt(_('Icon · %s'), this._entityName(entityId)), [
            makeGroup([iconRow], {
                description: _('Empty: the icon of the entity in Home Assistant'),
            }),
            makeGroup([chooseButton]),
        ]);
    }

    // --- Add Entities window --------------------------------------------------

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
    // Top bar
    // =====================================================================

    _buildTopBarSection() {
        const s = this._settings;

        const positionRow = new Adw.ComboRow({
            title: _('Position'),
            model: Gtk.StringList.new([_('Left'), _('Center'), _('Right')]),
        });
        bindCombo(s, 'panel-position', positionRow, ['left', 'center', 'right']);
        const indexRow = spinRow(s, 'panel-index', _('Order'),
            _('Place among the visible indicators of the area, 0 is the first one'), 0, 20);

        const formatRow = new Adw.EntryRow({title: _('Text format')});
        bindEntry(s, 'panel-format', formatRow);
        const formatHelp = new Adw.ActionRow({
            title: _('Available placeholders'),
            subtitle: escape(_('{value}: state with its unit, {state}: state only, {unit}: unit, {name}: entity name. Example: {name} {value}')),
        });
        formatHelp.add_css_class('property');
        const separatorRow = new Adw.EntryRow({title: _('Separator between entities')});
        // Spaces count: " | ".
        bindEntry(s, 'panel-separator', separatorRow, {trim: false});

        return makePage([
            makeGroup([positionRow, indexRow], {title: _('Place')}),
            makeGroup([
                switchRow(s, 'show-panel-icon', _('Show the Home Assistant icon'),
                    _('Always shown when no entity is selected for the top bar')),
                switchRow(s, 'show-entity-icons', _('Show entity icons'),
                    _('Can be changed for each entity, in Entities')),
            ], {title: _('Icons')}),
            makeGroup([
                formatRow, formatHelp, separatorRow,
                spinRow(s, 'decimal-places', _('Decimal places'),
                    _('-1 uses the display precision set in Home Assistant'), -1, 6),
            ], {title: _('Text')}),
        ]);
    }

    // =====================================================================
    // Menu
    // =====================================================================

    _buildMenuSection() {
        const s = this._settings;

        const groupRow = new Adw.ComboRow({
            title: _('Group entities'),
            model: Gtk.StringList.new([_('No grouping'), _('By domain'), _('By area (room)')]),
        });
        bindCombo(s, 'menu-group-by', groupRow, ['none', 'domain', 'area']);

        const cameraModeRow = new Adw.ComboRow({
            title: _('Mode'),
            subtitle: _('Live video uses the MJPEG stream of Home Assistant while the menu is open'),
            model: Gtk.StringList.new([_('Live video'), _('Refreshed image')]),
        });
        bindCombo(s, 'camera-mode', cameraModeRow, ['stream', 'snapshot']);

        const richRow = switchRow(s, 'show-rich-controls', _('Rich controls'),
            _('Sliders for brightness, volume, cover position, fan speed and numbers, buttons for thermostats'));
        // They only control: nothing to show without the controls.
        s.bind('enable-actions', richRow, 'sensitive', Gio.SettingsBindFlags.GET);

        return makePage([
            makeGroup([
                switchRow(s, 'enable-actions', _('Control entities from the menu'),
                    _('A click toggles lights and switches, locks or unlocks, activates scenes and scripts, presses buttons. The click actions set for an entity and the keyboard shortcuts always work.')),
                richRow,
                switchRow(s, 'show-all-entities', _('Show all entities'),
                    _('Adds a submenu per domain listing every entity of Home Assistant')),
            ], {title: _('Content')}),
            makeGroup([
                groupRow,
                switchRow(s, 'show-menu-entity-icons', _('Show entity icons'),
                    _('Can be changed for each entity, in Entities')),
                switchRow(s, 'menu-show-last-changed', _('Show when entities last changed')),
                spinRow(s, 'menu-history-hours', _('History graphs'),
                    _('Hours drawn next to the numeric sensors, 0 to hide the graphs'), 0, 168, 1, 24),
            ], {title: _('Presentation')}),
            makeGroup([
                cameraModeRow,
                spinRow(s, 'camera-refresh-interval', _('Camera refresh interval'),
                    _('Seconds between two images while the menu is open, for refreshed images and cameras without video'), 1, 60),
                spinRow(s, 'camera-width', _('Camera image width'), _('In pixels'), 160, 960, 20, 100),
            ], {title: _('Cameras')}),
        ]);
    }

    // =====================================================================
    // Assist
    // =====================================================================

    _buildAssistSection() {
        const s = this._settings;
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

        const shortcutsRow = navigationRow(_('Keyboard shortcuts'),
            _('A shortcut can open the menu or send a sentence to Assist'),
            () => this._layout.select('shortcuts'));

        return makePage([
            makeGroup([
                switchRow(s, 'show-assist', _('Assist in the menu'),
                    _('Type a sentence for Home Assistant, e.g. “turn off the kitchen”')),
                this._pipelineRow,
            ], {
                description: _('Talk to Home Assistant with sentences, as in its Assist dialog.'),
            }),
            makeGroup([shortcutsRow]),
        ]);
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

    // =====================================================================
    // Notifications
    // =====================================================================

    _buildNotificationsSection() {
        const s = this._settings;
        const computerRow = navigationRow(_('This computer'),
            _('Register it to receive notifications with buttons'),
            () => this._layout.select('computer'));
        return makePage([
            makeGroup([
                switchRow(s, 'relay-notifications', _('Home Assistant notifications'),
                    _('Show new Home Assistant notifications on the desktop and list them in the menu')),
            ]),
            makeGroup([computerRow], {
                title: _('Notifications with Buttons'),
                description: _('Automations can send notifications with buttons to this computer, like to the mobile app, once it is registered in Home Assistant.'),
            }),
        ]);
    }

    // =====================================================================
    // This computer
    // =====================================================================

    _buildComputerSection() {
        const s = this._settings;
        const deviceRow = switchRow(s, 'mobile-app-enabled',
            _('Register this computer in Home Assistant'),
            _('Like the mobile app: a device with its sensors and its notifications. To remove it, delete the device in Home Assistant.'));

        const deviceNameRow = new Adw.EntryRow({
            title: fmt(_('Name in Home Assistant (empty: %s)'), GLib.get_host_name()),
        });
        bindEntry(s, 'mobile-app-device-name', deviceNameRow);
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
        const device = makeGroup([deviceNameRow, serviceRow], {title: _('Device')});
        s.bind('mobile-app-enabled', device, 'sensitive', Gio.SettingsBindFlags.GET);

        // --- Sensors -------------------------------------------------------
        const labels = {
            screen_locked: [_('Screen locked'), ''],
            user_active: [_('User active'), _('Keyboard or mouse input in the last 5 minutes')],
            suspended: [_('Suspended'), ''],
            battery: [_('Battery'), _('Level and state, on computers with a battery')],
        };
        const sensors = new Adw.PreferencesGroup({
            title: _('Sensors'),
            description: _('Sent to Home Assistant as entities of the device'),
        });
        s.bind('mobile-app-enabled', sensors, 'sensitive', Gio.SettingsBindFlags.GET);
        const sensorRows = SENSOR_SWITCHES.map(id => {
            const [title, subtitle] = labels[id];
            const row = new Adw.SwitchRow({title, subtitle});
            row.connect('notify::active', () => {
                if (this._syncingSensors)
                    return;
                // Turning one on while all are off keeps the others off.
                let off = s.get_boolean('mobile-app-sensors')
                    ? s.get_strv('mobile-app-sensors-off') : [...SENSOR_SWITCHES];
                off = row.active ? off.filter(x => x !== id) : [...new Set([...off, id])];
                if (off.length === SENSOR_SWITCHES.length) {
                    s.set_boolean('mobile-app-sensors', false);
                    s.set_strv('mobile-app-sensors-off', []);
                } else {
                    s.set_strv('mobile-app-sensors-off', off);
                    s.set_boolean('mobile-app-sensors', true);
                }
            });
            sensors.add(row);
            return [id, row];
        });
        const syncSensors = () => {
            const on = s.get_boolean('mobile-app-sensors');
            const off = s.get_strv('mobile-app-sensors-off');
            this._syncingSensors = true;
            for (const [id, row] of sensorRows)
                row.active = on && !off.includes(id);
            this._syncingSensors = false;
        };
        syncSensors();

        const page = makePage([makeGroup([deviceRow]), device, sensors]);
        const ids = [
            ...['mobile-app-enabled', 'mobile-app-device-name', 'mobile-app-registration']
                .map(key => s.connect(`changed::${key}`, updateService)),
            ...['mobile-app-sensors', 'mobile-app-sensors-off']
                .map(key => s.connect(`changed::${key}`, syncSensors)),
        ];
        page.connect('destroy', () => ids.forEach(id => s.disconnect(id)));
        return page;
    }

    // =====================================================================
    // Backup and About
    // =====================================================================

    _buildBackupSection() {
        const exportRow = new Adw.ActionRow({
            title: _('Export the settings'),
            activatable: true,
        });
        exportRow.add_suffix(new Gtk.Image({icon_name: 'document-save-symbolic'}));
        exportRow.connect('activated', () => this._exportSettings());
        const importRow = new Adw.ActionRow({
            title: _('Import settings'),
            subtitle: _('Replaces the current settings, except the access token and what is proper to this computer'),
            activatable: true,
        });
        importRow.add_suffix(new Gtk.Image({icon_name: 'document-open-symbolic'}));
        importRow.connect('activated', () => this._importSettings());
        return makePage([this._buildConfigFileGroup(), makeGroup([exportRow, importRow], {
            title: _('Export and Import'),
            description: _('Save the settings to a file, or load them on another computer. The access token is not included.'),
        })]);
    }

    _buildConfigFileGroup() {
        const s = this._settings;
        const row = new Adw.ActionRow({
            title: _('Configuration file'),
            subtitle_selectable: true,
        });
        const button = (icon, tooltip, callback) => {
            const b = new Gtk.Button({
                icon_name: icon,
                tooltip_text: tooltip,
                valign: Gtk.Align.CENTER,
                css_classes: ['flat'],
            });
            b.connect('clicked', callback);
            row.add_suffix(b);
            return b;
        };
        const resetButton = button('edit-undo-symbolic', _('Use the default file'),
            () => s.reset('config-file'));
        button('folder-open-symbolic', _('Show in Files'), () => {
            const file = Gio.File.new_for_path(configFilePath(s.get_string('config-file')));
            new Gtk.FileLauncher({file}).open_containing_folder(this._window, null, null);
        });
        button('document-edit-symbolic', _('Choose another file'), () => this._chooseConfigFile());

        const update = () => {
            const path = configFilePath(s.get_string('config-file'));
            const home = GLib.get_home_dir();
            row.subtitle = escape(path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path);
            resetButton.visible = s.get_string('config-file') !== '';
        };
        update();
        const id = s.connect('changed::config-file', update);
        row.connect('destroy', () => s.disconnect(id));

        return makeGroup([row], {
            title: _('Configuration File'),
            description: _('The settings are also kept in this JSON file, so you can version it, with git for example. Changes to the file apply at once. The access token and the registration of this computer are not in it. Choosing a file that already exists loads its settings in place of the current ones.'),
        });
    }

    _chooseConfigFile() {
        const current = Gio.File.new_for_path(configFilePath(this._settings.get_string('config-file')));
        const dialog = new Gtk.FileDialog({
            title: _('Configuration file'),
            initial_file: current,
            filters: this._configFilter(),
            accept_label: _('Use'),
            modal: true,
        });
        // A save dialog, to pick an existing file or name a new one.
        dialog.save(this._window, null, (d, result) => {
            let file;
            try {
                file = d.save_finish(result);
            } catch {
                return; // Cancelled.
            }
            const path = file.get_path();
            if (!path)
                return;
            const fallback = configFilePath('');
            this._settings.set_string('config-file', path === fallback ? '' : path);
        });
    }

    _buildAboutSection() {
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            margin_top: 12,
            margin_bottom: 12,
        });
        box.append(new Gtk.Image({
            gicon: Gio.FileIcon.new(this.dir.get_child('icons').get_child('ha-companion-symbolic.svg')),
            pixel_size: 96,
            css_classes: ['dim-label'],
        }));
        box.append(new Gtk.Label({label: this.metadata.name, css_classes: ['title-1']}));
        box.append(new Gtk.Label({
            label: fmt(_('Version %s'), this.metadata['version-name'] ?? this.metadata.version ?? ''),
            css_classes: ['dim-label'],
        }));
        if (this.metadata.url) {
            box.append(new Gtk.LinkButton({
                label: _('Website'),
                uri: this.metadata.url,
                halign: Gtk.Align.CENTER,
            }));
        }
        const group = new Adw.PreferencesGroup();
        group.add(box);
        return makePage([group]);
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
                    null, false,
                    Gio.FileCreateFlags.REPLACE_DESTINATION | Gio.FileCreateFlags.PRIVATE, null);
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
            let text;
            try {
                const [, bytes] = file.load_contents(null);
                text = new TextDecoder().decode(bytes);
                parseConfig(text);
            } catch (e) {
                this._toast(fmt(_('Could not import the settings: %s'), describeError(e.message)));
                return;
            }
            this._confirmImport(text);
        });
    }

    /** Asks before replacing the settings, naming a change of server. */
    _confirmImport(text) {
        const s = this._settings;
        const values = parseConfig(text);
        const urls = ['internal-url', 'external-url']
            .filter(key => typeof values[key] === 'string' && values[key].trim() &&
                values[key].trim() !== s.get_string(key))
            .map(key => values[key].trim());
        let body = _('The current settings are replaced by those of the file. The access token is kept.');
        if (urls.length && this._token) {
            body += `\n\n${fmt(_('The file changes the address of Home Assistant: the access token will be sent to %s. Only import a file you trust.'),
                urls.join(', '))}`;
        }
        const dialog = new Adw.MessageDialog({
            transient_for: this._window,
            modal: true,
            heading: _('Import settings?'),
            body,
        });
        dialog.add_response('cancel', _('Cancel'));
        dialog.add_response('import', _('Import'));
        dialog.set_response_appearance('import', Adw.ResponseAppearance.DESTRUCTIVE);
        dialog.set_default_response('cancel');
        dialog.set_close_response('cancel');
        dialog.connect('response', (_d, response) => {
            if (response !== 'import')
                return;
            try {
                // As for the configuration file: what the file does not
                // set goes back to its default.
                const {applied, skipped} = importConfig(s, text, {resetMissing: true});
                this._toast(skipped.length
                    ? fmt(_('%d settings imported, %d ignored'), applied.length, skipped.length)
                    : fmt(_('%d settings imported'), applied.length));
            } catch (e) {
                this._toast(fmt(_('Could not import the settings: %s'), describeError(e.message)));
            }
        });
        dialog.present();
    }
}
