// SPDX-License-Identifier: GPL-2.0-or-later
//
// Top bar indicator and its menu.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {ConnectionState} from './lib/haClient.js';
import {UrlLocation} from './lib/network.js';
import {getConditionEntities, getConditions, isEntityVisible} from './lib/conditions.js';
import {
    applyTemplate, fmt, formatEntityState, formatRelativeTime, getDomain,
    getDomainName, getEntityAction, getEntityIcon, getEntityName,
    isEntityActive, parseOverrides,
} from './lib/entities.js';

const APPEARANCE_KEYS = [
    'panel-entities', 'menu-entities', 'entity-overrides', 'show-all-entities',
    'enable-actions', 'show-panel-icon', 'show-entity-icons', 'panel-format',
    'panel-separator', 'decimal-places', 'menu-group-by-domain',
    'menu-show-last-changed', 'camera-refresh-interval', 'camera-width',
];

const EntityMenuItem = GObject.registerClass(
class EntityMenuItem extends PopupMenu.PopupBaseMenuItem {
    _init(entityId, indicator) {
        super._init({style_class: 'ha-companion-entity-item'});
        this._entityId = entityId;
        this._indicator = indicator;

        this._icon = new St.Icon({style_class: 'popup-menu-icon'});
        this.add_child(this._icon);

        const box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._nameLabel = new St.Label({style_class: 'ha-companion-entity-name'});
        this._subtitleLabel = new St.Label({style_class: 'ha-companion-entity-subtitle'});
        box.add_child(this._nameLabel);
        box.add_child(this._subtitleLabel);
        this.add_child(box);
        this.label_actor = this._nameLabel;

        this._valueLabel = new St.Label({
            style_class: 'ha-companion-entity-value',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._valueLabel);

        this._switch = new PopupMenu.Switch(false);
        this._switch.y_align = Clutter.ActorAlign.CENTER;
        this.add_child(this._switch);

        this._action = null;
        this.update();
    }

    get entityId() {
        return this._entityId;
    }

    update() {
        const indicator = this._indicator;
        const entity = indicator.getEntity(this._entityId);
        const overrides = indicator.overrides;

        this._icon.gicon = getEntityIcon(this._entityId, entity, overrides);
        this._nameLabel.text = getEntityName(this._entityId, entity, overrides);

        const {value} = formatEntityState(entity, this._entityId,
            {decimals: indicator.decimals});

        this._action = indicator.actionsEnabled && indicator.connected
            ? getEntityAction(this._entityId, entity)
            : null;

        const isToggle = this._action?.kind === 'toggle';
        this._switch.visible = isToggle;
        this._switch.state = isToggle && isEntityActive(this._entityId, entity);
        this._valueLabel.text = value;
        this._valueLabel.visible = !isToggle || !['on', 'off'].includes(entity?.state);

        if (indicator.showLastChanged && entity?.last_changed) {
            this._subtitleLabel.text = formatRelativeTime(entity.last_changed);
            this._subtitleLabel.visible = true;
        } else {
            this._subtitleLabel.visible = false;
        }

        const unavailable = !entity || entity.state === 'unavailable';
        if (unavailable)
            this.add_style_class_name('ha-companion-unavailable');
        else
            this.remove_style_class_name('ha-companion-unavailable');

        this.accessible_name = `${this._nameLabel.text} ${value}`;
    }

    activate(event) {
        if (!this._action) {
            // Read-only entity: show its history in Home Assistant.
            this._indicator.openHistory(this._entityId);
            super.activate(event);
            return;
        }

        if (this._action.kind === 'toggle') {
            // Optimistic feedback, the real state arrives through the
            // subscription. Keep the menu open like the Quick Settings do.
            this._switch.state = !this._switch.state;
            this._indicator.runAction(this._entityId, this._action);
            return;
        }

        this._indicator.runAction(this._entityId, this._action);
        super.activate(event);
    }
});

/**
 * Puts the pixels of a GdkPixbuf in an St.ImageContent. The signature of
 * St.ImageContent.set_bytes() gained a Cogl context in GNOME 46.
 */
function pixbufToContent(pixbuf) {
    const content = St.ImageContent.new_with_preferred_size(
        pixbuf.get_width(), pixbuf.get_height());
    const format = pixbuf.get_has_alpha()
        ? Cogl.PixelFormat.RGBA_8888
        : Cogl.PixelFormat.RGB_888;
    const args = [pixbuf.read_pixel_bytes(), format, pixbuf.get_width(),
        pixbuf.get_height(), pixbuf.get_rowstride()];
    try {
        const coglContext = global.stage.context.get_backend().get_cogl_context();
        content.set_bytes(coglContext, ...args);
    } catch {
        content.set_bytes(...args);
    }
    return content;
}

const CameraMenuItem = GObject.registerClass(
class CameraMenuItem extends PopupMenu.PopupBaseMenuItem {
    _init(entityId, indicator) {
        super._init({style_class: 'ha-companion-entity-item ha-companion-camera-item'});
        if ('orientation' in this)
            this.orientation = Clutter.Orientation.VERTICAL;
        else
            this.vertical = true;
        this._ornamentIcon?.hide();

        this._entityId = entityId;
        this._indicator = indicator;
        this._active = false;
        this._timeoutId = 0;
        this._cancellable = null;
        this._loading = false;

        const header = new St.BoxLayout({style_class: 'ha-companion-camera-header', x_expand: true});
        this._icon = new St.Icon({style_class: 'popup-menu-icon'});
        this._nameLabel = new St.Label({
            style_class: 'ha-companion-entity-name',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._valueLabel = new St.Label({
            style_class: 'ha-companion-entity-value',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._icon);
        header.add_child(this._nameLabel);
        header.add_child(this._valueLabel);
        this.add_child(header);
        this.label_actor = this._nameLabel;

        this._image = new St.Widget({
            style_class: 'ha-companion-camera-image',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._placeholder = new St.Label({
            text: _('Loading the camera image…'),
            style_class: 'ha-companion-camera-placeholder',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._image);
        this.add_child(this._placeholder);
        this._setImageSize(indicator.cameraWidth, Math.round(indicator.cameraWidth * 9 / 16));

        this.connect('destroy', () => this._stop());
        this.update();
    }

    get entityId() {
        return this._entityId;
    }

    update() {
        const indicator = this._indicator;
        const entity = indicator.getEntity(this._entityId);
        const overrides = indicator.overrides;
        this._icon.gicon = getEntityIcon(this._entityId, entity, overrides);
        this._nameLabel.text = getEntityName(this._entityId, entity, overrides);
        this._valueLabel.text = formatEntityState(entity, this._entityId).value;
        this.accessible_name = this._nameLabel.text;
    }

    /** Starts or stops refreshing the image (while the menu is open). */
    setActive(active) {
        if (active === this._active)
            return;
        this._active = active;
        if (active)
            this._refresh();
        else
            this._stop();
    }

    _setImageSize(width, height) {
        this._image.set_size(width, height);
    }

    _stop() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        this._cancellable?.cancel();
        this._cancellable = null;
        this._loading = false;
    }

    _scheduleNext() {
        if (!this._active || this._timeoutId)
            return;
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            Math.max(500, this._indicator.cameraRefreshInterval * 1000), () => {
                this._timeoutId = 0;
                this._refresh();
                return GLib.SOURCE_REMOVE;
            });
    }

    async _refresh() {
        if (!this._active || this._loading)
            return;
        if (!this.visible || !this._indicator.connected) {
            this._scheduleNext();
            return;
        }

        this._loading = true;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        try {
            const {bytes} = await this._indicator.fetchBinary(
                `/api/camera_proxy/${encodeURIComponent(this._entityId)}`, cancellable);
            if (cancellable.is_cancelled())
                return;

            const loader = new GdkPixbuf.PixbufLoader();
            loader.write_bytes(bytes);
            loader.close();
            let pixbuf = loader.get_pixbuf();
            const width = this._indicator.cameraWidth;
            const height = Math.max(1, Math.round(pixbuf.get_height() * width / pixbuf.get_width()));
            pixbuf = pixbuf.scale_simple(width, height, GdkPixbuf.InterpType.BILINEAR);

            this._image.content = pixbufToContent(pixbuf);
            this._setImageSize(width, height);
            this._placeholder.visible = false;
        } catch (e) {
            if (cancellable.is_cancelled())
                return;
            this._placeholder.text = fmt(_('Camera image unavailable: %s'), e.message);
            this._placeholder.visible = true;
        } finally {
            if (this._cancellable === cancellable) {
                this._cancellable = null;
                this._loading = false;
                this._scheduleNext();
            }
        }
    }

    activate(event) {
        this._indicator.openHistory(this._entityId);
        super.activate(event);
    }
});

const PanelEntity = GObject.registerClass(
class PanelEntity extends St.BoxLayout {
    _init(entityId, indicator) {
        super._init({style_class: 'ha-companion-panel-entity'});
        this._entityId = entityId;
        this._indicator = indicator;

        this._icon = new St.Icon({style_class: 'system-status-icon'});
        this._label = new St.Label({
            style_class: 'ha-companion-panel-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._icon);
        this.add_child(this._label);
        this.update();
    }

    get entityId() {
        return this._entityId;
    }

    update() {
        const indicator = this._indicator;
        const entity = indicator.getEntity(this._entityId);
        const overrides = indicator.overrides;

        this._icon.visible = indicator.showEntityIcons;
        this._icon.gicon = getEntityIcon(this._entityId, entity, overrides);

        const formatted = formatEntityState(entity, this._entityId,
            {decimals: indicator.decimals});
        this._label.text = applyTemplate(indicator.panelFormat, {
            ...formatted,
            name: getEntityName(this._entityId, entity, overrides),
        });
        this._label.visible = this._label.text !== '';
    }
});

export const HAIndicator = GObject.registerClass(
class HAIndicator extends PanelMenu.Button {
    /**
     * @param {object} params
     * @param {import('resource:///org/gnome/shell/extensions/extension.js').Extension} params.extension
     * @param {Gio.Settings} params.settings
     * @param {import('./lib/haClient.js').HAClient} params.client
     * @param {Function} params.getConnectionInfo returns {url, location, atHome, ssids}
     */
    _init({extension, settings, client, getConnectionInfo}) {
        super._init(0.5, extension.metadata.name, false);
        this.add_style_class_name('ha-companion-indicator');

        this._extension = extension;
        this._settings = settings;
        this._client = client;
        this._getConnectionInfo = getConnectionInfo;

        this._panelItems = new Map();
        this._menuItems = new Map();
        this._allItems = new Map();
        this._pendingIds = new Set();
        this._pendingFull = false;
        this._updateIdleId = 0;
        this._panelSeparators = [];
        this._groupHeaders = [];
        this._lastVisible = new Map();
        this._notifyReady = false;

        this._box = new St.BoxLayout({style_class: 'panel-status-menu-box ha-companion-box'});
        this.add_child(this._box);

        this._haIconDestroyed = false;
        this._haIcon = new St.Icon({
            gicon: Gio.FileIcon.new(extension.dir.get_child('icons')
                .get_child('ha-companion-symbolic.svg')),
            style_class: 'system-status-icon ha-companion-icon',
        });

        this._haIcon.connect('destroy', () => {
            this._haIconDestroyed = true;
        });

        this._buildMenu();
        this._loadSettings();
        this._rebuild();

        this._settingsIds = APPEARANCE_KEYS.map(key =>
            settings.connect(`changed::${key}`, () => {
                this._loadSettings();
                this._rebuild();
            }));

        this._clientIds = [
            client.connect('state-changed', () => this._onStateChanged()),
            client.connect('entities-changed', (_c, ids) => this._queueUpdate(ids)),
        ];

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._refreshAll();
            this._setCamerasActive(open);
        });

        this.connect('destroy', () => this._onDestroy());
    }

    // --- Helpers used by the items -------------------------------------

    getEntity(entityId) {
        return this._client.entities.get(entityId);
    }

    get overrides() {
        return this._overrides;
    }

    get decimals() {
        return this._decimals;
    }

    get panelFormat() {
        return this._panelFormat;
    }

    get showEntityIcons() {
        return this._showEntityIcons;
    }

    get showLastChanged() {
        return this._showLastChanged;
    }

    get actionsEnabled() {
        return this._actionsEnabled;
    }

    get connected() {
        return this._client.isConnected;
    }

    get cameraRefreshInterval() {
        return this._cameraRefreshInterval;
    }

    get cameraWidth() {
        return this._cameraWidth;
    }

    fetchBinary(path, cancellable) {
        return this._client.fetchBinary(path, cancellable);
    }

    /** Whether the display conditions of the entity are met. */
    isVisible(entityId) {
        return isEntityVisible(this._overrides[entityId], id => this.getEntity(id));
    }

    runAction(entityId, action) {
        this._client.callService(action.domain, action.service, entityId)
            .catch(e => {
                console.warn(`[ha-companion] ${action.domain}.${action.service} failed for ${entityId}: ${e.message}`);
                Main.notifyError(this._extension.metadata.name,
                    fmt(_('Could not run the action on %s'), entityId));
                this._queueUpdate([entityId]);
            });
    }

    openHistory(entityId) {
        this._openUrl(`/history?entity_id=${encodeURIComponent(entityId)}`);
    }

    /** Called by the extension when the network or URL changes. */
    updateConnectionInfo() {
        this._updateStatus();
    }

    // --- Construction ----------------------------------------------------

    _loadSettings() {
        const s = this._settings;
        this._overrides = parseOverrides(s.get_string('entity-overrides'));
        this._decimals = s.get_int('decimal-places');
        this._panelFormat = s.get_string('panel-format');
        this._showEntityIcons = s.get_boolean('show-entity-icons');
        this._showLastChanged = s.get_boolean('menu-show-last-changed');
        this._actionsEnabled = s.get_boolean('enable-actions');
        this._cameraRefreshInterval = s.get_int('camera-refresh-interval');
        this._cameraWidth = s.get_int('camera-width');
        this._conditionEntities = new Set(getConditionEntities(this._overrides));
    }

    _buildMenu() {
        // Status
        this._statusItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'ha-companion-status-item',
        });
        this._statusIcon = new St.Icon({style_class: 'popup-menu-icon'});
        this._statusItem.add_child(this._statusIcon);
        const statusBox = new St.BoxLayout({vertical: true, x_expand: true});
        this._statusLabel = new St.Label({style_class: 'ha-companion-status-title'});
        this._statusSubtitle = new St.Label({style_class: 'ha-companion-status-subtitle'});
        statusBox.add_child(this._statusLabel);
        statusBox.add_child(this._statusSubtitle);
        this._statusItem.add_child(statusBox);
        this.menu.addMenuItem(this._statusItem);

        this._entitiesSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._entitiesSeparator);

        this._entitiesSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._entitiesSection);

        this._allSeparator = new PopupMenu.PopupSeparatorMenuItem(_('All entities'));
        this.menu.addMenuItem(this._allSeparator);
        this._allSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._allSection);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._openItem = this.menu.addAction(_('Open Home Assistant'),
            () => this._openUrl('/'), 'web-browser-symbolic');
        this._reconnectItem = this.menu.addAction(_('Reconnect'),
            () => this._client.reconnect(), 'view-refresh-symbolic');
        this.menu.addAction(_('Settings'),
            () => this._extension.openPreferences(), 'preferences-system-symbolic');
    }

    _rebuild() {
        this._rebuildPanel();
        this._rebuildEntitiesSection();
        this._rebuildAllSection();
        this._applyVisibility();
        this._updateStatus();
        if (this.menu.isOpen)
            this._setCamerasActive(true);
    }

    _rebuildPanel() {
        if (this._haIcon.get_parent())
            this._box.remove_child(this._haIcon);
        this._box.destroy_all_children();
        this._panelItems.clear();
        this._panelSeparators = [];

        const ids = this._settings.get_strv('panel-entities');
        const separator = this._settings.get_string('panel-separator');
        const showIcon = this._settings.get_boolean('show-panel-icon') || ids.length === 0;

        if (showIcon)
            this._box.add_child(this._haIcon);

        ids.forEach((entityId, index) => {
            let separatorLabel = null;
            if (index > 0 && separator) {
                separatorLabel = new St.Label({
                    text: separator,
                    style_class: 'ha-companion-panel-separator',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                this._box.add_child(separatorLabel);
            }
            const item = new PanelEntity(entityId, this);
            this._panelSeparators.push({separator: separatorLabel, item});
            this._panelItems.set(entityId, [...this._panelItems.get(entityId) ?? [], item]);
            this._box.add_child(item);
        });
    }

    _rebuildEntitiesSection() {
        this._entitiesSection.removeAll();
        this._menuItems.clear();
        this._groupHeaders = [];

        const ids = this._settings.get_strv('menu-entities');
        this._entitiesSeparator.visible = true;

        if (ids.length === 0) {
            const item = new PopupMenu.PopupMenuItem(_('Choose entities to show…'));
            item.connect('activate', () => this._extension.openPreferences());
            this._entitiesSection.addMenuItem(item);
            return;
        }

        const addItem = (section, entityId) => {
            const item = getDomain(entityId) === 'camera'
                ? new CameraMenuItem(entityId, this)
                : new EntityMenuItem(entityId, this);
            this._menuItems.set(entityId, [...this._menuItems.get(entityId) ?? [], item]);
            section.addMenuItem(item);
            return item;
        };

        if (!this._settings.get_boolean('menu-group-by-domain')) {
            ids.forEach(id => addItem(this._entitiesSection, id));
            return;
        }

        const groups = new Map();
        for (const id of ids) {
            const domain = getDomain(id);
            groups.set(domain, [...groups.get(domain) ?? [], id]);
        }
        const showHeaders = groups.size > 1;
        this._entitiesSeparator.visible = !showHeaders;
        for (const [domain, domainIds] of groups) {
            let header = null;
            if (showHeaders) {
                header = new PopupMenu.PopupSeparatorMenuItem(getDomainName(domain));
                header.add_style_class_name('ha-companion-domain-header');
                this._entitiesSection.addMenuItem(header);
            }
            const items = domainIds.map(id => addItem(this._entitiesSection, id));
            if (header)
                this._groupHeaders.push({header, items});
        }
    }

    _rebuildAllSection() {
        this._allSection.removeAll();
        this._allItems.clear();
        this._allDomainsKey = '';

        const enabled = this._settings.get_boolean('show-all-entities');
        this._allSeparator.visible = enabled;
        this._allSection.actor.visible = enabled;
        if (!enabled)
            return;

        const domains = new Map();
        for (const id of this._client.entities.keys()) {
            const domain = getDomain(id);
            domains.set(domain, (domains.get(domain) ?? 0) + 1);
        }
        this._allDomainsKey = this._domainsKey();

        if (domains.size === 0) {
            const item = new PopupMenu.PopupMenuItem(
                this._client.isConnected ? _('No entities') : _('Not connected'),
                {reactive: false});
            this._allSection.addMenuItem(item);
            return;
        }

        const sorted = [...domains.keys()].sort((a, b) =>
            getDomainName(a).localeCompare(getDomainName(b)));
        for (const domain of sorted) {
            const sub = new PopupMenu.PopupSubMenuMenuItem(
                `${getDomainName(domain)} (${domains.get(domain)})`);
            sub.menu.connect('open-state-changed', (_m, open) => {
                if (open)
                    this._populateDomain(sub, domain);
                else
                    this._clearDomain(sub);
            });
            this._allSection.addMenuItem(sub);
        }
    }

    _domainsKey() {
        const domains = new Set();
        for (const id of this._client.entities.keys())
            domains.add(getDomain(id));
        return [...domains].sort().join(',');
    }

    _populateDomain(sub, domain) {
        this._clearDomain(sub);
        const ids = [...this._client.entities.keys()]
            .filter(id => getDomain(id) === domain)
            .sort((a, b) => getEntityName(a, this.getEntity(a), this._overrides)
                .localeCompare(getEntityName(b, this.getEntity(b), this._overrides)));
        for (const id of ids) {
            const item = new EntityMenuItem(id, this);
            this._allItems.set(id, [...this._allItems.get(id) ?? [], item]);
            sub.menu.addMenuItem(item);
        }
    }

    _clearDomain(sub) {
        for (const item of sub.menu._getMenuItems()) {
            if (item instanceof EntityMenuItem) {
                const list = (this._allItems.get(item.entityId) ?? []).filter(i => i !== item);
                if (list.length)
                    this._allItems.set(item.entityId, list);
                else
                    this._allItems.delete(item.entityId);
            }
        }
        sub.menu.removeAll();
    }

    // --- Updates ---------------------------------------------------------

    _queueUpdate(ids) {
        if (ids === null)
            this._pendingFull = true;
        else
            ids.forEach(id => this._pendingIds.add(id));

        if (this._updateIdleId)
            return;
        this._updateIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._updateIdleId = 0;
            this._flushUpdates();
            return GLib.SOURCE_REMOVE;
        });
    }

    _flushUpdates() {
        const full = this._pendingFull;
        const ids = this._pendingIds;
        this._pendingFull = false;
        this._pendingIds = new Set();

        if (this._settings.get_boolean('show-all-entities') &&
            this._domainsKey() !== this._allDomainsKey)
            this._rebuildAllSection();

        if (full) {
            this._lastVisible.clear();
            this._notifyReady = false;
            this._refreshAll();
            return;
        }
        for (const id of ids) {
            for (const map of [this._panelItems, this._menuItems, this._allItems])
                map.get(id)?.forEach(item => item.update());
        }
        if ([...ids].some(id => this._conditionEntities.has(id) ||
            this._panelItems.has(id) || this._menuItems.has(id)))
            this._applyVisibility();
    }

    /**
     * Shows or hides the conditional entities, the domain headers and the
     * separators that depend on them, and notifies about entities that
     * just appeared.
     */
    _applyVisibility() {
        for (const map of [this._panelItems, this._menuItems]) {
            for (const [id, items] of map) {
                const visible = this.isVisible(id);
                items.forEach(item => (item.visible = visible));
            }
        }

        for (const {header, items} of this._groupHeaders)
            header.visible = items.some(item => item.visible);

        let anyBefore = false;
        for (const {separator, item} of this._panelSeparators) {
            if (separator)
                separator.visible = item.visible && anyBefore;
            anyBefore ||= item.visible;
        }

        this._checkNotifications();
    }

    _checkNotifications() {
        if (!this._client.isConnected || this._client.entities.size === 0)
            return;

        const shown = new Set([...this._panelItems.keys(), ...this._menuItems.keys()]);
        for (const id of shown) {
            const override = this._overrides[id];
            if (!override?.notify && !override?.popup)
                continue;
            if (getConditions(override).length === 0)
                continue;

            const visible = this.isVisible(id);
            const previous = this._lastVisible.get(id);
            this._lastVisible.set(id, visible);
            if (this._notifyReady && previous === false && visible)
                this._onEntityAppeared(id, override);
        }
        this._notifyReady = true;
    }

    _onEntityAppeared(entityId, override) {
        const name = getEntityName(entityId, this.getEntity(entityId), this._overrides);
        if (override.notify) {
            const reasons = getConditions(override).map(condition => {
                const entity = this.getEntity(condition.entity);
                return fmt(_('%s: %s'),
                    getEntityName(condition.entity, entity, this._overrides),
                    formatEntityState(entity, condition.entity, {decimals: this._decimals}).value);
            });
            Main.notify(name, reasons.join('\n'));
        }
        if (override.popup && !this.menu.isOpen &&
            this._menuItems.has(entityId) && !Main.sessionMode.isLocked)
            this.menu.open();
    }

    _setCamerasActive(active) {
        for (const items of this._menuItems.values()) {
            for (const item of items) {
                if (item instanceof CameraMenuItem)
                    item.setActive(active);
            }
        }
    }

    _refreshAll() {
        for (const map of [this._panelItems, this._menuItems, this._allItems]) {
            for (const items of map.values())
                items.forEach(item => item.update());
        }
        this._applyVisibility();
        this._updateStatus();
    }

    _onStateChanged() {
        this._refreshAll();
        if (this._settings.get_boolean('show-all-entities'))
            this._rebuildAllSection();
    }

    _updateStatus() {
        const state = this._client.state;
        const info = this._getConnectionInfo();
        const name = this._client.config?.location_name || 'Home Assistant';

        let title, icon;
        switch (state) {
        case ConnectionState.CONNECTED:
            title = fmt(_('Connected to %s'), name);
            icon = 'emblem-ok-symbolic';
            break;
        case ConnectionState.CONNECTING:
        case ConnectionState.AUTHENTICATING:
            title = _('Connecting…');
            icon = 'content-loading-symbolic';
            break;
        case ConnectionState.AUTH_FAILED:
            title = _('Authentication failed, check the access token');
            icon = 'dialog-password-symbolic';
            break;
        case ConnectionState.INVALID_URL:
            title = _('Invalid Home Assistant URL');
            icon = 'dialog-error-symbolic';
            break;
        case ConnectionState.NOT_CONFIGURED:
            title = _('Not configured');
            icon = 'preferences-system-symbolic';
            break;
        case ConnectionState.ERROR:
            title = _('Connection lost, retrying…');
            icon = 'network-offline-symbolic';
            break;
        default:
            title = _('Disconnected');
            icon = 'network-offline-symbolic';
        }

        let subtitle;
        if (state === ConnectionState.NOT_CONFIGURED) {
            subtitle = _('Set the URL and the access token in the settings');
        } else if (info.location === UrlLocation.INTERNAL) {
            subtitle = info.atHome
                ? _('Home network · internal URL')
                : _('Internal URL');
        } else if (info.location === UrlLocation.EXTERNAL) {
            subtitle = info.atHome
                ? _('Home network · external URL')
                : _('Away from home · external URL');
        } else {
            subtitle = _('No URL configured');
        }
        if (state === ConnectionState.ERROR && this._client.lastError)
            subtitle = `${subtitle}\n${this._client.lastError}`;

        this._statusLabel.text = title;
        this._statusSubtitle.text = subtitle;
        this._statusIcon.icon_name = icon;

        const connected = state === ConnectionState.CONNECTED;
        if (connected)
            this.remove_style_class_name('ha-companion-offline');
        else
            this.add_style_class_name('ha-companion-offline');

        this._openItem.setSensitive(Boolean(info.url));
    }

    _openUrl(path) {
        const base = this._client.baseUrl || this._getConnectionInfo().url;
        if (!base)
            return;
        const url = `${base.replace(/\/+$/, '')}${path}`;
        try {
            Gio.AppInfo.launch_default_for_uri(url,
                global.create_app_launch_context(0, -1));
        } catch (e) {
            console.warn(`[ha-companion] Cannot open ${url}: ${e.message}`);
        }
    }

    _onDestroy() {
        if (this._updateIdleId)
            GLib.source_remove(this._updateIdleId);
        this._updateIdleId = 0;
        this._settingsIds.forEach(id => this._settings.disconnect(id));
        this._settingsIds = [];
        this._clientIds.forEach(id => this._client.disconnect(id));
        this._clientIds = [];
        if (!this._haIconDestroyed)
            this._haIcon.destroy();
    }
});
