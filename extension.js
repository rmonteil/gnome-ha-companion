// SPDX-License-Identifier: GPL-2.0-or-later
//
// Home Assistant Companion for GNOME Shell.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {HAClient} from './lib/haClient.js';
import {NetworkMonitor, resolveUrl} from './lib/network.js';
import {webUrl} from './lib/clickActions.js';
import {lookupToken} from './lib/tokenStore.js';
import {describeError, fmt, parseOverrides, setGettext} from './lib/entities.js';
import {cardEntities} from './lib/card.js';
import {getRuleEntities} from './lib/rules.js';
import {setMdiDir, unloadMdi} from './lib/mdi.js';
import {HAIndicator} from './indicator.js';
import {Notifier} from './notifier.js';
import {MobileApp} from './lib/mobileApp.js';
import {PcSensors} from './lib/pcSensors.js';
import {SleepMonitor} from './lib/sleepMonitor.js';
import {ConfigSync} from './lib/configSync.js';
import {renameEntityInSettings} from './lib/entityList.js';
import {
    isActionComplete, parseShortcutActions, serviceCall, slotKey,
} from './lib/shortcuts.js';

const CONNECTION_KEYS = [
    'internal-url', 'external-url', 'connection-mode', 'home-ssids',
    'wired-is-home', 'allow-insecure-tls',
];
const FILTER_KEYS = ['panel-entities', 'menu-entities', 'show-all-entities', 'entity-overrides'];
const POSITION_KEYS = ['panel-position', 'panel-index'];

export default class HACompanionExtension extends Extension {
    enable() {
        setGettext(_);
        setMdiDir(this.dir.get_child('icons').get_child('mdi').get_path());
        this._settings = this.getSettings();
        this._token = '';
        this._connectionInfo = {url: '', location: 'none', atHome: false};

        this._notifier = new Notifier(Gio.FileIcon.new(
            this.dir.get_child('icons').get_child('ha-companion-symbolic.svg')));
        // A change of the configuration file reaches the rest of the
        // extension as a change of the settings.
        this._configSync = new ConfigSync({
            settings: this._settings,
            onError: (path, message, skipped) => this._notifier?.notify(_('Configuration file'),
                skipped
                    ? fmt(_('Some settings of %s were not applied: %s'), path, message)
                    : fmt(_('%s could not be read: %s'), path, describeError(message)),
                null, {tag: 'config-file'}),
        });
        this._client = new HAClient();
        this._client.maxReconnectDelay = this._settings.get_int('reconnect-max-delay');
        this._updateFilter();
        // An entity id renamed in Home Assistant stays in the top bar and
        // the menu.
        this._client.connect('entity-renamed', (_c, oldId, newId) => {
            if (renameEntityInSettings(this._settings, oldId, newId))
                console.log(`[ha-companion] ${oldId} renamed to ${newId}`);
        });

        this._network = new NetworkMonitor();
        this._networkId = this._network.connect('changed',
            () => this._updateConnection({networkChanged: true}));

        this._settingsIds = [
            ...CONNECTION_KEYS.map(key => this._settings.connect(`changed::${key}`,
                () => this._updateConnection())),
            ...FILTER_KEYS.map(key => this._settings.connect(`changed::${key}`,
                () => this._updateFilter())),
            ...POSITION_KEYS.map(key => this._settings.connect(`changed::${key}`,
                () => this._createIndicator())),
            this._settings.connect('changed::token-serial', () => this._loadToken()),
            this._settings.connect('changed::reconnect-max-delay', () => {
                this._client.maxReconnectDelay = this._settings.get_int('reconnect-max-delay');
            }),
        ];

        this._createIndicator();

        this._mobileApp = new MobileApp({
            client: this._client,
            settings: this._settings,
            notifier: this._notifier,
            openUrl: url => this._openUrl(url),
            appVersion: this.metadata['version-name'] ?? String(this.metadata.version ?? ''),
        });

        try {
            this._sleepMonitor = new SleepMonitor();
            // After resuming, the connection is most likely dead: reconnect
            // now instead of waiting for the heartbeat to notice it.
            this._sleepMonitor.onWake(() => this._client?.reconnect());
        } catch (e) {
            console.warn(`[ha-companion] Suspend not followed: ${e.message}`);
            this._sleepMonitor = null;
        }

        this._pcSensors = new PcSensors({
            mobileApp: this._mobileApp,
            client: this._client,
            settings: this._settings,
            screenShield: Main.screenShield ?? null,
            idleMonitor: global.backend?.get_core_idle_monitor?.() ?? null,
            sleepMonitor: this._sleepMonitor,
        });

        this._bindShortcuts();
        this._settingsIds.push(this._settings.connect('changed::shortcut-actions',
            () => this._bindShortcuts()));

        // The extension keeps running on the lock screen to report it, with
        // its indicator hidden there.
        this._sessionModeId = Main.sessionMode.connect('updated', () => this._updateLocked());

        // Both are asynchronous; each one updates the connection when done.
        this._network.init().then(() => this._updateConnection()).catch(logError);
        this._loadToken();
    }

