// SPDX-License-Identifier: GPL-2.0-or-later
//
// Top bar indicator and its menu.

import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {ConnectionState} from './lib/haClient.js';
import {UrlLocation} from './lib/network.js';
import {colorStyle} from './lib/colors.js';
import {MjpegParser} from './lib/mjpeg.js';
import {decodeImage} from './lib/image.js';
import {paintEffect} from './lib/effects.js';
import {isSoundFile, soundPath} from './lib/sounds.js';
import {isNumericEntity, paintSparkline, parseHistory} from './lib/history.js';
import {cardEntities, getCard} from './lib/card.js';
import {
    appliesIn, effectOf, getRuleEntities, getRules, hasChangedCondition, isRuleMet, ruleColors, ruleEffect,
    ruleEntities, ruleText, rulesHaveEffect, shownByRules,
} from './lib/rules.js';
import {getClickAction, resolveClick} from './lib/clickActions.js';
import {AssistErrorCode, Conversation} from './lib/assist.js';
import {
    applyTemplate, describeError, fmt, formatEntityState, formatRelativeTime, getDomain,
    getDomainName, getEntityAction, getEntityIcon, getEntityName,
    isEntityActive, parseOverrides,
} from './lib/entities.js';

const APPEARANCE_KEYS = [
    'panel-entities', 'menu-entities', 'entity-overrides', 'show-all-entities',
    'enable-actions', 'show-panel-icon', 'show-entity-icons', 'show-menu-entity-icons',
    'panel-format',
    'panel-separator', 'decimal-places', 'menu-group-by', 'show-rich-controls',
    'relay-notifications', 'show-assist',
    'menu-show-last-changed', 'menu-history-hours', 'camera-refresh-interval', 'camera-width', 'camera-mode',
];

/** Applies the colors of an entity to its icon and labels. */
function applyColors(indicator, entityId, place, icon, labels) {
    const colors = indicator.entityColors(entityId, place);
    icon.style = colorStyle(colors.icon) || null;
    for (const label of labels)
        label.style = colorStyle(colors.text) || null;
}

/**
 * Makes a menu item look and behave like a plain row when a click on it does
 * nothing: no hover or focus highlight, no click. PopupBaseMenuItem has no
 * setter for this, and turning `reactive` off would grey the row out.
 */
function setItemInteractive(item, interactive) {
    if (item._interactive === interactive)
        return;
    item._interactive = interactive;
    if (!item._interactiveEnterId) {
        // The row under the pointer would otherwise keep the highlight of
        // the row that had the focus before, as GNOME moves the focus to the
        // hovered row only.
        item._interactiveEnterId = item.connect('enter-event', () => {
            const menuActor = item._getTopMenu()?.actor;
            if (!isItemInteractive(item) && menuActor?.contains(global.stage.key_focus))
                menuActor.grab_key_focus();
            return Clutter.EVENT_PROPAGATE;
        });
    }
    item.track_hover = interactive;
    item.can_focus = interactive;
    // GNOME 46+; GNOME 45 handles the clicks in the vfuncs, so activate()
    // also checks isItemInteractive().
    if (item._clickAction)
        item._clickAction.enabled = interactive;
    if (!interactive) {
        item.hover = false;
        item.remove_style_class_name('selected');
        item.remove_style_pseudo_class('active');
    }
}

function isItemInteractive(item) {
    return item._interactive !== false;
}

