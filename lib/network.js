// SPDX-License-Identifier: GPL-2.0-or-later
//
// Detects the Wi-Fi network(s) the computer is connected to through
// NetworkManager (libnm), and picks the Home Assistant URL to use, the same
// way the official Android companion app does: internal URL on a home
// network, external URL everywhere else.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';

let _nmPromise = null;

/** Loads libnm lazily; resolves to null when it is not installed. */
function loadNM() {
    if (!_nmPromise) {
        _nmPromise = import('gi://NM')
            .then(module => module.default)
            .catch(e => {
                console.warn(`[ha-companion] libnm unavailable: ${e.message}`);
                return null;
            });
    }
    return _nmPromise;
}

function ssidToString(NM, bytes) {
    if (!bytes)
        return null;
    const data = bytes.get_data();
    if (!data || data.length === 0)
        return null;
    return NM.utils_ssid_to_utf8(data);
}

/**
 * Disconnects a signal handler. NM.Device has its own disconnect() method,
 * which disconnects the device from the network (exposed since libnm 1.54),
 * so GObject's one must be called explicitly.
 */
function disconnectSignal(object, id) {
    GObject.signal_handler_disconnect(object, id);
}

export const NetworkMonitor = GObject.registerClass({
    Signals: {
        'changed': {},
    },
}, class NetworkMonitor extends GObject.Object {
    constructor() {
        super();
        this._NM = null;
        this._client = null;
        this._clientSignals = [];
        this._deviceSignals = new Map();
        this._networkMonitorId = 0;
        this._debounceId = 0;
        this._destroyed = false;

        this._available = false;
        this._ssids = [];
        this._wired = false;
    }

    /** True when NetworkManager could be queried. */
    get available() {
        return this._available;
    }

    /** SSIDs of the active Wi-Fi connections. */
    get ssids() {
        return this._ssids;
    }

    /** True when an Ethernet connection is active. */
    get wired() {
        return this._wired;
    }

    async init() {
        const NM = await loadNM();
        if (this._destroyed || !NM)
            return;

        let client;
        try {
            client = await new Promise((resolve, reject) => {
                NM.Client.new_async(null, (_o, res) => {
                    try {
                        resolve(NM.Client.new_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
        } catch (e) {
            console.warn(`[ha-companion] Cannot reach NetworkManager: ${e.message}`);
            return;
        }
        if (this._destroyed)
            return;

        this._NM = NM;
        this._client = client;
        this._clientSignals = [
            client.connect('notify::active-connections', () => this._queueUpdate()),
            client.connect('notify::primary-connection', () => this._queueUpdate()),
            client.connect('device-added', () => this._queueUpdate()),
            client.connect('device-removed', () => this._queueUpdate()),
        ];
        this._networkMonitorId = Gio.NetworkMonitor.get_default()
            .connect('network-changed', () => this._queueUpdate());

        this._update();
    }

    destroy() {
        this._destroyed = true;
        if (this._debounceId)
            GLib.source_remove(this._debounceId);
        this._debounceId = 0;

        if (this._networkMonitorId)
            Gio.NetworkMonitor.get_default().disconnect(this._networkMonitorId);
        this._networkMonitorId = 0;

        for (const [device, id] of this._deviceSignals)
            disconnectSignal(device, id);
        this._deviceSignals.clear();

        if (this._client) {
            for (const id of this._clientSignals)
                disconnectSignal(this._client, id);
        }
        this._clientSignals = [];
        this._client = null;
    }

    _queueUpdate() {
        if (this._debounceId)
            return;
        this._debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._debounceId = 0;
            this._update();
            return GLib.SOURCE_REMOVE;
        });
    }

    _trackWifiDevices() {
        const NM = this._NM;
        const devices = this._client.get_devices() ?? [];
        const current = new Set(devices.filter(d => d instanceof NM.DeviceWifi));

        for (const [device, id] of this._deviceSignals) {
            if (!current.has(device)) {
                disconnectSignal(device, id);
                this._deviceSignals.delete(device);
            }
        }
        for (const device of current) {
            if (!this._deviceSignals.has(device)) {
                this._deviceSignals.set(device, device.connect(
                    'notify::active-access-point', () => this._queueUpdate()));
            }
        }
        return [...current];
    }

    _update() {
        if (!this._client)
            return;
        const NM = this._NM;

        const ssids = new Set();
        let wired = false;

        for (const ac of this._client.get_active_connections() ?? []) {
            if (ac.get_state() !== NM.ActiveConnectionState.ACTIVATED)
                continue;
            const type = ac.get_connection_type();
            if (type === '802-11-wireless') {
                const ssid = ssidToString(NM,
                    ac.get_connection()?.get_setting_wireless()?.get_ssid());
                if (ssid)
                    ssids.add(ssid);
            } else if (type === '802-3-ethernet') {
                wired = true;
            }
        }

        for (const device of this._trackWifiDevices()) {
            const ssid = ssidToString(NM, device.get_active_access_point()?.get_ssid());
            if (ssid)
                ssids.add(ssid);
        }

        const sorted = [...ssids].sort();
        const changed = !this._available || wired !== this._wired ||
            JSON.stringify(sorted) !== JSON.stringify(this._ssids);

        this._available = true;
        this._ssids = sorted;
        this._wired = wired;

        if (changed)
            this.emit('changed');
    }
});

export const UrlLocation = Object.freeze({
    INTERNAL: 'internal',
    EXTERNAL: 'external',
    NONE: 'none',
});

function homeSsidsOf(config) {
    return (config.homeSsids ?? []).map(s => s.trim()).filter(Boolean);
}

function isAtHome(config, network) {
    return Boolean(network.available && (
        network.ssids.some(ssid => homeSsidsOf(config).includes(ssid)) ||
        (config.wiredIsHome && network.wired)));
}

/**
 * Whether an invalid certificate may be accepted for the internal URL: only
 * where that URL is meant to be used, that is at home, when the internal
 * URL is forced, or when no home network is set (nothing tells home from
 * elsewhere). Not when the internal URL is only used away from home for
 * lack of an external one.
 *
 * @param {object} config see resolveUrl()
 * @param {object} network see resolveUrl()
 * @returns {boolean}
 */
export function insecureTlsOk(config, network) {
    return isAtHome(config, network) || config.mode === 'internal' ||
        (homeSsidsOf(config).length === 0 && !config.wiredIsHome);
}

/**
 * Picks the URL to use.
 *
 * @param {object} config
 * @param {string} config.mode 'auto', 'internal' or 'external'
 * @param {string} config.internalUrl
 * @param {string} config.externalUrl
 * @param {string[]} config.homeSsids
 * @param {boolean} config.wiredIsHome
 * @param {{available: boolean, ssids: string[], wired: boolean}} network
 * @returns {{url: string, location: string, atHome: boolean, insecureOk: boolean}}
 *   insecureOk: whether an invalid certificate may be accepted for that URL
 */
export function resolveUrl(config, network) {
    const internalUrl = (config.internalUrl ?? '').trim();
    const externalUrl = (config.externalUrl ?? '').trim();
    const atHome = isAtHome(config, network);
    const insecureOk = insecureTlsOk(config, network);

    const internal = {url: internalUrl, location: UrlLocation.INTERNAL, atHome, insecureOk};
    const external = {url: externalUrl, location: UrlLocation.EXTERNAL, atHome, insecureOk: false};
    const none = {url: '', location: UrlLocation.NONE, atHome, insecureOk: false};

    switch (config.mode) {
    case 'internal':
        return internalUrl ? internal : externalUrl ? external : none;
    case 'external':
        return externalUrl ? external : internalUrl ? internal : none;
    default:
        if (atHome && internalUrl)
            return internal;
        // Like the Android app: without an external URL, fall back to the
        // internal one.
        return externalUrl ? external : internalUrl ? internal : none;
    }
}
