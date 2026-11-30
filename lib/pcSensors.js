// SPDX-License-Identifier: GPL-2.0-or-later
//
// Sensors of the computer sent to Home Assistant through the webhook of the
// mobile app registration: screen locked, user active, battery, suspended.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

/** Minutes without input after which the user is no longer active. */
export const IDLE_MINUTES = 5;

export const SENSORS = Object.freeze([
    {unique_id: 'screen_locked', name: 'Screen locked', type: 'binary_sensor',
        icon: 'mdi:monitor-lock'},
    {unique_id: 'user_active', name: 'User active', type: 'binary_sensor',
        device_class: 'occupancy', icon: 'mdi:account'},
    {unique_id: 'suspended', name: 'Suspended', type: 'binary_sensor',
        icon: 'mdi:power-sleep'},
    {unique_id: 'battery_level', name: 'Battery level', type: 'sensor',
        device_class: 'battery', unit_of_measurement: '%', state_class: 'measurement',
        icon: 'mdi:battery', entity_category: 'diagnostic'},
    {unique_id: 'battery_state', name: 'Battery state', type: 'sensor',
        icon: 'mdi:battery-charging', entity_category: 'diagnostic'},
]);

/** UPower device states. */
const BATTERY_STATES = ['unknown', 'charging', 'discharging', 'empty', 'full',
    'pending_charge', 'pending_discharge'];

export function batteryStateName(state) {
    return BATTERY_STATES[state] ?? 'unknown';
}

/** State sent for a sensor: binary sensors send booleans. */
export function sensorState(definition, value) {
    return definition.type === 'binary_sensor' ? Boolean(value) : value;
}

/** Data of the register_sensor webhook. */
export function registerSensorData(definition, value) {
    const data = {
        unique_id: definition.unique_id,
        name: definition.name,
        type: definition.type,
        icon: definition.icon,
        state: sensorState(definition, value),
    };
    for (const key of ['device_class', 'unit_of_measurement', 'state_class', 'entity_category']) {
        if (definition[key])
            data[key] = definition[key];
    }
    return data;
}

/** Data of the update_sensor_states webhook. */
export function updateSensorData(values) {
    return Object.entries(values).map(([id, value]) => {
        const definition = SENSORS.find(d => d.unique_id === id);
        return {
            unique_id: id,
            type: definition.type,
            icon: definition.icon,
            state: sensorState(definition, value),
        };
    });
}

const UPOWER_XML = `<node><interface name="org.freedesktop.UPower.Device">
  <property name="Percentage" type="d" access="read"/>
  <property name="State" type="u" access="read"/>
  <property name="IsPresent" type="b" access="read"/>
  <property name="Type" type="u" access="read"/>
</interface></node>`;
const UPowerProxy = Gio.DBusProxy.makeProxyWrapper(UPOWER_XML);

export class PcSensors {
    /**
     * @param {object} params
     * @param {import('./mobileApp.js').MobileApp} params.mobileApp
     * @param {import('./haClient.js').HAClient} params.client
     * @param {Gio.Settings} params.settings
     * @param {object} params.screenShield Main.screenShield (locked, locked-changed)
     * @param {object} params.idleMonitor Meta.IdleMonitor of the core
     */
    constructor({mobileApp, client, settings, screenShield, idleMonitor}) {
        this._mobileApp = mobileApp;
        this._client = client;
        this._settings = settings;
        this._screenShield = screenShield;
        this._idleMonitor = idleMonitor;
        this._values = {};
        this._dirty = new Set();
        this._registered = false;
        this._flushId = 0;
        this._signals = [];

        this._values.screen_locked = Boolean(screenShield?.locked);
        this._values.user_active = !this._values.screen_locked;
        this._values.suspended = false;

        if (screenShield) {
            this._signals.push([screenShield, screenShield.connect('locked-changed',
                () => this.setLocked(screenShield.locked))]);
        }
        this._idle = false;
        if (idleMonitor) {
            this._idleWatch = idleMonitor.add_idle_watch(IDLE_MINUTES * 60 * 1000, () => {
                this._idle = true;
                this._set('user_active', false);
                this._activeWatch = idleMonitor.add_user_active_watch(() => {
                    this._activeWatch = 0;
                    this._idle = false;
                    this._set('user_active', !this._values.screen_locked);
                });
            });
        }

        // Without a system bus (containers), only the other sensors work.
        try {
            this._watchBattery();
            this._watchSleep();
        } catch (e) {
            console.warn(`[ha-companion] No battery or sleep sensors: ${e.message}`);
        }

        this._signals.push([client, client.connect('state-changed', () => this._sync())]);
        for (const key of ['mobile-app-enabled', 'mobile-app-sensors']) {
            this._signals.push([settings, settings.connect(`changed::${key}`, () => {
                this._registered = false;
                this._sync();
            })]);
        }
        this._sync();
    }