    // The extension also runs in the unlock-dialog session mode: the sensors
    // of the computer (lib/pcSensors.js) report to Home Assistant that the
    // screen is locked and keep the connection while it is. On the lock
    // screen the indicator is hidden and the shortcuts are not active
    // (Shell.ActionMode.NORMAL | OVERVIEW only). disable() is called when the
    // extension is turned off or the session ends, and frees everything.
    disable() {
        this._settingsIds?.forEach(id => this._settings.disconnect(id));
        this._settingsIds = null;

        this._configSync?.destroy();
        this._configSync = null;

        this._unwatchPanel();
        if (this._placeIdleId)
            GLib.source_remove(this._placeIdleId);
        this._placeIdleId = 0;
        this._indicator?.destroy();
        this._indicator = null;

        this._unbindShortcuts();

        if (this._sessionModeId)
            Main.sessionMode.disconnect(this._sessionModeId);
        this._sessionModeId = 0;

        this._pcSensors?.destroy();
        this._pcSensors = null;

        this._sleepMonitor?.destroy();
        this._sleepMonitor = null;

        this._mobileApp?.destroy();
        this._mobileApp = null;

        this._notifier?.destroy();
        this._notifier = null;

        if (this._network) {
            this._network.disconnect(this._networkId);
            this._network.destroy();
        }
        this._network = null;

        this._client?.destroy();
        this._client = null;

        this._settings = null;
        this._token = '';
        unloadMdi();
    }

    /** Binds the shortcuts that have an action. */
    _bindShortcuts() {
        this._unbindShortcuts();
        const actions = parseShortcutActions(this._settings.get_string('shortcut-actions'));
        for (const [slot, action] of Object.entries(actions)) {
            if (!isActionComplete(action))
                continue;
            const key = slotKey(slot);
            Main.wm.addKeybinding(key, this._settings, Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => this._runShortcut(action));
            this._boundShortcuts.push(key);
        }
    }

    _unbindShortcuts() {
        for (const key of this._boundShortcuts ?? [])
            Main.wm.removeKeybinding(key);
        this._boundShortcuts = [];
    }

    _runShortcut(action) {
        if (action.type === 'menu') {
            this._indicator?.menu.toggle();
            return;
        }
        if (action.type === 'assist') {
            this._indicator?.askAssist(action.text)
                .then(answer => this._notifier.notify('Assist', answer.speech || _('Done')))
                .catch(e => Main.notifyError(this.metadata.name, describeError(e.message)));
            return;
        }
        const call = serviceCall(action);
        if (!call)
            return;
        this._client.callService(call.domain, call.service, call.entityId, call.data)
            .catch(e => Main.notifyError(this.metadata.name,
                fmt(_('The shortcut action failed: %s'), describeError(e.message))));
    }

    _updateLocked() {
        const locked = Main.sessionMode.isLocked;
        if (this._indicator) {
            this._indicator.container.visible = !locked;
            // Nothing stays open over the lock screen, a card opened by a
            // rule for example, and its camera stops.
            if (locked) {
                this._indicator.menu.close();
                this._indicator.closeCard();
            }
        }
        this._pcSensors?.setLocked(locked || Boolean(Main.screenShield?.locked));
    }

    /**
     * Opens a web page, or a path of the Home Assistant frontend
     * ("/lovelace/0"). The URL comes from a notification, so from anything
     * that can send one: only web pages are opened, never a file or another
     * application.
     */
    _openUrl(target) {
        const url = webUrl(target, this._client?.baseUrl || this._connectionInfo.url);
        if (!url) {
            console.warn('[ha-companion] Not opened, not a web page: ' +
                `${String(target).slice(0, 200)}`);
            return;
        }
        try {
            Gio.AppInfo.launch_default_for_uri(url, global.create_app_launch_context(0, -1));
        } catch (e) {
            console.warn(`[ha-companion] Cannot open ${url}: ${e.message}`);
        }
    }

