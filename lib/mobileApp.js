// SPDX-License-Identifier: GPL-2.0-or-later
//
// Registers the computer in Home Assistant like the mobile app does, so that
// it gets its own notify.mobile_app_<name> action (notifications with
// buttons, received through the WebSocket push channel) and can report
// sensors through its webhook.
//
// https://developers.home-assistant.io/docs/api/native-app-integration

import GLib from 'gi://GLib';

export const APP_ID = 'gnome_ha_companion';

/** Slug of a name, as Home Assistant builds entity and action names. */
export function slugify(text) {
    return String(text ?? '')
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'unknown';
}

/** The notify action of a registered device. */
export function notifyServiceName(deviceName) {
    return `notify.mobile_app_${slugify(deviceName)}`;
}

/**
 * Webhook messages that Home Assistant always answers with JSON. Home
 * Assistant answers an unknown webhook with 200 and no body (never 410):
 * for these messages, no body means the device was deleted.
 */
const JSON_ANSWERS = new Set(['get_config', 'register_sensor', 'update_registration',
    'update_sensor_states']);

/** Whether a webhook answer means that Home Assistant no longer knows the device. */
export function isRegistrationGone(type, {status, data}) {
    if (status === 404 || status === 410)
        return true;
    return status === 200 && JSON_ANSWERS.has(type) &&
        (data === null || data === undefined || data === '');
}

/** The body of the update_registration webhook message. */
export function updateRegistrationData({deviceName, appVersion, osVersion}) {
    return {
        app_version: String(appVersion),
        device_name: deviceName,
        manufacturer: 'GNOME',
        model: 'GNOME Shell',
        os_version: osVersion,
        app_data: {push_websocket_channel: true},
    };
}

/** The body of the registration request. */
export function registrationBody({deviceId, deviceName, appVersion, osVersion}) {
    return {
        device_id: deviceId,
        app_id: APP_ID,
        app_name: 'GNOME Home Assistant Companion',
        app_version: String(appVersion),
        device_name: deviceName,
        manufacturer: 'GNOME',
        model: 'GNOME Shell',
        os_name: 'Linux',
        os_version: osVersion,
        supports_encryption: false,
        app_data: {push_websocket_channel: true},
    };
}

/**
 * The buttons of a notification sent to notify.mobile_app_<name>: its
 * data.actions, each {action, title, uri?}.
 *
 * @returns {{action: string, title: string, uri: string|null}[]}
 */
export function notificationActions(notification) {
    const actions = notification?.data?.actions;
    if (!Array.isArray(actions))
        return [];
    return actions
        .filter(a => a && typeof a.action === 'string' && a.action !== '')
        .slice(0, 3)
        .map(a => ({
            action: a.action,
            title: String(a.title ?? a.action),
            uri: typeof a.uri === 'string' && a.uri !== '' ? a.uri : null,
        }));
}

export class MobileApp {
    /**
     * @param {object} params
     * @param {import('./haClient.js').HAClient} params.client
     * @param {Gio.Settings} params.settings
     * @param {object} params.notifier {notify(title, body, onActivated, {actions, tag}), remove(tag)}
     * @param {function(string)} params.openUrl opens a URL or a path of Home Assistant
     * @param {string} params.appVersion
     */
    constructor({client, settings, notifier, openUrl, appVersion}) {
        this._client = client;
        this._settings = settings;
        this._notifier = notifier;
        this._openUrl = openUrl;
        this._appVersion = appVersion;
        this._registering = null;
        // Called with the new registration when the computer was registered
        // again (e.g. after the device was deleted in Home Assistant).
        this._registeredCallbacks = [];
        this._stateId = client.connect('state-changed', () => this._sync());
        this._settingsIds = ['mobile-app-enabled', 'mobile-app-device-name'].map(key =>
            settings.connect(`changed::${key}`, () => this._sync()));
        this._sync();
    }

    get enabled() {
        return this._settings.get_boolean('mobile-app-enabled');
    }

    get deviceName() {
        return this._settings.get_string('mobile-app-device-name').trim() || GLib.get_host_name();
    }

    get registration() {
        try {
            const value = JSON.parse(this._settings.get_string('mobile-app-registration'));
            return value?.webhook_id ? value : null;
        } catch {
            return null;
        }
    }

    /** Calls `callback(registration)` each time the computer is registered again. */
    onRegistered(callback) {
        this._registeredCallbacks.push(callback);
    }

    _sync() {
        if (!this.enabled || !this._client.isConnected) {
            this._client.unsubscribe('mobile-app-push');
            return;
        }
        // get_config checks that Home Assistant still knows the device, and
        // registers it again otherwise, before the push channel opens.
        this.webhook('get_config', {})
            .then(() => this._subscribePush(this.registration))
            .catch(e => console.warn(`[ha-companion] Mobile app registration failed: ${e.message}`));
    }