    /** Called when the screen is locked or unlocked. */
    setLocked(locked) {
        this._set('screen_locked', Boolean(locked));
        this._set('user_active', !locked && !this._idle);
    }

    get enabled() {
        return this._settings.get_boolean('mobile-app-enabled') &&
            this._settings.get_boolean('mobile-app-sensors');
    }

    get values() {
        return {...this._values};
    }

    _watchBattery() {
        new UPowerProxy(Gio.DBus.system, 'org.freedesktop.UPower',
            '/org/freedesktop/UPower/devices/DisplayDevice', (proxy, error) => {
                if (error || this._destroyed)
                    return;
                this._battery = proxy;
                const read = () => {
                    // Type 2 is a battery; desktops have none.
                    if (!proxy.IsPresent || proxy.Type !== 2)
                        return;
                    this._set('battery_level', Math.round(proxy.Percentage));
                    this._set('battery_state', batteryStateName(proxy.State));
                };
                this._batteryId = proxy.connect('g-properties-changed', read);
                read();
            }, null, Gio.DBusProxyFlags.NONE);
    }

    _watchSleep() {
        this._sleepId = Gio.DBus.system.signal_subscribe('org.freedesktop.login1',
            'org.freedesktop.login1.Manager', 'PrepareForSleep', '/org/freedesktop/login1',
            null, Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => {
                const [sleeping] = params.deepUnpack();
                this._set('suspended', sleeping);
                // Before sleeping, send right away; after, once reconnected.
                if (sleeping)
                    this._flush();
            });
    }

    _set(id, value) {
        if (this._values[id] === value)
            return;
        this._values[id] = value;
        this._dirty.add(id);
        if (!this._flushId) {
            this._flushId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                this._flushId = 0;
                this._flush();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    /** Registers the sensors once connected, then sends all the values. */
    async _sync() {
        if (!this.enabled || !this._client.isConnected)
            return;
        try {
            if (!this._registered) {
                for (const definition of SENSORS) {
                    if (this._values[definition.unique_id] === undefined)
                        continue;
                    // eslint-disable-next-line no-await-in-loop
                    await this._mobileApp.webhook('register_sensor',
                        registerSensorData(definition, this._values[definition.unique_id]));
                }
                this._registered = true;
            }
            Object.keys(this._values).forEach(id => this._dirty.add(id));
            await this._flush();
        } catch (e) {
            console.warn(`[ha-companion] Sensors not sent: ${e.message}`);
        }
    }

    async _flush() {
        if (!this.enabled || !this._client.isConnected || this._dirty.size === 0)
            return;
        if (!this._registered) {
            await this._sync();
            return;
        }
        const values = {};
        for (const id of this._dirty) {
            if (this._values[id] !== undefined)
                values[id] = this._values[id];
        }
        this._dirty.clear();
        try {
            await this._mobileApp.webhook('update_sensor_states', updateSensorData(values));
        } catch (e) {
            // Sent again after the next reconnection.
            Object.keys(values).forEach(id => this._dirty.add(id));
            console.warn(`[ha-companion] Sensors not sent: ${e.message}`);
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._flushId)
            GLib.source_remove(this._flushId);
        this._flushId = 0;
        for (const [object, id] of this._signals)
            object.disconnect(id);
        this._signals = [];
        if (this._idleMonitor) {
            if (this._idleWatch)
                this._idleMonitor.remove_watch(this._idleWatch);
            if (this._activeWatch)
                this._idleMonitor.remove_watch(this._activeWatch);
        }
        if (this._battery && this._batteryId)
            this._battery.disconnect(this._batteryId);
        this._battery = null;
        if (this._sleepId)
            Gio.DBus.system.signal_unsubscribe(this._sleepId);
        this._sleepId = 0;
    }
}