const EntityMenuItem = GObject.registerClass(
class EntityMenuItem extends PopupMenu.PopupBaseMenuItem {
    _init(entityId, indicator, {favoriteButton = false, inCard = false} = {}) {
        super._init({style_class: 'ha-companion-entity-item'});
        this._entityId = entityId;
        this._indicator = indicator;
        // The click action of the entity applies in the menu, not in the
        // "All entities" lists nor in the cards.
        this._customClick = !favoriteButton && !inCard;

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
        this._textBox = box;
        this.label_actor = this._nameLabel;

        // History graph of numeric sensors.
        this._history = null;
        this._graph = new St.DrawingArea({
            style_class: 'ha-companion-history-graph',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._graph.connect('repaint', area => this._paintGraph(area));
        this.add_child(this._graph);

        this._valueLabel = new St.Label({
            style_class: 'ha-companion-entity-value',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._valueLabel);

        this._switch = new PopupMenu.Switch(false);
        this._switch.y_align = Clutter.ActorAlign.CENTER;
        this.add_child(this._switch);

        // In the "all entities" submenus: add to / remove from the menu.
        this._favoriteButton = null;
        if (favoriteButton) {
            this._favoriteIcon = new St.Icon({icon_size: 16});
            this._favoriteButton = new St.Button({
                style_class: 'icon-button ha-companion-favorite-button',
                child: this._favoriteIcon,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._favoriteButton.connect('clicked', () => {
                indicator.toggleFavorite(entityId);
                this.update();
            });
            this.add_child(this._favoriteButton);
        }

        this._action = null;
        this.update();
    }

    get entityId() {
        return this._entityId;
    }

    /**
     * Shows the history graph.
     *
     * @param {{t: number, v: number}[]|null} points
     * @param {number} start seconds
     * @param {number} end seconds
     */
    setHistory(points, start, end) {
        this._history = points?.length >= 2 ? {points, start, end} : null;
        this._graph.visible = this._history !== null;
        this._graph.queue_repaint();
    }

    _paintGraph(area) {
        if (!this._history)
            return;
        const cr = area.get_context();
        const [width, height] = area.get_surface_size();
        const color = area.get_theme_node().get_foreground_color();
        const {points, start, end} = this._history;
        paintSparkline(cr, width, height, points, start, end,
            [color.red / 255, color.green / 255, color.blue / 255]);
        cr.$dispose();
    }

    update() {
        const indicator = this._indicator;
        const entity = indicator.getEntity(this._entityId);
        const overrides = indicator.overrides;

        this._icon.visible = indicator.showEntityIcon(this._entityId, 'menu');
        this._icon.gicon = getEntityIcon(this._entityId, entity, overrides);
        this._nameLabel.text = getEntityName(this._entityId, entity, overrides);

        const {value} = indicator.formatState(this._entityId, 'menu');

        this._action = indicator.actionsEnabled && indicator.connected
            ? getEntityAction(this._entityId, entity)
            : null;

        const isToggle = this._action?.kind === 'toggle';
        this._switch.visible = isToggle;
        this._switch.state = isToggle && isEntityActive(this._entityId, entity);
        this._valueLabel.text = value;
        const showText = indicator.showEntityText(this._entityId, 'menu');
        // The box stays to keep the switch on the right.
        this._textBox.opacity = showText ? 255 : 0;
        // A switch shows on/off by itself, unless a custom text is set.
        const labelled = value !== formatEntityState(entity, this._entityId,
            {decimals: indicator.decimalsFor(this._entityId)}).value;
        this._valueLabel.visible = showText &&
            (!isToggle || labelled || !['on', 'off'].includes(entity?.state));
        applyColors(indicator, this._entityId, 'menu', this._icon,
            [this._nameLabel, this._valueLabel]);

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
        setItemInteractive(this, !this._customClick ||
            indicator.hasClickAction(this._entityId, 'menu'));

        if (this._favoriteButton) {
            const favorite = indicator.isFavorite(this._entityId);
            this._favoriteIcon.icon_name = favorite ? 'starred-symbolic' : 'non-starred-symbolic';
            this._favoriteButton.accessible_name = favorite
                ? _('Remove from the menu')
                : _('Add to the menu');
        }
    }

    activate(event) {
        if (!isItemInteractive(this))
            return;
        if (this._customClick && this._indicator.runClick(this._entityId, 'menu')) {
            super.activate(event);
            return;
        }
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

const MIN_FRAME_INTERVAL_US = 1000000 / 15;
// Rows of an "all entities" submenu built in one go.
const POPULATE_CHUNK = 30;
const STREAM_RETRY_MS = 1000;

/** Reads up to `count` bytes; an empty GLib.Bytes at the end of the stream. */
function readBytes(stream, count, cancellable) {
    return new Promise((resolve, reject) => {
        stream.read_bytes_async(count, GLib.PRIORITY_DEFAULT, cancellable, (_s, result) => {
            try {
                resolve(stream.read_bytes_finish(result));
            } catch (e) {
                reject(e);
            }
        });
    });
}

const CameraMenuItem = GObject.registerClass(
class CameraMenuItem extends PopupMenu.PopupBaseMenuItem {
    _init(entityId, indicator, {width = indicator.cameraWidth} = {}) {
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
        this._setImageSize(width, Math.round(width * 9 / 16));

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
        this._icon.visible = indicator.showEntityIcon(this._entityId, 'menu');
        this._icon.gicon = getEntityIcon(this._entityId, entity, overrides);
        this._nameLabel.text = getEntityName(this._entityId, entity, overrides);
        setItemInteractive(this, indicator.hasClickAction(this._entityId, 'menu'));
        const showText = indicator.showEntityText(this._entityId, 'menu');
        this._nameLabel.opacity = showText ? 255 : 0;
        this._valueLabel.visible = showText;
        // The state of an image entity is the time of the image.
        this._valueLabel.text = getDomain(this._entityId) === 'image' && entity?.state &&
            !Number.isNaN(Date.parse(entity.state))
            ? formatRelativeTime(entity.state)
            : indicator.formatState(this._entityId, 'menu').value;
        applyColors(indicator, this._entityId, 'menu', this._icon,
            [this._nameLabel, this._valueLabel]);
        this.accessible_name = this._nameLabel.text;
    }

    /** Starts or stops refreshing the image (while the menu is open). */
    setActive(active) {
        if (active === this._active)
            return;
        this._active = active;
        // Try the video again each time the menu opens.
        this._streamFailed = false;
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

    _scheduleNext(delay = this._indicator.cameraRefreshInterval * 1000) {
        if (!this._active || this._timeoutId)
            return;
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            Math.max(500, delay), () => {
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
        if (this._useStream())
            await this._stream();
        else
            await this._snapshot();
    }

    /** Live video for cameras, unless the stream failed since the menu opened. */
    _useStream() {
        return this._indicator.cameraModeOf(this._entityId) === 'stream' && !this._streamFailed &&
            getDomain(this._entityId) === 'camera';
    }

    async _snapshot() {
        this._loading = true;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        try {
            // Cameras: current image. Image entities (e.g. the last snapshot
            // of a detection): their image.
            const proxy = getDomain(this._entityId) === 'image' ? 'image_proxy' : 'camera_proxy';
            const {bytes} = await this._indicator.fetchBinary(
                `/api/${proxy}/${encodeURIComponent(this._entityId)}`, cancellable);
            if (cancellable.is_cancelled())
                return;
            this._showJpeg(bytes.toArray());
        } catch (e) {
            if (cancellable.is_cancelled())
                return;
            this._showError(e);
        } finally {
            if (this._cancellable === cancellable) {
                this._cancellable = null;
                this._loading = false;
                this._scheduleNext();
            }
        }
    }

    /** Shows the MJPEG stream of Home Assistant until the menu closes. */
    async _stream() {
        this._loading = true;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        let frames = 0;
        let ended = false;
        try {
            const stream = await this._indicator.openStream(
                `/api/camera_proxy_stream/${encodeURIComponent(this._entityId)}`, cancellable);
            const parser = new MjpegParser();
            let lastShown = 0;
            try {
                while (!cancellable.is_cancelled()) {
                    // eslint-disable-next-line no-await-in-loop
                    const bytes = await readBytes(stream, 64 * 1024, cancellable);
                    if (bytes.get_size() === 0) {
                        ended = true;
                        break;
                    }
                    const frame = parser.push(bytes.toArray()).at(-1);
                    const now = GLib.get_monotonic_time();
                    // Skip images when they come faster than they are drawn.
                    if (frame && now - lastShown >= MIN_FRAME_INTERVAL_US) {
                        lastShown = now;
                        frames++;
                        this._showJpeg(frame);
                    }
                }
            } finally {
                stream.close_async(GLib.PRIORITY_DEFAULT, null, null);
            }
        } catch (e) {
            if (cancellable.is_cancelled())
                return;
            if (frames === 0) {
                // No video (e.g. a camera without stream support): fall back
                // to refreshed images.
                console.warn(`[ha-companion] No video for ${this._entityId}: ${e.message}`);
                this._streamFailed = true;
            }
        } finally {
            if (this._cancellable === cancellable) {
                this._cancellable = null;
                this._loading = false;
                if (ended && frames === 0)
                    this._streamFailed = true;
                // Reconnects the stream, or switches to refreshed images.
                if (this._active && this._useStream())
                    this._scheduleNext(STREAM_RETRY_MS);
                else if (this._active)
                    this._refresh();
            }
        }
    }

    _showJpeg(data) {
        try {
            const width = this._indicator.cameraWidth;
            const pixbuf = decodeImage(data, width);
            const height = pixbuf.get_height();

            this._image.content = pixbufToContent(pixbuf);
            this._setImageSize(width, height);
            this._placeholder.visible = false;
        } catch (e) {
            this._showError(e);
        }
    }

    _showError(e) {
        this._placeholder.text = fmt(_('Camera image unavailable: %s'), e.message);
        this._placeholder.visible = true;
    }

    activate(event) {
        if (!isItemInteractive(this))
            return;
        if (!this._indicator.runClick(this._entityId, 'menu'))
            this._indicator.openHistory(this._entityId);
        super.activate(event);
    }
});

const IMAGE_DOMAINS = new Set(['camera', 'image']);

const CONTROL_DOMAINS = new Set([
    'light', 'media_player', 'cover', 'fan', 'climate', 'input_number', 'number',
]);
const FULL_SUBSCRIPTION_LINGER = 60; // s
const USER_CHANGE_GRACE = 1500; // ms during which incoming states don't move the control

/**
 * Rich control shown below an entity of the menu: a slider (brightness,
 * volume, position, speed, number) or buttons (thermostat temperature).
 */
const ControlMenuItem = GObject.registerClass(
class ControlMenuItem extends PopupMenu.PopupBaseMenuItem {
    static supports(entityId) {
        return CONTROL_DOMAINS.has(getDomain(entityId));
    }

    _init(entityId, indicator) {
        super._init({activate: false, style_class: 'ha-companion-control-item'});
        this._entityId = entityId;
        this._indicator = indicator;
        this._domain = getDomain(entityId);
        this._available = false;
        this._sendTimeoutId = 0;
        this._lastUserChange = 0;
        this._syncing = false;

        this._icon = new St.Icon({style_class: 'popup-menu-icon'});
        this.add_child(this._icon);

        if (this._domain === 'climate') {
            const minus = new St.Button({
                style_class: 'icon-button ha-companion-step-button',
                child: new St.Icon({icon_name: 'list-remove-symbolic'}),
                accessible_name: _('Decrease'),
                y_align: Clutter.ActorAlign.CENTER,
            });
            const plus = new St.Button({
                style_class: 'icon-button ha-companion-step-button',
                child: new St.Icon({icon_name: 'list-add-symbolic'}),
                accessible_name: _('Increase'),
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._targetLabel = new St.Label({
                style_class: 'ha-companion-control-value',
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            minus.connect('clicked', () => this._step(-1));
            plus.connect('clicked', () => this._step(1));
            this.add_child(minus);
            this.add_child(this._targetLabel);
            this.add_child(plus);
        } else {
            this._slider = new Slider.Slider(0);
            this._slider.x_expand = true;
            this._slider.accessible_name = getEntityName(entityId, indicator.getEntity(entityId), indicator.overrides);
            this._slider.connect('notify::value', () => {
                if (this._syncing)
                    return;
                this._lastUserChange = Date.now();
                this._updateValueLabel(this._slider.value);
                this._queueSend(300);
            });
            this._slider.connect('drag-end', () => this._queueSend(0));
            this.add_child(this._slider);
            this._valueLabel = new St.Label({
                style_class: 'ha-companion-control-value',
                y_align: Clutter.ActorAlign.CENTER,
            });
            this.add_child(this._valueLabel);
        }

        this.connect('destroy', () => {
            if (this._sendTimeoutId)
                GLib.source_remove(this._sendTimeoutId);
            this._sendTimeoutId = 0;
        });
        this.update();
    }

    get entityId() {
        return this._entityId;
    }

    /** False when the entity offers nothing to control right now. */
    get available() {
        return this._available;
    }

    _entity() {
        return this._indicator.getEntity(this._entityId);
    }

    /** Current value of the control between 0 and 1, or null. */
    _readValue(entity) {
        const a = entity?.attributes ?? {};
        switch (this._domain) {
        case 'light': {
            if (entity?.state !== 'on' || a.brightness === undefined || a.brightness === null)
                return null;
            return a.brightness / 255;
        }
        case 'media_player':
            return typeof a.volume_level === 'number' ? a.volume_level : null;
        case 'cover':
            return typeof a.current_position === 'number' ? a.current_position / 100 : null;
        case 'fan':
            return entity?.state === 'on' && typeof a.percentage === 'number' ? a.percentage / 100 : null;
        case 'input_number':
        case 'number': {
            const value = Number(entity?.state);
            const {min, max} = a;
            if (!Number.isFinite(value) || typeof min !== 'number' || typeof max !== 'number' || max <= min)
                return null;
            return (value - min) / (max - min);
        }
        default:
            return null;
        }
    }

    _numberValue(fraction) {
        const a = this._entity()?.attributes ?? {};
        const step = a.step || 1;
        const raw = a.min + fraction * (a.max - a.min);
        const value = Math.round(raw / step) * step;
        return Number(value.toFixed(6));
    }

    _updateValueLabel(fraction) {
        if (this._domain === 'input_number' || this._domain === 'number') {
            const unit = this._entity()?.attributes?.unit_of_measurement;
            const value = this._numberValue(fraction);
            this._valueLabel.text = unit ? `${value}\u00a0${unit}` : String(value);
        } else {
            this._valueLabel.text = `${Math.round(fraction * 100)}\u202f%`;
        }
    }

    update() {
        const entity = this._entity();
        this._icon.gicon = getEntityIcon(this._entityId, entity, this._indicator.overrides);
        this._icon.visible = this._indicator.showEntityIcon(this._entityId, 'menu');
        this._icon.opacity = 0; // keeps the alignment with the entity above

        const connected = this._indicator.connected && this._indicator.actionsEnabled;
        if (this._domain === 'climate') {
            const target = entity?.attributes?.temperature;
            this._available = connected && typeof target === 'number' && entity.state !== 'off';
            if (this._available && Date.now() - this._lastUserChange > USER_CHANGE_GRACE) {
                this._target = target;
                this._updateTargetLabel();
            }
            return;
        }

        const value = this._readValue(entity);
        this._available = connected && value !== null && entity?.state !== 'unavailable';
        if (value === null || this._slider.dragging ||
            Date.now() - this._lastUserChange < USER_CHANGE_GRACE)
            return;
        this._syncing = true;
        this._slider.value = Math.min(1, Math.max(0, value));
        this._syncing = false;
        this._updateValueLabel(this._slider.value);
    }

    _updateTargetLabel() {
        const unit = this._entity()?.attributes?.temperature_unit ??
            this._indicator.temperatureUnit;
        this._targetLabel.text = fmt(_('Target: %s'),
            `${formatEntityState({state: String(this._target)}, 'sensor.x').state}\u00a0${unit}`);
    }

    _step(direction) {
        const a = this._entity()?.attributes ?? {};
        const step = a.target_temp_step || 0.5;
        const min = a.min_temp ?? 5;
        const max = a.max_temp ?? 35;
        this._target = Math.min(max, Math.max(min,
            Math.round(((this._target ?? a.temperature) + direction * step) / step) * step));
        this._lastUserChange = Date.now();
        this._updateTargetLabel();
        this._queueSend(600);
    }

    _queueSend(delay) {
        if (this._sendTimeoutId)
            GLib.source_remove(this._sendTimeoutId);
        this._sendTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._sendTimeoutId = 0;
            this._send();
            return GLib.SOURCE_REMOVE;
        });
    }

    _send() {
        const id = this._entityId;
        const run = (service, data) => this._indicator.runAction(id,
            {domain: this._domain, service}, data);

        switch (this._domain) {
        case 'climate':
            run('set_temperature', {temperature: this._target});
            return;
        case 'light': {
            const pct = Math.round(this._slider.value * 100);
            if (pct === 0)
                run('turn_off');
            else
                run('turn_on', {brightness_pct: pct});
            return;
        }
        case 'media_player':
            run('volume_set', {volume_level: Number(this._slider.value.toFixed(2))});
            return;
        case 'cover':
            run('set_cover_position', {position: Math.round(this._slider.value * 100)});
            return;
        case 'fan':
            run('set_percentage', {percentage: Math.round(this._slider.value * 100)});
            return;
        default:
            run('set_value', {value: this._numberValue(this._slider.value)});
        }
    }
});

/**
 * What to check when Assist did not do it. Home Assistant answers "Sorry, I
 * couldn't understand that" in some languages even when it understood the
 * sentence but found no device to act on.
 */
function assistHint(code) {
    switch (code) {
    case AssistErrorCode.NO_VALID_TARGETS:
        return _('Home Assistant understood the sentence but found no matching device. Check that the device is exposed to Assist and that its name and area are right. Without a room in the sentence, the area of this computer is used: register it (This Computer section of the preferences) and give it an area in Home Assistant.');
    case AssistErrorCode.NO_INTENT_MATCH:
        return _('The sentence was not recognized. Check the language of the assistant in Home Assistant (Settings, Voice assistants), or try a sentence such as “turn on the kitchen light”.');
    default:
        return '';
    }
}

// Not a menu item, which would be drawn as insensitive: a box in a section.
const AssistBox = GObject.registerClass(
class AssistBox extends St.BoxLayout {
    _init(indicator) {
        super._init({style_class: 'ha-companion-assist-item', x_expand: true});
        if ('orientation' in this)
            this.orientation = Clutter.Orientation.VERTICAL;
        else
            this.vertical = true;
        this._indicator = indicator;

        this._entry = new St.Entry({
            style_class: 'ha-companion-assist-entry',
            hint_text: _('Ask Home Assistant…'),
            can_focus: true,
            x_expand: true,
            primary_icon: new St.Icon({
                icon_name: 'user-available-symbolic',
                style_class: 'popup-menu-icon',
            }),
        });
        this._entry.clutter_text.connect('activate', () => this._ask());
        this.add_child(this._entry);

        this._reply = new St.Label({
            style_class: 'ha-companion-assist-reply',
            visible: false,
            x_expand: true,
        });
        this._reply.clutter_text.line_wrap = true;
        this._reply.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this.add_child(this._reply);

        // Why Home Assistant did not do it, and what to check.
        this._hint = new St.Label({
            style_class: 'ha-companion-assist-hint',
            visible: false,
            x_expand: true,
        });
        this._hint.clutter_text.line_wrap = true;
        this._hint.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this.add_child(this._hint);

        // Sentences already sent, recalled with Up and Down like in a shell.
        this._history = [];
        this._historyIndex = 0;
        this._entry.clutter_text.connect('key-press-event', (_actor, event) => {
            const key = event.get_key_symbol();
            if (key === Clutter.KEY_Up)
                return this._recall(-1);
            if (key === Clutter.KEY_Down)
                return this._recall(1);
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _recall(direction) {
        if (!this._history.length)
            return Clutter.EVENT_PROPAGATE;
        this._historyIndex = Math.min(this._history.length,
            Math.max(0, this._historyIndex + direction));
        this._entry.text = this._history[this._historyIndex] ?? '';
        this._entry.clutter_text.set_cursor_position(-1);
        return Clutter.EVENT_STOP;
    }

    async _ask() {
        const text = this._entry.text.trim();
        if (!text || this._busy)
            return;
        this._busy = true;
        this._history = [...this._history.filter(t => t !== text), text].slice(-20);
        this._historyIndex = this._history.length;
        this._showReply(_('…'), false);
        try {
            const answer = await this._indicator.askAssist(text);
            this._entry.text = '';
            this._showReply(answer.speech || _('Done'), answer.error, assistHint(answer.code));
        } catch (e) {
            this._showReply(fmt(_('Assist is not available: %s'), describeError(e.message)), true);
        } finally {
            this._busy = false;
        }
    }

    _showReply(text, error, hint = '') {
        this._reply.text = text;
        this._reply.visible = true;
        this._hint.text = hint;
        this._hint.visible = hint !== '';
        if (error)
            this._reply.add_style_class_name('ha-companion-assist-error');
        else
            this._reply.remove_style_class_name('ha-companion-assist-error');
    }

    /** Called when the menu closes. */
    reset() {
        this._entry.text = '';
        this._reply.visible = false;
        this._hint.visible = false;
        this._historyIndex = this._history.length;
    }
});

const PanelEntity = GObject.registerClass(
class PanelEntity extends St.Widget {
    _init(entityId, indicator) {
        super._init({layout_manager: new Clutter.BinLayout(), y_expand: true});
        this._entityId = entityId;
        this._indicator = indicator;
        this._lastState = undefined;
        this._effect = null;
        this._frameId = 0;
        this._endId = 0;

        // Background effect, behind the icon and the text.
        this._effectArea = new St.DrawingArea({x_expand: true, y_expand: true, visible: false});
        this._effectArea.connect('repaint', area => this._paintEffect(area));
        this._effectArea.connect('notify::mapped', () => this._syncEffectFrames());
        this.add_child(this._effectArea);

        this._box = new St.BoxLayout({
            style_class: 'ha-companion-panel-entity',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._box);

        this._icon = new St.Icon({style_class: 'system-status-icon'});
        this._label = new St.Label({
            style_class: 'ha-companion-panel-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._box.add_child(this._icon);
        this._box.add_child(this._label);
        this.connect('destroy', () => this.stopEffect());

        // A click runs the action of the entity, if it has one, instead of
        // opening the menu (the button opens it on press).
        this.reactive = true;
        this.connect('button-press-event', (_actor, event) => {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            return this._indicator.runClick(this._entityId, 'panel')
                ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        });
        this.connect('touch-event', (_actor, event) => {
            if (event.type() !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            return this._indicator.runClick(this._entityId, 'panel')
                ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        });
        this.update();
    }

    get entityId() {
        return this._entityId;
    }

    get effect() {
        return this._effect;
    }

    update() {
        const indicator = this._indicator;
        const entity = indicator.getEntity(this._entityId);
        const overrides = indicator.overrides;

        this._icon.visible = indicator.showEntityIcon(this._entityId, 'panel');
        this._icon.gicon = getEntityIcon(this._entityId, entity, overrides);

        const formatted = indicator.formatState(this._entityId, 'panel');
        this._label.text = applyTemplate(indicator.panelFormat, {
            ...formatted,
            name: getEntityName(this._entityId, entity, overrides),
        });
        this._label.visible = this._label.text !== '' &&
            indicator.showEntityText(this._entityId, 'panel');
        applyColors(indicator, this._entityId, 'panel', this._icon, [this._label]);

        // Room around the content for the background of the effect.
        if (rulesHaveEffect(indicator.rulesOf(this._entityId)))
            this._box.add_style_class_name('ha-companion-panel-entity-effect');
        else
            this._box.remove_style_class_name('ha-companion-panel-entity-effect');

        const state = entity?.state;
        if (state !== undefined && this._lastState !== undefined && state !== this._lastState)
            this.playEffect();
        if (state !== undefined)
            this._lastState = state;
    }

    /**
     * Plays a background effect: by default the one of the rules met now
     * that the value changed.
     */
    playEffect(effect = ruleEffect(this._indicator.rulesOf(this._entityId),
        id => this._indicator.getEntity(id), new Set([this._entityId]))) {
        if (!effect)
            return;
        this.stopEffect();
        this._effect = effect;
        this._effectStart = GLib.get_monotonic_time();
        this._effectArea.show();
        this._effectArea.queue_repaint();
        this._syncEffectFrames();
        if (effect.duration > 0) {
            this._endId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, effect.duration, () => {
                this._endId = 0;
                this.stopEffect();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    /**
     * Animates the effect only while it is on screen: not behind the lock
     * screen, a fullscreen window, or while the entity is hidden.
     */
    _syncEffectFrames() {
        const animate = Boolean(this._effect) && this._effect.type !== 'static' &&
            this._effectArea.mapped;
        if (animate && !this._frameId) {
            this._effectArea.queue_repaint();
            this._frameId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
                this._effectArea.queue_repaint();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!animate && this._frameId) {
            GLib.source_remove(this._frameId);
            this._frameId = 0;
        }
    }

    stopEffect() {
        if (this._frameId)
            GLib.source_remove(this._frameId);
        if (this._endId)
            GLib.source_remove(this._endId);
        this._frameId = this._endId = 0;
        this._effect = null;
        this._effectArea?.hide();
    }

    _paintEffect(area) {
        if (!this._effect)
            return;
        const cr = area.get_context();
        const [width, height] = area.get_surface_size();
        const inset = Math.min(3, Math.floor(height / 6));
        cr.translate(0, inset);
        paintEffect(cr, Cairo, width, height - 2 * inset, this._effect,
            (GLib.get_monotonic_time() - this._effectStart) / 1000000);
        cr.$dispose();
    }
});

// =========================================================================
// Card of an entity
// =========================================================================

/** Top of a card: the entity, its state and a close button. */
const CardHeaderItem = GObject.registerClass(
class CardHeaderItem extends PopupMenu.PopupBaseMenuItem {
    _init(entityId, indicator, onClose) {
        super._init({activate: false, hover: false, can_focus: false, style_class: 'ha-companion-card-header'});
        this._entityId = entityId;
        this._indicator = indicator;
        this._icon = new St.Icon({style_class: 'popup-menu-icon'});
        this.add_child(this._icon);
        const box = new St.BoxLayout({vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._nameLabel = new St.Label({style_class: 'ha-companion-card-title'});
        this._stateLabel = new St.Label({style_class: 'ha-companion-entity-subtitle'});
        box.add_child(this._nameLabel);
        box.add_child(this._stateLabel);
        this.add_child(box);
        const close = new St.Button({
            style_class: 'icon-button',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 16}),
            accessible_name: _('Close'),
            y_align: Clutter.ActorAlign.CENTER,
            can_focus: true,
        });
        close.connect('clicked', onClose);
        this.add_child(close);
        this.update();
    }

    update() {
        const indicator = this._indicator;
        const entity = indicator.getEntity(this._entityId);
        this._icon.gicon = getEntityIcon(this._entityId, entity, indicator.overrides);
        this._nameLabel.text = getEntityName(this._entityId, entity, indicator.overrides);
        const value = indicator.formatState(this._entityId, 'menu').value;
        this._stateLabel.text = entity?.last_changed
            ? `${value} · ${formatRelativeTime(entity.last_changed)}` : value;
        applyColors(indicator, this._entityId, 'menu', this._icon, [this._nameLabel]);
    }
});

/** History graph of an entity, in a card. */
const CardGraphItem = GObject.registerClass(
class CardGraphItem extends PopupMenu.PopupBaseMenuItem {
    _init(entityId, hours, indicator) {
        super._init({activate: false, hover: false, can_focus: false, style_class: 'ha-companion-card-graph-item'});
        if ('orientation' in this)
            this.orientation = Clutter.Orientation.VERTICAL;
        else
            this.vertical = true;
        this._ornamentIcon?.hide();
        this._entityId = entityId;
        this._hours = hours;
        this._indicator = indicator;
        this._history = null;
        this._label = new St.Label({style_class: 'ha-companion-entity-subtitle', x_expand: true});
        this.add_child(this._label);
        this._area = new St.DrawingArea({style_class: 'ha-companion-card-graph', x_expand: true});
        this._area.connect('repaint', area => this._paint(area));
        this.add_child(this._area);
        this.connect('destroy', () => {
            this._destroyed = true;
        });
        this.update();
        this._load();
    }

    update() {
        const entity = this._indicator.getEntity(this._entityId);
        this._label.text = fmt(_('%s · last %d h'),
            getEntityName(this._entityId, entity, this._indicator.overrides), this._hours);
    }

    async _load() {
        try {
            const {result, start} = await this._indicator.loadHistory(this._entityId, this._hours);
            if (this._destroyed)
                return;
            const end = Date.now() / 1000;
            const binary = !isNumericEntity(this._entityId, this._indicator.getEntity(this._entityId));
            const points = parseHistory(result, this._entityId, {binary});
            if (points.length)
                points.push({t: end, v: points[points.length - 1].v});
            this._history = points.length >= 2 ? {points, start, end} : null;
            if (!this._history)
                this._label.text = `${this._label.text} · ${_('no history')}`;
            this._area.queue_repaint();
        } catch (e) {
            console.warn(`[ha-companion] Could not load the history: ${e.message}`);
        }
    }

    _paint(area) {
        if (!this._history)
            return;
        const cr = area.get_context();
        const [width, height] = area.get_surface_size();
        const color = area.get_theme_node().get_foreground_color();
        const {points, start, end} = this._history;
        paintSparkline(cr, width, height, points, start, end,
            [color.red / 255, color.green / 255, color.blue / 255]);
        cr.$dispose();
    }
});

/** State and attributes of an entity, in a card. */
const CardAttributesItem = GObject.registerClass(
class CardAttributesItem extends PopupMenu.PopupBaseMenuItem {
    _init(entityId, indicator) {
        super._init({activate: false, hover: false, can_focus: false});
        if ('orientation' in this)
            this.orientation = Clutter.Orientation.VERTICAL;
        else
            this.vertical = true;
        this._ornamentIcon?.hide();
        this._entityId = entityId;
        this._indicator = indicator;
        this._box = new St.BoxLayout({vertical: true, x_expand: true});
        this.add_child(this._box);
        this.update();
    }

    update() {
        this._box.destroy_all_children();
        const entity = this._indicator.getEntity(this._entityId);
        const hidden = new Set(['friendly_name', 'icon', 'entity_picture', 'supported_features',
            'attribution', 'access_token', 'unit_of_measurement', 'device_class', 'state_class']);
        const rows = [[_('State'), this._indicator.formatState(this._entityId, 'menu').value]];
        for (const [key, value] of Object.entries(entity?.attributes ?? {})) {
            if (hidden.has(key) || value === null || typeof value === 'object')
                continue;
            rows.push([key.replace(/_/g, ' '), String(value)]);
            if (rows.length >= 10)
                break;
        }
        for (const [key, value] of rows) {
            const line = new St.BoxLayout({style_class: 'ha-companion-card-attribute'});
            line.add_child(new St.Label({text: key, x_expand: true, style_class: 'ha-companion-entity-subtitle'}));
            line.add_child(new St.Label({text: value, style_class: 'ha-companion-entity-value'}));
            this._box.add_child(line);
        }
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
    _init({extension, settings, client, notifier, getConnectionInfo}) {
        super._init(0.5, extension.metadata.name, false);
        this.add_style_class_name('ha-companion-indicator');

        this._extension = extension;
        this._settings = settings;
        this._client = client;
        this._getConnectionInfo = getConnectionInfo;
        this._notifier = notifier;

        this._panelItems = new Map();
        this._menuItems = new Map();
        this._allItems = new Map();
        this._pendingIds = new Set();
        this._pendingFull = false;
        this._updateIdleId = 0;
        this._panelSeparators = [];
        this._groupHeaders = [];
        // State of each rule ("<entity>#<index>"), and the end of the
        // display time of the rules that show their entity for a while.
        this._ruleMet = new Map();
        this._showUntil = new Map();
        this._expiryTimeouts = new Map();
        this._rulesReady = false;
        this._card = null;
        this._cardItems = new Map();
        this._cardManager = new PopupMenu.PopupMenuManager(this);
        this._statusTimerId = 0;
        this._showPanelIcon = true;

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

        // Rebuilt once for the settings that change together: an imported
        // file, a renamed entity.
        this._settingsIds = APPEARANCE_KEYS.map(key =>
            settings.connect(`changed::${key}`, () => {
                // For the list of the menu alone, the "all entities"
                // submenus stay open (favorite stars).
                this._rebuildAll ||= key !== 'menu-entities';
                if (this._rebuildIdleId)
                    return;
                this._rebuildIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    this._rebuildIdleId = 0;
                    const all = this._rebuildAll;
                    this._rebuildAll = false;
                    this._loadSettings();
                    this._clearExpiryTimeouts();
                    if (all) {
                        this._rebuild();
                    } else {
                        this._rebuildEntitiesSection();
                        this._applyVisibility();
                        if (this.menu.isOpen)
                            this._setCamerasActive(true);
                    }
                    return GLib.SOURCE_REMOVE;
                });
            }));

        // "Try" button of the preferences: "<entity id>|<time>[|<rule index>[|sound]]".
        // "sound" plays only the sound of the rule.
        this._settingsIds.push(settings.connect('changed::effect-preview', () => {
            const [id, , index, what] = settings.get_string('effect-preview').split('|');
            const rule = index !== undefined ? this.rulesOf(id)[Number(index)] : null;
            if (what === 'sound') {
                if (rule?.sound)
                    this.playSound(rule.sound, id);
                return;
            }
            if (!rule) {
                this._panelItems.get(id)?.forEach(item => item.playEffect());
                return;
            }
            const effect = effectOf(rule);
            if (effect)
                this._panelItems.get(id)?.forEach(item => item.playEffect(effect));
            if (rule.card !== undefined)
                this.openCard(id, {auto: true, seconds: rule.card || 10});
            if (rule.sound)
                this.playSound(rule.sound, id);
        }));

        this._clientIds = [
            client.connect('state-changed', () => this._onStateChanged()),
            client.connect('entities-changed', (_c, ids) => this._queueUpdate(ids)),
            client.connect('notifications-changed', (_c, event) => this._onNotificationsChanged(event)),
            client.connect('areas-changed', () => {
                if (this._settings.get_string('menu-group-by') === 'area')
                    this._rebuild();
                else
                    this._queueUpdate(null); // display precisions
            }),
        ];

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this.closeCard();
                this._refreshAll();
                this._loadHistory();
                // Effects shown until the menu is opened.
                for (const items of this._panelItems.values()) {
                    items.filter(item => item.effect?.duration === 0)
                        .forEach(item => item.stopEffect());
                }
            }
            this._setCamerasActive(open);
            if (!open)
                this._assistItem.reset();
            this._setStatusTimer(open);
            this._updateFullSubscription(open);
        });

    }

    /**
     * "All entities" needs every entity of Home Assistant: follow them all
     * while the menu is open, and for a minute after it closes (opened
     * again soon, often).
     */
    _updateFullSubscription(open) {
        if (this._fullSubscriptionTimeoutId)
            GLib.source_remove(this._fullSubscriptionTimeoutId);
        this._fullSubscriptionTimeoutId = 0;
        const showAll = this._settings.get_boolean('show-all-entities');
        if (open && showAll) {
            this._client.fullSubscription = true;
        } else if (!showAll) {
            this._client.fullSubscription = false;
        } else if (this._client.fullSubscription) {
            this._fullSubscriptionTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
                FULL_SUBSCRIPTION_LINGER, () => {
                    this._fullSubscriptionTimeoutId = 0;
                    this._client.fullSubscription = false;
                    return GLib.SOURCE_REMOVE;
                });
        }
    }

    // --- Helpers used by the items -------------------------------------

    getEntity(entityId) {
        return this._client.entities.get(entityId);
    }

    get overrides() {
        return this._overrides;
    }

    /**
     * Decimal places of an entity: the setting of the extension, otherwise
     * the display precision set in Home Assistant, otherwise as sent.
     */
    decimalsFor(entityId) {
        if (this._decimals >= 0)
            return this._decimals;
        return this._client.precisions.get(entityId) ?? -1;
    }

    get panelFormat() {
        return this._panelFormat;
    }

    /**
     * Whether the icon of an entity is shown in the top bar ('panel') or in
     * the menu ('menu'): its own setting, else the global one.
     */
    /** The rules of an entity. */
    rulesOf(entityId) {
        let rules = this._rules.get(entityId);
        if (!rules) {
            rules = getRules(this._overrides[entityId], entityId);
            this._rules.set(entityId, rules);
        }
        return rules;
    }

    /** Colors of an entity in the top bar ('panel') or the menu ('menu'). */
    entityColors(entityId, place) {
        return ruleColors(this.rulesOf(entityId), place, id => this.getEntity(id));
    }

    /**
     * The state of an entity as displayed in a place, with the text of its
     * rules.
     *
     * @returns {{state: string, unit: string, value: string}}
     */
    formatState(entityId, place) {
        const entity = this.getEntity(entityId);
        const formatted = formatEntityState(entity, entityId,
            {decimals: this.decimalsFor(entityId)});
        if (!entity)
            return formatted;
        const text = ruleText(this.rulesOf(entityId), place, id => this.getEntity(id));
        if (text === null)
            return formatted;
        const value = applyTemplate(text, formatted);
        return {state: value, unit: '', value};
    }

    /**
     * What is shown for an entity in the top bar ('panel') or the menu
     * ('menu'): its own setting, else the icon depends on the global one.
     *
     * @returns {{icon: boolean, text: boolean}}
     */
    entityDisplay(entityId, place) {
        const override = this._overrides[entityId];
        const display = override?.[place === 'panel' ? 'panelDisplay' : 'menuDisplay'];
        if (display === 'icon')
            return {icon: true, text: false};
        if (display === 'text')
            return {icon: false, text: true};
        if (display === 'both')
            return {icon: true, text: true};
        // Older setting: icon shown or hidden.
        const own = override?.[place === 'panel' ? 'panelIcon' : 'menuIcon'];
        const icon = own === 'show' || (own !== 'hide' &&
            (place === 'panel' ? this._showEntityIcons : this._showMenuEntityIcons));
        return {icon, text: true};
    }

    showEntityIcon(entityId, place) {
        return this.entityDisplay(entityId, place).icon;
    }

    showEntityText(entityId, place) {
        return this.entityDisplay(entityId, place).text;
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

    /** 'stream' or 'snapshot', for an entity or by default. */
    cameraModeOf(entityId) {
        const mode = this._overrides[entityId]?.cameraMode;
        return mode === 'stream' || mode === 'snapshot' ? mode : this._cameraMode;
    }

    get cameraMode() {
        return this._cameraMode;
    }

    openStream(path, cancellable) {
        return this._client.openStream(path, cancellable);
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

    isFavorite(entityId) {
        return this._settings.get_strv('menu-entities').includes(entityId);
    }

    toggleFavorite(entityId) {
        const ids = this._settings.get_strv('menu-entities');
        this._settings.set_strv('menu-entities', ids.includes(entityId)
            ? ids.filter(id => id !== entityId)
            : [...ids, entityId]);
    }

    /**
     * Whether an entity is shown in a place: always, or while one of its
     * rules shows it.
     *
     * @param {string} entityId
     * @param {string} place 'panel' or 'menu'
     */
    isVisible(entityId, place = 'panel') {
        if (!shownByRules(this._overrides[entityId], entityId))
            return true;
        const now = GLib.get_monotonic_time();
        return this.rulesOf(entityId).some((rule, index) => {
            if (!appliesIn(rule, 'show', place))
                return false;
            if (rule.show > 0)
                return (this._showUntil.get(`${entityId}#${index}`) ?? 0) > now;
            return !hasChangedCondition(rule) && isRuleMet(rule, id => this.getEntity(id));
        });
    }

    /** Shows an entity for the display time of one of its rules. */
    _startShowing(key, seconds) {
        this._showUntil.set(key, GLib.get_monotonic_time() + seconds * 1000000);
        if (this._expiryTimeouts.has(key))
            GLib.source_remove(this._expiryTimeouts.get(key));
        // Hide it when its display time is over.
        this._expiryTimeouts.set(key, GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            seconds * 1000 + 10, () => {
                this._expiryTimeouts.delete(key);
                this._applyVisibility();
                return GLib.SOURCE_REMOVE;
            }));
    }

    _clearExpiryTimeouts() {
        this._expiryTimeouts.forEach(id => GLib.source_remove(id));
        this._expiryTimeouts.clear();
    }

    get temperatureUnit() {
        return this._client.config?.unit_system?.temperature ?? '°C';
    }

    runAction(entityId, action, data = {}) {
        this._client.callService(action.domain, action.service, entityId, data)
            .catch(e => {
                console.warn(`[ha-companion] ${action.domain}.${action.service} failed for ${entityId}: ${e.message}`);
                Main.notifyError(this._extension.metadata.name,
                    fmt(_('Could not run the action on %s: %s'),
                        getEntityName(entityId, this.getEntity(entityId), this._overrides),
                        describeError(e.message)));
                this._queueUpdate([entityId]);
            });
    }

    /**
     * Runs the click action of an entity in a place ('panel' or 'menu').
     *
     * @returns {boolean} false when the default behavior applies
     */
    runClick(entityId, place) {
        const click = resolveClick(getClickAction(this._overrides[entityId], place), entityId);
        switch (click.kind) {
        case 'none':
            return true;
        case 'card':
            if (this._card?.entityId === entityId) {
                this.closeCard();
                return true;
            }
            if (place === 'menu')
                this.menu.close();
            this.openCard(entityId);
            return true;
        case 'open':
            this._openUrl(click.url);
            return true;
        case 'call':
            this._client.callService(click.domain, click.service, click.entityId, click.data)
                .catch(e => {
                    console.warn(`[ha-companion] ${click.domain}.${click.service} failed: ${e.message}`);
                    Main.notifyError(this._extension.metadata.name,
                        fmt(_('The click action failed: %s'), describeError(e.message)));
                });
            return true;
        default:
            return false;
        }
    }

    /**
     * Whether a click on an entity in a place does something: false when
     * its click action is "Nothing" (or incomplete).
     */
    hasClickAction(entityId, place) {
        return resolveClick(getClickAction(this._overrides[entityId], place),
            entityId).kind !== 'none';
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
        this._showMenuEntityIcons = s.get_boolean('show-menu-entity-icons');
        this._showLastChanged = s.get_boolean('menu-show-last-changed');
        this._actionsEnabled = s.get_boolean('enable-actions');
        this._cameraRefreshInterval = s.get_int('camera-refresh-interval');
        this._cameraMode = s.get_string('camera-mode');
        this._cameraWidth = s.get_int('camera-width');
        this._rules = new Map();
        this._ruleEntities = new Set(getRuleEntities(this._overrides, cardEntities));
        this._ruleMet.clear();
        this._showUntil.clear();
    }

    _buildMenu() {
        // Assist first, to type right away.
        this._assistSection = new PopupMenu.PopupMenuSection();
        this._assistItem = new AssistBox(this);
        this._assistSection.box.add_child(this._assistItem);
        this.menu.addMenuItem(this._assistSection);

        this._notificationsSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._notificationsSection);

        this._entitiesSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._entitiesSeparator);

        this._entitiesSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._entitiesSection);

        this._allSeparator = new PopupMenu.PopupSeparatorMenuItem(_('All entities'));
        this.menu.addMenuItem(this._allSeparator);
        this._allSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._allSection);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Connection status, at the bottom with the other actions.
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

        this._openItem = this.menu.addAction(_('Open Home Assistant'),
            () => this._openUrl('/'), 'web-browser-symbolic');
        this._reconnectItem = this.menu.addAction(_('Reconnect'),
            () => this._client.reconnect(), 'view-refresh-symbolic');
        this.menu.addAction(_('Settings'),
            () => this._extension.openPreferences(), 'preferences-system-symbolic');
    }

    _updateAssist() {
        const shown = this._settings.get_boolean('show-assist') && this._client.isConnected;
        this._assistSection.actor.visible = shown;
    }

    /** Sends a sentence to Assist, continuing the recent conversation. */
    askAssist(text) {
        this._conversation ??= new Conversation({
            send: command => this._client.sendCommand(command),
            stream: (command, onEvent) => this._client.streamCommand(command, onEvent),
            pipelineId: () => this._settings.get_string('assist-pipeline'),
            appDeviceId: () => this._registeredDeviceId(),
        });
        return this._conversation.ask(text);
    }

    /** The device_id of the registration of the computer, if registered. */
    _registeredDeviceId() {
        if (!this._settings.get_boolean('mobile-app-enabled'))
            return null;
        try {
            return JSON.parse(this._settings.get_string('mobile-app-registration'))?.device_id ?? null;
        } catch {
            return null;
        }
    }

    _rebuild() {
        this._updateAssist();
        this._rebuildPanel();
        this._rebuildNotifications();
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
        this._showPanelIcon = this._settings.get_boolean('show-panel-icon') || ids.length === 0;
        this._box.add_child(this._haIcon);
        this._badge = new St.Label({
            style_class: 'ha-companion-badge',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._box.add_child(this._badge);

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

        const richControls = this._settings.get_boolean('show-rich-controls');
        const register = (entityId, item) => {
            this._menuItems.set(entityId, [...this._menuItems.get(entityId) ?? [], item]);
            this._entitiesSection.addMenuItem(item);
        };
        const addItem = entityId => {
            const item = IMAGE_DOMAINS.has(getDomain(entityId))
                ? new CameraMenuItem(entityId, this)
                : new EntityMenuItem(entityId, this);
            register(entityId, item);
            if (richControls && ControlMenuItem.supports(entityId))
                register(entityId, new ControlMenuItem(entityId, this));
            return item;
        };

        const grouping = this._settings.get_string('menu-group-by');
        if (grouping === 'none') {
            ids.forEach(id => addItem(id));
            return;
        }

        const other = _('Other');
        const groupName = id => grouping === 'area'
            ? this._client.areas.get(id) ?? other
            : getDomainName(getDomain(id));
        const groups = new Map();
        for (const id of ids) {
            const name = groupName(id);
            groups.set(name, [...groups.get(name) ?? [], id]);
        }
        // Areas sorted by name, entities without area last.
        let entries = [...groups];
        if (grouping === 'area') {
            entries = entries.sort(([a], [b]) =>
                (a === other) - (b === other) || a.localeCompare(b));
        }
        const showHeaders = groups.size > 1;
        this._entitiesSeparator.visible = !showHeaders;
        for (const [name, groupIds] of entries) {
            let header = null;
            if (showHeaders) {
                header = new PopupMenu.PopupSeparatorMenuItem(name);
                header.add_style_class_name('ha-companion-domain-header');
                this._entitiesSection.addMenuItem(header);
            }
            const items = groupIds.map(id => addItem(id));
            if (header)
                this._groupHeaders.push({header, items});
        }
    }

    _rebuildAllSection() {
        for (const id of this._populateIds?.values() ?? [])
            GLib.source_remove(id);
        this._populateIds?.clear();
        this._allSection.removeAll();
        this._allItems.clear();
        this._allDomainsKey = '';

        const enabled = this._settings.get_boolean('show-all-entities');
        this._allSeparator.visible = enabled;
        this._allSection.actor.visible = enabled;
        if (!enabled) {
            this._client.fullSubscription = false;
            return;
        }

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
            this._clearDomain(sub);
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
        this._clearDomain(sub, {placeholder: false});
        const ids = [...this._client.entities.keys()]
            .filter(id => getDomain(id) === domain)
            .sort((a, b) => getEntityName(a, this.getEntity(a), this._overrides)
                .localeCompare(getEntityName(b, this.getEntity(b), this._overrides)));
        // A few at a time: hundreds of rows built at once freeze the shell.
        this._populateIds ??= new Map();
        let next = 0;
        const addSome = () => {
            for (const id of ids.slice(next, next + POPULATE_CHUNK)) {
                const item = new EntityMenuItem(id, this, {favoriteButton: true});
                this._allItems.set(id, [...this._allItems.get(id) ?? [], item]);
                sub.menu.addMenuItem(item);
            }
            next += POPULATE_CHUNK;
            return next < ids.length;
        };
        if (!addSome())
            return;
        this._populateIds.set(sub, GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (addSome())
                return GLib.SOURCE_CONTINUE;
            this._populateIds.delete(sub);
            return GLib.SOURCE_REMOVE;
        }));
    }

    _clearDomain(sub, {placeholder = true} = {}) {
        const populateId = this._populateIds?.get(sub);
        if (populateId) {
            GLib.source_remove(populateId);
            this._populateIds.delete(sub);
        }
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
        // A submenu only opens when it has items: keep one until populated.
        if (placeholder) {
            sub.menu.addMenuItem(new PopupMenu.PopupMenuItem(_('Loading…'),
                {reactive: false, can_focus: false}));
        }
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
            // No notification for what changed while disconnected.
            this._rulesReady = false;
            this._refreshAll();
            return;
        }
        for (const id of ids) {
            for (const map of [this._panelItems, this._menuItems, this._allItems, this._cardItems])
                map.get(id)?.forEach(item => item.update());
        }
        if ([...ids].some(id => this._ruleEntities.has(id) ||
            this._panelItems.has(id) || this._menuItems.has(id)))
            this._applyVisibility(ids);
    }

    /**
     * Runs the rules, then shows or hides the entities shown by rules, the
     * domain headers and the separators that depend on them.
     *
     * @param {Set<string>} [changed] entities whose value just changed
     */
    _applyVisibility(changed = null) {
        this._checkRules(changed);
        for (const [place, map] of [['panel', this._panelItems], ['menu', this._menuItems]]) {
            for (const [id, items] of map) {
                const visible = this.isVisible(id, place);
                items.forEach(item => (item.visible = visible && (item.available ?? true)));
            }
        }

        for (const {header, items} of this._groupHeaders)
            header.visible = items.some(item => item.visible);
        this._entitiesSeparator.visible = this._groupHeaders.length === 0 ||
            !this._groupHeaders.some(g => g.header.visible);

        let anyBefore = false;
        for (const {separator, item} of this._panelSeparators) {
            if (separator)
                separator.visible = item.visible && anyBefore;
            anyBefore ||= item.visible;
        }
    }

    /**
     * Runs the actions of the rules that just became met: display time,
     * notification, card, effect. A rule with a "changed" condition runs
     * them on each change.
     *
     * @param {Set<string>} [changed] entities whose value just changed
     */
    _checkRules(changed) {
        if (!this._client.isConnected || this._client.entities.size === 0)
            return;
        const get = id => this.getEntity(id);
        const ids = new Set([...this._panelItems.keys(), ...this._menuItems.keys()]);
        let sound = null;
        for (const id of ids) {
            this.rulesOf(id).forEach((rule, index) => {
                const key = `${id}#${index}`;
                const onChange = hasChangedCondition(rule);
                const met = isRuleMet(rule, get, changed);
                const previous = this._ruleMet.get(key);
                if (!onChange)
                    this._ruleMet.set(key, met);
                const fired = onChange ? met : met && previous === false;
                // The display time also starts when first met.
                if (rule.show > 0 && (fired || (met && previous === undefined && !onChange)))
                    this._startShowing(key, rule.show);
                if (!fired || !this._rulesReady)
                    return;
                if (rule.notify)
                    this._notifyRule(id, rule);
                // One sound at a time: the first rule wins.
                if (rule.sound && !sound)
                    sound = {id, sound: rule.sound};
                if (rule.card !== undefined)
                    this.openCard(id, {auto: true, seconds: rule.card});
                // A change of the entity itself plays its effect already.
                const effect = effectOf(rule);
                if (effect && !changed?.has(id))
                    this._panelItems.get(id)?.forEach(item => item.playEffect(effect));
            });
        }
        if (sound)
            this.playSound(sound.sound, sound.id);
        this._rulesReady = true;
    }

    /**
     * Plays a sound of the sound theme or a sound file.
     *
     * @param {string} sound see lib/sounds.js
     * @param {string} entityId entity whose rule plays it
     */
    playSound(sound, entityId) {
        try {
            const player = global.display.get_sound_player();
            const description = getEntityName(entityId, this.getEntity(entityId), this._overrides);
            if (isSoundFile(sound))
                player.play_from_file(Gio.File.new_for_path(soundPath(sound)), description, null);
            else
                player.play_from_theme(sound, description, null);
        } catch (e) {
            console.warn(`[ha-companion] cannot play the sound ${sound}: ${e.message}`);
        }
    }

    // --- Home Assistant notifications -------------------------------------

    _onNotificationsChanged(event) {
        this._rebuildNotifications();
        if (event.type !== 'added' || !this._settings.get_boolean('relay-notifications'))
            return;
        for (const id of event.ids) {
            const notification = this._client.notifications.get(id);
            if (notification)
                this._notify(notification.title || 'Home Assistant', notification.message ?? '');
        }
    }

    _rebuildNotifications() {
        this._notificationsSection.removeAll();
        const enabled = this._settings.get_boolean('relay-notifications');
        const notifications = enabled
            ? [...this._client.notifications.values()]
                .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
            : [];

        if (this._badge) {
            this._badge.text = String(notifications.length);
            this._badge.visible = notifications.length > 0;
        }
        if (notifications.length === 0)
            return;

        this._notificationsSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(
            fmt(_('Notifications (%d)'), notifications.length)));

        for (const notification of notifications.slice(0, 5)) {
            const item = new PopupMenu.PopupBaseMenuItem({style_class: 'ha-companion-notification-item'});
            item.add_child(new St.Icon({
                icon_name: 'preferences-system-notifications-symbolic',
                style_class: 'popup-menu-icon',
                y_align: Clutter.ActorAlign.START,
            }));
            const box = new St.BoxLayout({vertical: true, x_expand: true});
            if (notification.title) {
                box.add_child(new St.Label({
                    text: notification.title,
                    style_class: 'ha-companion-notification-title',
                }));
            }
            const message = String(notification.message ?? '').replace(/\s+/g, ' ');
            const body = new St.Label({
                text: message.length > 160 ? `${message.slice(0, 159)}…` : message,
                style_class: 'ha-companion-notification-body',
            });
            body.clutter_text.line_wrap = true;
            box.add_child(body);
            item.add_child(box);

            const dismiss = new St.Button({
                style_class: 'icon-button',
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 16}),
                accessible_name: _('Dismiss'),
                y_align: Clutter.ActorAlign.START,
            });
            dismiss.connect('clicked', () => this._dismissNotification(notification.notification_id));
            item.add_child(dismiss);
            item.connect('activate', () => this._openUrl('/'));
            this._notificationsSection.addMenuItem(item);
        }

        if (notifications.length > 1) {
            const clearItem = new PopupMenu.PopupMenuItem(_('Dismiss all notifications'));
            clearItem.connect('activate', () => {
                this._client.callService('persistent_notification', 'dismiss_all', undefined)
                    .catch(e => console.warn(`[ha-companion] dismiss_all failed: ${e.message}`));
            });
            this._notificationsSection.addMenuItem(clearItem);
        }
    }

    _dismissNotification(id) {
        this._client.callService('persistent_notification', 'dismiss', undefined,
            {notification_id: id})
            .catch(e => console.warn(`[ha-companion] dismiss failed: ${e.message}`));
    }

    _notify(title, body) {
        this._notifier.notify(title, body, () => this._openUrl('/'));
    }

    _setStatusTimer(enabled) {
        if (this._statusTimerId)
            GLib.source_remove(this._statusTimerId);
        this._statusTimerId = 0;
        if (!enabled)
            return;
        // Refreshes the reconnection countdown while the menu is open.
        this._statusTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (this._client.state !== ConnectionState.CONNECTED)
                this._updateStatus();
            return GLib.SOURCE_CONTINUE;
        });
    }

    /** Notification of a rule: the states of the entities of its conditions. */
    _notifyRule(entityId, rule) {
        const name = getEntityName(entityId, this.getEntity(entityId), this._overrides);
        const ids = ruleEntities(rule);
        const reasons = (ids.length ? ids : [entityId]).map(id => fmt(_('%s: %s'),
            getEntityName(id, this.getEntity(id), this._overrides),
            this.formatState(id, 'menu').value));
        this._notify(name, reasons.join('\n'));
    }

    // --- Card ------------------------------------------------------------------

    /**
     * Opens the card of an entity under the entity in the top bar, or
     * under the indicator.
     *
     * @param {string} entityId
     * @param {object} [options]
     * @param {boolean} [options.auto] opened by a rule: no keyboard grab, it
     *   closes by itself or with its close button
     * @param {number} [options.seconds] closes after that time, 0 never
     */
    openCard(entityId, {auto = false, seconds = 0} = {}) {
        if (Main.sessionMode.isLocked || this.menu.isOpen)
            return;
        // Opened by a rule while open: only the time is updated.
        if (auto && this._card?.entityId === entityId) {
            this._setCardTimeout(seconds);
            return;
        }
        this.closeCard();

        const source = this._panelItems.get(entityId)?.find(item => item.visible && item.mapped) ??
            this;
        const menu = new PopupMenu.PopupMenu(source, 0.5, St.Side.TOP);
        menu.actor.add_style_class_name('ha-companion-card');
        Main.uiGroup.add_child(menu.actor);
        menu.actor.hide();

        const card = getCard(this._overrides[entityId], entityId, this.getEntity(entityId));
        menu.box.style = `width: ${card.width}px;`;
        this._cardItems = new Map();
        const register = (id, item) => {
            this._cardItems.set(id, [...this._cardItems.get(id) ?? [], item]);
            menu.addMenuItem(item);
            return item;
        };

        register(entityId, new CardHeaderItem(entityId, this, () => this.closeCard()));
        const cameras = [];
        const richControls = this._settings.get_boolean('show-rich-controls');
        for (const block of card.blocks) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            switch (block.type) {
            case 'camera':
                cameras.push(register(block.entity,
                    new CameraMenuItem(block.entity, this, {width: card.width - 32})));
                break;
            case 'graph':
                register(block.entity, new CardGraphItem(block.entity, block.hours, this));
                break;
            case 'attributes':
                register(block.entity, new CardAttributesItem(block.entity, this));
                break;
            case 'entities':
                for (const id of block.entities) {
                    register(id, new EntityMenuItem(id, this, {inCard: true}));
                    if (richControls && ControlMenuItem.supports(id))
                        register(id, new ControlMenuItem(id, this));
                }
                break;
            }
        }

        this._card = {entityId, menu, auto, timeoutId: 0};
        if (!auto)
            this._cardManager.addMenu(menu);
        menu.connect('open-state-changed', (_m, open) => {
            if (!open && this._card?.menu === menu) {
                // After the closing animation.
                GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    if (this._card?.menu === menu)
                        this.closeCard();
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
        menu.open(BoxPointer.PopupAnimation.FULL);
        cameras.forEach(item => item.setActive(true));
        this._setCardTimeout(seconds);
    }

    _setCardTimeout(seconds) {
        if (!this._card)
            return;
        if (this._card.timeoutId)
            GLib.source_remove(this._card.timeoutId);
        this._card.timeoutId = 0;
        if (seconds > 0) {
            this._card.timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
                this._card.timeoutId = 0;
                this.closeCard();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    closeCard() {
        const card = this._card;
        if (!card)
            return;
        this._card = null;
        this._cardItems = new Map();
        if (card.timeoutId)
            GLib.source_remove(card.timeoutId);
        if (!card.auto)
            this._cardManager.removeMenu(card.menu);
        card.menu.destroy();
    }

    /** The history of an entity for the graph of a card. */
    async loadHistory(entityId, hours) {
        const result = await this._client.fetchHistory([entityId], hours);
        return {result, start: Date.now() / 1000 - hours * 3600};
    }

    _setCamerasActive(active) {
        for (const items of this._menuItems.values()) {
            for (const item of items) {
                if (item instanceof CameraMenuItem)
                    item.setActive(active);
            }
        }
    }

    /** Loads the history graphs of the numeric sensors of the menu. */
    async _loadHistory() {
        const hours = this._settings.get_int('menu-history-hours');
        const items = [...this._menuItems.entries()].flatMap(([id, list]) =>
            list.filter(item => item.setHistory).map(item => [id, item]));
        if (hours <= 0) {
            items.forEach(([, item]) => item.setHistory(null));
            return;
        }
        const ids = [...new Set(items.map(([id]) => id)
            .filter(id => isNumericEntity(id, this.getEntity(id))))];
        if (ids.length === 0 || !this._client.isConnected)
            return;
        // At most every five minutes: the current value is added to it.
        const key = `${hours}|${ids.join(',')}`;
        const now = Date.now();
        if (this._historyCache?.key === key && now - this._historyCache.time < 300000) {
            this._applyHistory(items, this._historyCache);
            return;
        }
        try {
            const result = await this._client.fetchHistory(ids, hours);
            if (this._destroyed)
                return;
            // Only the points of the graphs are kept, not the whole answer.
            const points = Object.fromEntries(ids.map(id => [id, parseHistory(result, id)]));
            this._historyCache = {key, time: now, points, start: now / 1000 - hours * 3600};
            // The menu may have been rebuilt meanwhile.
            this._applyHistory([...this._menuItems.entries()].flatMap(([id, list]) =>
                list.filter(item => item.setHistory).map(item => [id, item])),
            this._historyCache);
        } catch (e) {
            console.warn(`[ha-companion] Could not load the history: ${e.message}`);
        }
    }

    _applyHistory(items, {points: cached, start}) {
        const end = Date.now() / 1000;
        for (const [id, item] of items) {
            const points = [...cached[id] ?? []];
            // The current value lasts until now.
            const value = Number(this.getEntity(id)?.state);
            if (points.length && Number.isFinite(value))
                points.push({t: end, v: value});
            item.setHistory(points, start, end);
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
        this._updateAssist();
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
            subtitle = `${subtitle}\n${describeError(this._client.lastError)}`;
        const retryAt = this._client.nextRetryAt;
        if (retryAt) {
            const seconds = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
            subtitle = `${subtitle}\n${fmt(_('Retrying in %d s'), seconds)}`;
        }

        this._statusLabel.text = title;
        this._statusSubtitle.text = subtitle;
        this._statusIcon.icon_name = icon;

        const connected = state === ConnectionState.CONNECTED;
        // Always show the icon while disconnected, so the state is visible.
        this._haIcon.visible = this._showPanelIcon || !connected;
        // The values are the last ones known: dimmed while disconnected,
        // in the menu as in the top bar.
        if (connected) {
            this.remove_style_class_name('ha-companion-offline');
            this.menu.box.remove_style_class_name('ha-companion-menu-offline');
        } else {
            this.add_style_class_name('ha-companion-offline');
            this.menu.box.add_style_class_name('ha-companion-menu-offline');
        }

        this._openItem.setSensitive(Boolean(info.url));
    }

    /** Opens a path of the Home Assistant frontend ("/lovelace/0") or a URL. */
    _openUrl(path) {
        let url = path;
        if (!/^[a-z][a-z0-9+.-]*:/i.test(path)) {
            const base = this._client.baseUrl || this._getConnectionInfo().url;
            if (!base)
                return;
            url = `${base.replace(/\/+$/, '')}${path}`;
        }
        try {
            Gio.AppInfo.launch_default_for_uri(url,
                global.create_app_launch_context(0, -1));
        } catch (e) {
            console.warn(`[ha-companion] Cannot open ${url}: ${e.message}`);
        }
    }

    _onDestroy() {
        this._destroyed = true;
        if (this._rebuildIdleId)
            GLib.source_remove(this._rebuildIdleId);
        this._rebuildIdleId = 0;
        for (const id of this._populateIds?.values() ?? [])
            GLib.source_remove(id);
        this._populateIds?.clear();
        if (this._fullSubscriptionTimeoutId)
            GLib.source_remove(this._fullSubscriptionTimeoutId);
        this._fullSubscriptionTimeoutId = 0;
        this._client.fullSubscription = false;
        if (this._updateIdleId)
            GLib.source_remove(this._updateIdleId);
        this._updateIdleId = 0;
        this._setStatusTimer(false);
        this._clearExpiryTimeouts();
        this.closeCard();
        this._settingsIds.forEach(id => this._settings.disconnect(id));
        this._settingsIds = [];
        this._clientIds.forEach(id => this._client.disconnect(id));
        this._clientIds = [];
        if (!this._haIconDestroyed)
            this._haIcon.destroy();
        // PanelMenu.Button destroys the menu and the panel container.
        super._onDestroy();
    }
});