    /**
     * Registers the computer once; the registration is kept in the
     * settings. A new name is sent with update_registration, which keeps
     * the device, its area and its entities in Home Assistant.
     */
    ensureRegistered() {
        const current = this.registration;
        if (current && current.device_name === this.deviceName)
            return Promise.resolve(current);
        this._registering ??= (current ? this._rename(current) : this._register(null)).finally(() => {
            this._registering = null;
        });
        return this._registering;
    }

    _osVersion() {
        return GLib.get_os_info('PRETTY_NAME') ?? 'Linux';
    }

    async _rename(current) {
        const response = await this._client.requestJson('POST', `/api/webhook/${encodeURIComponent(current.webhook_id)}`, {
            type: 'update_registration',
            data: updateRegistrationData({
                deviceName: this.deviceName,
                appVersion: this._appVersion,
                osVersion: this._osVersion(),
            }),
        }, {auth: false});
        if (isRegistrationGone('update_registration', response))
            return this._register(current);
        if (response.status >= 400)
            throw new Error(`HTTP ${response.status}`);
        const registration = {...current, device_name: this.deviceName};
        this._settings.set_string('mobile-app-registration', JSON.stringify(registration));
        return registration;
    }

    async _register(previous) {
        const deviceId = previous?.device_id ?? GLib.uuid_string_random();
        const body = registrationBody({
            deviceId,
            deviceName: this.deviceName,
            appVersion: this._appVersion,
            osVersion: this._osVersion(),
        });
        const {status, data} = await this._client.requestJson('POST',
            '/api/mobile_app/registrations', body);
        if (status !== 200 && status !== 201 || !data?.webhook_id)
            throw new Error(`HTTP ${status}`);
        const registration = {
            webhook_id: data.webhook_id,
            device_id: deviceId,
            device_name: this.deviceName,
        };
        this._settings.set_string('mobile-app-registration', JSON.stringify(registration));
        if (previous) {
            console.log('[ha-companion] Registered again in Home Assistant');
            for (const callback of this._registeredCallbacks) {
                try {
                    callback(registration);
                } catch (e) {
                    logError(e, '[ha-companion] registration callback');
                }
            }
            if (this._client.isConnected)
                this._subscribePush(registration);
        }
        return registration;
    }

    /**
     * Sends a webhook message (register_sensor, update_sensor_states,
     * fire_event…). Registers again, with the same device_id, when Home
     * Assistant no longer knows the device (deleted in Home Assistant).
     */
    async webhook(type, data) {
        let registration = await this.ensureRegistered();
        let response = await this._client.requestJson('POST',
            `/api/webhook/${encodeURIComponent(registration.webhook_id)}`, {type, data}, {auth: false});
        if (isRegistrationGone(type, response)) {
            registration = await this._reregister(registration);
            response = await this._client.requestJson('POST',
                `/api/webhook/${encodeURIComponent(registration.webhook_id)}`, {type, data}, {auth: false});
        }
        if (response.status >= 400)
            throw new Error(`HTTP ${response.status}`);
        return response.data;
    }

    _reregister(previous) {
        this._registering ??= this._register(previous).finally(() => {
            this._registering = null;
        });
        return this._registering;
    }

    _subscribePush(registration) {
        if (!registration)
            return;
        this._client.subscribe('mobile-app-push', {
            type: 'mobile_app/push_notification_channel',
            webhook_id: registration.webhook_id,
            support_confirm: true,
        }, event => this._onPush(registration, event));
    }

    _onPush(registration, event) {
        if (event.confirm_id) {
            this._client.sendCommand({
                type: 'mobile_app/push_notification_confirm',
                webhook_id: registration.webhook_id,
                confirm_id: event.confirm_id,
            }).catch(() => {});
        }
        const tag = event.data?.tag ?? null;
        if (event.message === 'clear_notification') {
            if (tag)
                this._notifier.remove(tag);
            return;
        }
        const actions = notificationActions(event).map(action => ({
            label: action.title,
            callback: () => this._onAction(action, event),
        }));
        const url = event.data?.url ?? event.data?.clickAction ?? null;
        this._notifier.notify(event.title || 'Home Assistant', event.message ?? '',
            url ? () => this._openUrl(url) : null, {actions, tag});
    }

    _onAction(action, event) {
        if (action.uri) {
            this._openUrl(action.uri);
            return;
        }
        const eventData = {action: action.action};
        if (event.data?.tag)
            eventData.tag = event.data.tag;
        this.webhook('fire_event', {
            event_type: 'mobile_app_notification_action',
            event_data: eventData,
        }).catch(e => console.warn(`[ha-companion] Notification action failed: ${e.message}`));
    }

    destroy() {
        this._client.unsubscribe('mobile-app-push');
        this._client.disconnect(this._stateId);
        this._settingsIds.forEach(id => this._settings.disconnect(id));
        this._settingsIds = [];
    }
}