    _createIndicator() {
        this._indicator?.destroy();
        this._indicator = new HAIndicator({
            extension: this,
            settings: this._settings,
            client: this._client,
            notifier: this._notifier,
            getConnectionInfo: () => this._connectionInfo,
        });
        const position = this._settings.get_string('panel-position');
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, position);
        this._placeIndicator();
        this._updateLocked();
    }

    /**
     * Moves the indicator to its place among the visible indicators of its
     * box. Many indicators of the top bar are hidden most of the time (screen
     * sharing, accessibility…), so a raw index would often change nothing.
     */
    _placeIndicator() {
        this._unwatchPanel();
        const box = this._panelBox();
        const container = this._indicator?.container;
        if (!box || container?.get_parent() !== box)
            return;
        // The containers stay visible when their indicator hides itself.
        const others = box.get_children().filter(c => c !== container &&
            c.visible && c.get_children().some(child => child.visible));
        const target = others[this._settings.get_int('panel-index')];
        if (target)
            box.set_child_below_sibling(container, target);
        else
            box.set_child_above_sibling(container, others.at(-1) ?? null);
        this._watchPanel(box, container);
    }

    _panelBox() {
        return {
            left: Main.panel._leftBox,
            center: Main.panel._centerBox,
            right: Main.panel._rightBox,
        }[this._settings.get_string('panel-position')];
    }

    /**
     * Other indicators are added after this one (at startup, by other
     * extensions) or show and hide themselves: place it again then.
     */
    _watchPanel(box, container) {
        const later = () => {
            if (this._placeIdleId)
                return;
            this._placeIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._placeIdleId = 0;
                this._placeIndicator();
                return GLib.SOURCE_REMOVE;
            });
        };
        this._panelWatches = new Map();
        const watch = (actor, signals) => {
            const ids = signals.map(signal => actor.connect(signal, later));
            // Forget actors destroyed meanwhile: they can't be disconnected.
            ids.push(actor.connect('destroy', () => this._panelWatches?.delete(actor)));
            this._panelWatches.set(actor, ids);
        };
        watch(box, ['child-added', 'child-removed']);
        for (const child of box.get_children()) {
            if (child === container)
                continue;
            watch(child, ['notify::visible']);
            for (const indicator of child.get_children())
                watch(indicator, ['notify::visible']);
        }
    }

    _unwatchPanel() {
        for (const [actor, ids] of this._panelWatches ?? [])
            ids.forEach(id => actor.disconnect(id));
        this._panelWatches = null;
    }

    async _loadToken() {
        const settings = this._settings;
        const token = await lookupToken(settings);
        // The extension may have been disabled in the meantime.
        if (settings !== this._settings)
            return;
        this._token = token;
        this._updateConnection();
    }

    _updateFilter() {
        // With "show all entities", every entity is followed only while
        // the menu is open (HAIndicator sets client.fullSubscription).
        // Entities used by the rules and the cards must be followed too.
        const overrides = parseOverrides(this._settings.get_string('entity-overrides'));
        this._client.setEntityFilter([
            ...this._settings.get_strv('panel-entities'),
            ...this._settings.get_strv('menu-entities'),
            ...getRuleEntities(overrides, cardEntities),
        ]);
    }

    _updateConnection({networkChanged = false} = {}) {
        if (!this._settings)
            return;
        const s = this._settings;
        this._connectionInfo = resolveUrl({
            mode: s.get_string('connection-mode'),
            internalUrl: s.get_string('internal-url'),
            externalUrl: s.get_string('external-url'),
            homeSsids: s.get_strv('home-ssids'),
            wiredIsHome: s.get_boolean('wired-is-home'),
        }, this._network);

        // The client reconnects by itself when the URL changes. After a
        // network change, also retry right away instead of waiting for the
        // next reconnection attempt.
        this._client.configure({
            url: this._connectionInfo.url,
            token: this._token,
            // Self-signed certificates are accepted for the internal URL
            // on the home network only: on the Internet, an invalid
            // certificate may be an interception of the access token.
            allowInsecure: s.get_boolean('allow-insecure-tls') &&
                this._connectionInfo.insecureOk,
            force: networkChanged && !this._client.isConnected,
        });
        this._indicator?.updateConnectionInfo();
    }
}
