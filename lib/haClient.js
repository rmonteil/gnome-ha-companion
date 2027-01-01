// SPDX-License-Identifier: GPL-2.0-or-later
//
// Minimal Home Assistant WebSocket API client.
// https://developers.home-assistant.io/docs/api/websocket
//
// This module only depends on GLib/Gio/Soup so it can be used both by the
// extension (gnome-shell process) and by the preferences window.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Soup from 'gi://Soup?version=3.0';

import {historyCommand} from './history.js';

export const ConnectionState = Object.freeze({
    NOT_CONFIGURED: 'not-configured',
    DISCONNECTED: 'disconnected',
    CONNECTING: 'connecting',
    AUTHENTICATING: 'authenticating',
    CONNECTED: 'connected',
    AUTH_FAILED: 'auth-failed',
    INVALID_URL: 'invalid-url',
    ERROR: 'error',
});

const CONNECT_TIMEOUT = 15; // seconds
const COMMAND_TIMEOUT = 20; // seconds
// Commands answered by events, like an Assist pipeline run: an LLM agent
// calling tools can take a while.
const STREAM_TIMEOUT = 90; // seconds
const HEARTBEAT_INTERVAL = 30; // seconds
const REQUEST_TIMEOUT = 30; // seconds, for an HTTP request
const MAX_PAYLOAD_SIZE = 64 * 1024 * 1024; // bytes, for one WebSocket message
const HEARTBEAT_TIMEOUT = 10; // seconds
const MIN_RECONNECT_DELAY = 2; // seconds

const decoder = new TextDecoder();

const REGISTRY_EVENTS = ['area_registry_updated', 'device_registry_updated', 'entity_registry_updated'];
// Registry events come in bursts (e.g. an integration reloading).
const REGISTRY_RELOAD_DELAY = 1000; // ms

/**
 * Turns a Home Assistant base URL (http[s]://host:port[/path]) into the URL
 * of its WebSocket endpoint. Returns null if the URL is not usable.
 *
 * @param {string} baseUrl
 * @returns {string|null}
 */
export function toWebSocketUrl(baseUrl) {
    let url = (baseUrl ?? '').trim();
    if (!url)
        return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url))
        url = `http://${url}`;

    let uri;
    try {
        uri = GLib.Uri.parse(url, GLib.UriFlags.NONE);
    } catch {
        return null;
    }
    const scheme = uri.get_scheme().toLowerCase();
    let wsScheme;
    if (scheme === 'http' || scheme === 'ws')
        wsScheme = 'ws';
    else if (scheme === 'https' || scheme === 'wss')
        wsScheme = 'wss';
    else
        return null;
    if (!uri.get_host())
        return null;

    const path = uri.get_path().replace(/\/+$/, '');
    const wsUri = GLib.Uri.build(GLib.UriFlags.NONE, wsScheme, null,
        uri.get_host(), uri.get_port(), `${path}/api/websocket`, null, null);
    return wsUri.to_string();
}

/**
 * Normalises a base URL so it can be opened in a browser.
 *
 * @param {string} baseUrl
 * @returns {string}
 */
export function normalizeBaseUrl(baseUrl) {
    let url = (baseUrl ?? '').trim().replace(/\/+$/, '');
    if (url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url))
        url = `http://${url}`;
    return url;
}

/**
 * Applies a `subscribe_entities` compressed update to an entity map.
 * See home-assistant-js-websocket (lib/entities.ts) for the format.
 *
 * @param {Map<string, object>} entities
 * @param {object} update
 * @returns {string[]} ids of the entities that changed
 */
export function applyEntitiesUpdate(entities, update) {
    const changed = [];

    if (update.a) {
        for (const [entityId, s] of Object.entries(update.a)) {
            const lastChanged = new Date(s.lc * 1000).toISOString();
            entities.set(entityId, {
                entity_id: entityId,
                state: s.s,
                attributes: s.a ?? {},
                last_changed: lastChanged,
                last_updated: s.lu ? new Date(s.lu * 1000).toISOString() : lastChanged,
            });
            changed.push(entityId);
        }
    }

    if (update.r) {
        for (const entityId of update.r) {
            if (entities.delete(entityId))
                changed.push(entityId);
        }
    }

    if (update.c) {
        for (const [entityId, diff] of Object.entries(update.c)) {
            const old = entities.get(entityId);
            if (!old)
                continue;
            const entity = {...old, attributes: {...old.attributes}};

            const plus = diff['+'];
            if (plus) {
                if ('s' in plus)
                    entity.state = plus.s;
                if (plus.lc) {
                    entity.last_changed = new Date(plus.lc * 1000).toISOString();
                    entity.last_updated = entity.last_changed;
                }
                if (plus.lu)
                    entity.last_updated = new Date(plus.lu * 1000).toISOString();
                if (plus.a)
                    Object.assign(entity.attributes, plus.a);
            }

            const minus = diff['-'];
            if (minus?.a) {
                for (const key of minus.a)
                    delete entity.attributes[key];
            }

            entities.set(entityId, entity);
            changed.push(entityId);
        }
    }

    return changed;
}

/**
 * Keeps the access token for the server it was meant for: it is removed
 * when the request is redirected to another server.
 *
 * @param {Soup.Message} message
 */
function dropTokenOnRedirect(message) {
    const origin = uri => `${uri.get_scheme()}://${uri.get_host()}:${uri.get_port()}`;
    const first = origin(message.get_uri());
    message.connect('restarted', () => {
        if (origin(message.get_uri()) !== first)
            message.request_headers.remove('Authorization');
    });
}

export const HAClient = GObject.registerClass({
    Signals: {
        // Emitted with the new ConnectionState value.
        'state-changed': {param_types: [GObject.TYPE_STRING]},
        // Emitted with an array of changed entity ids, or null when the whole
        // entity map was replaced.
        'entities-changed': {param_types: [GObject.TYPE_JSOBJECT]},
        // Emitted with {type: 'current'|'added'|'updated'|'removed', ids}
        // when Home Assistant persistent notifications change.
        'notifications-changed': {param_types: [GObject.TYPE_JSOBJECT]},
        // Emitted when the area of the entities is known or changed.
        'areas-changed': {},
        // Emitted with the old and the new id when an entity id is renamed
        // in Home Assistant.
        'entity-renamed': {param_types: [GObject.TYPE_STRING, GObject.TYPE_STRING]},
    },
}, class HAClient extends GObject.Object {
    /**
     * @param {object} [params]
     * @param {boolean} [params.autoReconnect] reconnect automatically
     * @param {boolean} [params.subscribe] subscribe to entity updates
     */
    constructor(params = {}) {
        super();
        this._autoReconnect = params.autoReconnect ?? true;
        this._subscribe = params.subscribe ?? true;

        // Camera streams keep a connection each.
        this._session = new Soup.Session({max_conns: 20, max_conns_per_host: 10});
        this._session.set_user_agent('gnome-ha-companion');

        this._baseUrl = '';
        this._token = '';
        this._allowInsecure = false;
        this._entityFilter = null;
        this._fullSubscription = false;
        // The filter of the current subscription (undefined: none).
        this._subscribedFilter = undefined;
        // Replace the entities on the first event of a new subscription,
        // instead of clearing them first (no flicker of the top bar).
        this._replaceEntities = false;
        this._maxReconnectDelay = 60;

        this._state = ConnectionState.NOT_CONFIGURED;
        this._lastError = '';
        this._config = null;
        this._entities = new Map();

        this._connection = null;
        this._connectionSignals = [];
        this._cancellable = null;
        this._generation = 0;
        this._nextId = 1;
        this._pending = new Map();
        this._subscriptionId = 0;
        this._entityEventHandlerId = 0;

        this._connectTimeoutId = 0;
        this._reconnectTimeoutId = 0;
        this._heartbeatId = 0;
        this._reconnectDelay = MIN_RECONNECT_DELAY;
        this._nextRetryAt = 0;

        this._notifications = new Map();
        this._notificationSubscriptionId = 0;
        // Other subscriptions, renewed after each reconnection: key -> {message, callback, id}
        this._subscriptions = new Map();
        // Commands answered by events: id -> {onEvent, reject}
        this._streams = new Map();
        this._areas = new Map();
        this._precisions = new Map();
        this._registryReloadId = 0;

        // Areas, devices and entities renamed or moved in Home Assistant.
        if (this._subscribe) {
            for (const eventType of REGISTRY_EVENTS) {
                this.subscribe(`registry:${eventType}`, {type: 'subscribe_events', event_type: eventType},
                    event => this._onRegistryEvent(event));
            }
        }
    }

    get state() {
        return this._state;
    }

    get lastError() {
        return this._lastError;
    }

    /** Result of `get_config` (location_name, version, unit_system…). */
    get config() {
        return this._config;
    }

    get baseUrl() {
        return this._baseUrl;
    }

    get isConnected() {
        return this._state === ConnectionState.CONNECTED;
    }

    /** Time (ms since epoch) of the next reconnection attempt, or 0. */
    get nextRetryAt() {
        return this._reconnectTimeoutId ? this._nextRetryAt : 0;
    }

    /** @returns {Map<string, object>} id → persistent notification */
    get notifications() {
        return this._notifications;
    }

    /** @returns {Map<string, string>} entity id → area name */
    get areas() {
        return this._areas;
    }

    /** @returns {Map<string, number>} entity id → display precision set in Home Assistant */
    get precisions() {
        return this._precisions;
    }

    /** @returns {Map<string, object>} entity id → state object */
    get entities() {
        return this._entities;
    }

    set maxReconnectDelay(seconds) {
        this._maxReconnectDelay = Math.max(MIN_RECONNECT_DELAY, seconds);
    }

    /**
     * Connects (or reconnects) to the given instance. Does nothing if the
     * parameters did not change and the client is connected or connecting.
     *
     * @param {object} params
     * @param {string} params.url base URL of Home Assistant
     * @param {string} params.token long-lived access token
     * @param {boolean} [params.allowInsecure] accept invalid certificates
     * @param {boolean} [params.force] reconnect even if nothing changed
     */
    configure({url, token, allowInsecure = false, force = false}) {
        url = normalizeBaseUrl(url);
        token = (token ?? '').trim();

        const changed = url !== this._baseUrl || token !== this._token ||
            allowInsecure !== this._allowInsecure;
        this._baseUrl = url;
        this._token = token;
        this._allowInsecure = allowInsecure;

        const active = [
            ConnectionState.CONNECTING,
            ConnectionState.AUTHENTICATING,
            ConnectionState.CONNECTED,
        ].includes(this._state) || this._reconnectTimeoutId !== 0;

        if (!changed && !force && active)
            return;

        this._reconnectDelay = MIN_RECONNECT_DELAY;
        this._open();
    }

    /**
     * Restricts entity updates to the given ids. `null` means all entities.
     *
     * @param {string[]|null} entityIds
     */
    setEntityFilter(entityIds) {
        const normalized = entityIds ? [...new Set(entityIds)].sort() : null;
        if (JSON.stringify(normalized) === JSON.stringify(this._entityFilter))
            return;
        this._entityFilter = normalized;
        this._applyFilter();
    }

    /**
     * Follows every entity while true, whatever the filter: the "all
     * entities" submenus need them, but only while the menu is open, since
     * a large installation sends many state changes per second.
     */
    set fullSubscription(full) {
        if (this._fullSubscription === Boolean(full))
            return;
        this._fullSubscription = Boolean(full);
        this._applyFilter();
    }

    get fullSubscription() {
        return this._fullSubscription;
    }

    _effectiveFilter() {
        return this._fullSubscription ? null : this._entityFilter;
    }

    _applyFilter() {
        if (JSON.stringify(this._effectiveFilter()) === JSON.stringify(this._subscribedFilter))
            return;
        if (this.isConnected && this._subscribe)
            this._resubscribeEntities();
    }

    /** Reconnects immediately. */
    reconnect() {
        this._reconnectDelay = MIN_RECONNECT_DELAY;
        this._open();
    }

    /** Closes the connection and stops reconnecting. */
    close() {
        this._closeSocket();
        this._clearReconnect();
        this._setState(this._baseUrl && this._token
            ? ConnectionState.DISCONNECTED
            : ConnectionState.NOT_CONFIGURED);
    }

    destroy() {
        if (this._registryReloadId)
            GLib.source_remove(this._registryReloadId);
        this._registryReloadId = 0;
        this._closeSocket();
        this._clearReconnect();
        this._session.abort();
        this._session = null;
    }

    /**
     * Resolves once the client is connected, rejects if the connection
     * fails or does not complete in time.
     *
     * @param {number} timeout seconds
     * @returns {Promise<void>}
     */
    waitForConnection(timeout = CONNECT_TIMEOUT + 5) {
        if (this.isConnected)
            return Promise.resolve();

        return new Promise((resolve, reject) => {
            let timeoutId = 0;
            const handlerId = this.connect('state-changed', (_c, state) => {
                if (state === ConnectionState.CONNECTED) {
                    cleanup();
                    resolve();
                } else if ([ConnectionState.AUTH_FAILED,
                    ConnectionState.INVALID_URL,
                    ConnectionState.ERROR,
                    ConnectionState.NOT_CONFIGURED,
                    ConnectionState.DISCONNECTED].includes(state)) {
                    cleanup();
                    reject(new Error(this._lastError || state));
                }
            });
            const cleanup = () => {
                this.disconnect(handlerId);
                if (timeoutId)
                    GLib.source_remove(timeoutId);
                timeoutId = 0;
            };
            timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeout, () => {
                timeoutId = 0;
                cleanup();
                reject(new Error('timeout'));
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    /**
     * Sends a command and resolves with its result.
     *
     * @param {object} message command without id
     * @returns {Promise<any>}
     */
    sendCommand(message) {
        if (!this.isConnected)
            return Promise.reject(new Error('not-connected'));
        return this._sendWithId(message);
    }

    /**
     * History of entities over the last hours.
     *
     * @param {string[]} entityIds
     * @param {number} hours
     * @returns {Promise<object>} {entity_id: [{s, lu}, ...]}
     */
    fetchHistory(entityIds, hours) {
        return this.sendCommand(historyCommand(entityIds, hours));
    }

    /**
     * Subscribes with a command whose events go to `callback`, now if
     * connected and again after each reconnection.
     *
     * @param {string} key replaces the subscription of the same key
     * @param {object} message command without id
     * @param {function(object)} callback receives each event
     */
    subscribe(key, message, callback) {
        this.unsubscribe(key);
        const subscription = {message, callback, id: 0};
        this._subscriptions.set(key, subscription);
        if (this.isConnected)
            this._startSubscription(subscription);
    }

    /**
     * Sends a command answered by a series of events, for example
     * assist_pipeline/run. `onEvent` receives each event; the promise
     * resolves with the first value it returns other than undefined.
     *
     * @param {object} message command without id
     * @param {function(object): any} onEvent
     * @param {number} [timeout] seconds
     * @returns {Promise<any>}
     */
    streamCommand(message, onEvent, timeout = STREAM_TIMEOUT) {
        if (!this.isConnected)
            return Promise.reject(new Error('not-connected'));
        const id = this._nextId++;
        return new Promise((resolve, reject) => {
            let timeoutId = 0;
            const finish = (callback, value) => {
                if (!this._streams.has(id))
                    return;
                this._streams.delete(id);
                if (timeoutId)
                    GLib.source_remove(timeoutId);
                timeoutId = 0;
                callback(value);
            };
            timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeout, () => {
                timeoutId = 0;
                finish(reject, new Error('timeout'));
                return GLib.SOURCE_REMOVE;
            });
            this._streams.set(id, {
                onEvent: event => {
                    let value;
                    try {
                        value = onEvent(event);
                    } catch (e) {
                        finish(reject, e);
                        return;
                    }
                    if (value !== undefined)
                        finish(resolve, value);
                },
                reject: e => finish(reject, e),
            });
            this._sendWithId(message, id).catch(e => finish(reject, e));
        });
    }

    unsubscribe(key) {
        const subscription = this._subscriptions.get(key);
        if (!subscription)
            return;
        this._subscriptions.delete(key);
        if (subscription.id && this.isConnected) {
            this._sendWithId({type: 'unsubscribe_events', subscription: subscription.id})
                .catch(() => {});
        }
    }

    _startSubscription(subscription) {
        const id = this._nextId++;
        subscription.id = id;
        this._sendWithId(subscription.message, id).catch(e => {
            if (subscription.id === id)
                subscription.id = 0;
            console.warn(`[ha-companion] ${subscription.message.type} failed: ${e.message}`);
        });
    }

    /**
     * Sends a JSON request to the Home Assistant HTTP API.
     *
     * @param {string} method
     * @param {string} path e.g. "/api/mobile_app/registrations"
     * @param {object} body
     * @param {object} [options]
     * @param {boolean} [options.auth] sends the access token
     * @returns {Promise<{status: number, data: any}>}
     */
    requestJson(method, path, body, {auth = true} = {}) {
        if (!this._session || !this._baseUrl || (auth && !this._token))
            return Promise.reject(new Error('not-configured'));

        let message;
        try {
            message = Soup.Message.new(method, `${this._baseUrl}${path}`);
        } catch {
            message = null;
        }
        if (!message)
            return Promise.reject(new Error('invalid-url'));
        if (auth) {
            message.request_headers.append('Authorization', `Bearer ${this._token}`);
            dropTokenOnRedirect(message);
        }
        message.connect('accept-certificate', () => this._allowInsecure);
        message.set_request_body_from_bytes('application/json',
            new GLib.Bytes(new TextEncoder().encode(JSON.stringify(body))));

        // A server that stops answering does not hold the request forever.
        const cancellable = new Gio.Cancellable();
        let timedOut = false;
        let timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REQUEST_TIMEOUT, () => {
            timeoutId = 0;
            timedOut = true;
            cancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });
        return new Promise((resolve, reject) => {
            this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable,
                (session, result) => {
                    if (timeoutId)
                        GLib.source_remove(timeoutId);
                    timeoutId = 0;
                    try {
                        const bytes = session.send_and_read_finish(result);
                        const text = new TextDecoder().decode(bytes.toArray());
                        let data = null;
                        try {
                            data = text ? JSON.parse(text) : null;
                        } catch {
                            data = text;
                        }
                        resolve({status: message.get_status(), data});
                    } catch (e) {
                        reject(timedOut ? new Error('timeout') : e);
                    }
                });
        });
    }

    /** @returns {Promise<object>} the actions, {domain: {service: {name, description, fields}}} */
    fetchServices() {
        return this.sendCommand({type: 'get_services'});
    }

    /** @returns {Promise<object[]>} all entity states */
    fetchStates() {
        return this.sendCommand({type: 'get_states'});
    }

    /**
     * Calls a Home Assistant action (service).
     *
     * @param {string} domain
     * @param {string} service
     * @param {string|string[]} entityId
     * @param {object} [data]
     * @returns {Promise<any>}
     */
    callService(domain, service, entityId, data = {}) {
        const command = {type: 'call_service', domain, service, service_data: data};
        // Without entity, e.g. a script or homeassistant.reload_all.
        if (entityId)
            command.target = {entity_id: entityId};
        return this.sendCommand(command);
    }

    /**
     * Downloads a resource of the Home Assistant HTTP API with the access
     * token, e.g. "/api/camera_proxy/camera.front".
     *
     * @param {string} path
     * @param {Gio.Cancellable} [cancellable]
     * @returns {Promise<{bytes: GLib.Bytes, contentType: string}>}
     */
    fetchBinary(path, cancellable = null) {
        if (!this._session || !this._baseUrl || !this._token)
            return Promise.reject(new Error('not-configured'));

        let message;
        try {
            message = Soup.Message.new('GET', `${this._baseUrl}${path}`);
        } catch {
            message = null;
        }
        if (!message)
            return Promise.reject(new Error('invalid-url'));

        message.request_headers.append('Authorization', `Bearer ${this._token}`);
        dropTokenOnRedirect(message);
        message.connect('accept-certificate', () => this._allowInsecure);

        return new Promise((resolve, reject) => {
            this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT,
                cancellable, (session, result) => {
                    try {
                        const bytes = session.send_and_read_finish(result);
                        const status = message.get_status();
                        if (status !== Soup.Status.OK)
                            throw new Error(`HTTP ${status}`);
                        resolve({
                            bytes,
                            contentType: message.response_headers.get_content_type()[0] ?? '',
                        });
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    /**
     * Opens a streamed resource of the Home Assistant HTTP API with the
     * access token, e.g. "/api/camera_proxy_stream/camera.front".
     *
     * @param {string} path
     * @param {Gio.Cancellable} cancellable
     * @returns {Promise<Gio.InputStream>}
     */
    openStream(path, cancellable) {
        if (!this._session || !this._baseUrl || !this._token)
            return Promise.reject(new Error('not-configured'));

        let message;
        try {
            message = Soup.Message.new('GET', `${this._baseUrl}${path}`);
        } catch {
            message = null;
        }
        if (!message)
            return Promise.reject(new Error('invalid-url'));

        message.request_headers.append('Authorization', `Bearer ${this._token}`);
        dropTokenOnRedirect(message);
        message.connect('accept-certificate', () => this._allowInsecure);

        return new Promise((resolve, reject) => {
            this._session.send_async(message, GLib.PRIORITY_DEFAULT, cancellable,
                (session, result) => {
                    try {
                        const stream = session.send_finish(result);
                        const status = message.get_status();
                        if (status !== Soup.Status.OK) {
                            stream.close_async(GLib.PRIORITY_DEFAULT, null, null);
                            throw new Error(`HTTP ${status}`);
                        }
                        resolve(stream);
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    // ---------------------------------------------------------------------

    _setState(state) {
        if (this._state === state)
            return;
        this._state = state;
        this.emit('state-changed', state);
    }

    _open() {
        this._closeSocket();
        this._clearReconnect();

        if (!this._baseUrl || !this._token) {
            this._setState(ConnectionState.NOT_CONFIGURED);
            return;
        }

        const wsUrl = toWebSocketUrl(this._baseUrl);
        let message = null;
        if (wsUrl) {
            try {
                message = Soup.Message.new('GET', wsUrl);
            } catch {
                message = null;
            }
        }
        if (!message) {
            this._lastError = 'invalid-url';
            this._setState(ConnectionState.INVALID_URL);
            return;
        }

        message.connect('accept-certificate', () => this._allowInsecure);

        const generation = ++this._generation;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        this._setState(ConnectionState.CONNECTING);

        this._connectTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            CONNECT_TIMEOUT, () => {
                this._connectTimeoutId = 0;
                this._lastError = 'timeout';
                cancellable.cancel();
                return GLib.SOURCE_REMOVE;
            });

        this._session.websocket_connect_async(message, null, null,
            GLib.PRIORITY_DEFAULT, cancellable, (session, result) => {
                let connection;
                try {
                    connection = session.websocket_connect_finish(result);
                } catch (e) {
                    if (generation !== this._generation)
                        return;
                    this._clearConnectTimeout();
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
                        !this._lastError)
                        this._lastError = e.message;
                    this._onConnectionLost();
                    return;
                }

                if (generation !== this._generation) {
                    connection.close(Soup.WebsocketCloseCode.NORMAL, null);
                    return;
                }
                this._clearConnectTimeout();
                this._setupConnection(connection, generation);
            });
    }

    _setupConnection(connection, generation) {
        this._connection = connection;
        // Default limit is 128 KiB, far too small for get_states on a real
        // installation. Not unlimited either: the message is held in memory.
        connection.set_max_incoming_payload_size(MAX_PAYLOAD_SIZE);
        connection.set_keepalive_interval(HEARTBEAT_INTERVAL);

        this._connectionSignals = [
            connection.connect('message', (_c, type, bytes) => {
                if (generation === this._generation)
                    this._onMessage(type, bytes);
            }),
            connection.connect('error', (_c, error) => {
                if (generation === this._generation)
                    this._lastError = error.message;
            }),
            connection.connect('closed', () => {
                if (generation === this._generation)
                    this._onConnectionLost();
            }),
        ];
        this._setState(ConnectionState.AUTHENTICATING);
    }

    _onMessage(type, bytes) {
        if (type !== Soup.WebsocketDataType.TEXT)
            return;

        let data;
        try {
            data = JSON.parse(decoder.decode(bytes.toArray()));
        } catch (e) {
            console.warn(`[ha-companion] Invalid message: ${e.message}`);
            return;
        }

        // Home Assistant may coalesce several messages into an array.
        for (const message of Array.isArray(data) ? data : [data])
            this._handleMessage(message);
    }

    _handleMessage(message) {
        switch (message.type) {
        case 'auth_required':
            this._sendRaw({type: 'auth', access_token: this._token});
            break;

        case 'auth_ok':
            this._onAuthenticated().catch(e => {
                console.warn(`[ha-companion] Initialisation failed: ${e.message}`);
            });
            break;

        case 'auth_invalid':
            this._lastError = message.message ?? 'auth-invalid';
            this._closeSocket();
            this._setState(ConnectionState.AUTH_FAILED);
            break;

        case 'result': {
            const pending = this._pending.get(message.id);
            if (!pending)
                break;
            this._pending.delete(message.id);
            GLib.source_remove(pending.timeoutId);
            if (message.success) {
                pending.resolve(message.result);
            } else {
                const error = new Error(message.error?.message ?? 'unknown-error');
                error.code = message.error?.code;
                pending.reject(error);
            }
            break;
        }

        case 'pong': {
            const pending = this._pending.get(message.id);
            if (pending) {
                this._pending.delete(message.id);
                GLib.source_remove(pending.timeoutId);
                pending.resolve();
            }
            break;
        }

        case 'event':
            if (message.event && this._streams.has(message.id))
                this._streams.get(message.id).onEvent(message.event);
            for (const subscription of this._subscriptions.values()) {
                if (subscription.id === message.id && message.event) {
                    try {
                        subscription.callback(message.event);
                    } catch (e) {
                        logError(e, '[ha-companion] subscription');
                    }
                }
            }
            if (message.id === this._subscriptionId && message.event)
                this._onEntitiesEvent(message.event);
            else if (message.id === this._notificationSubscriptionId && message.event)
                this._onNotificationsEvent(message.event);
            break;
        }
    }

    async _onAuthenticated() {
        const generation = this._generation;
        this._reconnectDelay = MIN_RECONNECT_DELAY;
        this._lastError = '';

        try {
            this._config = await this._sendWithId({type: 'get_config'});
        } catch {
            this._config = null;
        }
        if (generation !== this._generation)
            return;

        this._setState(ConnectionState.CONNECTED);
        this._startHeartbeat();
        for (const subscription of this._subscriptions.values())
            this._startSubscription(subscription);
        if (this._subscribe) {
            this._resubscribeEntities();
            this._subscribeNotifications();
            this._loadAreas(generation).catch(e => {
                console.warn(`[ha-companion] Cannot load the areas: ${e.message}`);
            });
        }
    }

    _subscribeNotifications() {
        this._notifications = new Map();
        const id = this._nextId++;
        this._notificationSubscriptionId = id;
        // Available since Home Assistant 2023.6.
        this._sendWithId({type: 'persistent_notification/subscribe'}, id).catch(e => {
            if (this._notificationSubscriptionId === id)
                this._notificationSubscriptionId = 0;
            console.warn(`[ha-companion] persistent_notification/subscribe failed: ${e.message}`);
        });
    }

    _onNotificationsEvent(event) {
        const notifications = event.notifications ?? {};
        if (event.type === 'current')
            this._notifications = new Map();
        for (const [id, notification] of Object.entries(notifications)) {
            if (event.type === 'removed')
                this._notifications.delete(id);
            else
                this._notifications.set(id, {...notification, notification_id: id});
        }
        this.emit('notifications-changed', {
            type: event.type,
            ids: Object.keys(notifications),
        });
    }

    /** Areas of the entities, directly or through their device. */
    async _loadAreas(generation) {
        const [areas, devices] = await Promise.all([
            this._sendWithId({type: 'config/area_registry/list'}),
            this._sendWithId({type: 'config/device_registry/list'}),
        ]);

        let entities;
        try {
            // Compact list, also available to non-admin users.
            const display = await this._sendWithId({type: 'config/entity_registry/list_for_display'});
            entities = (display?.entities ?? []).map(e => ({
                entity_id: e.ei, area_id: e.ai ?? null, device_id: e.di ?? null,
                display_precision: e.dp,
            }));
        } catch {
            entities = await this._sendWithId({type: 'config/entity_registry/list'});
        }
        if (generation !== this._generation)
            return;

        const areaNames = new Map(areas.map(a => [a.area_id, a.name]));
        const deviceAreas = new Map(devices.map(d => [d.id, d.area_id]));
        const result = new Map();
        const precisions = new Map();
        for (const entity of entities) {
            // The precision set in Home Assistant, or suggested by the
            // integration: 1 for 21.456 °C.
            const precision = entity.display_precision ??
                entity.options?.sensor?.display_precision ??
                entity.options?.sensor?.suggested_display_precision;
            if (Number.isInteger(precision))
                precisions.set(entity.entity_id, precision);
            const areaId = entity.area_id ?? deviceAreas.get(entity.device_id);
            if (areaId && areaNames.has(areaId))
                result.set(entity.entity_id, areaNames.get(areaId));
        }
        this._areas = result;
        this._precisions = precisions;
        this.emit('areas-changed');
    }

    _onRegistryEvent(event) {
        const data = event?.data ?? {};
        if (event?.event_type === 'entity_registry_updated' && data.action === 'update' &&
            data.old_entity_id && data.entity_id && data.old_entity_id !== data.entity_id)
            this.emit('entity-renamed', data.old_entity_id, data.entity_id);

        if (this._registryReloadId)
            GLib.source_remove(this._registryReloadId);
        this._registryReloadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REGISTRY_RELOAD_DELAY, () => {
            this._registryReloadId = 0;
            if (this.isConnected) {
                this._loadAreas(this._generation).catch(e => {
                    console.warn(`[ha-companion] Cannot load the areas: ${e.message}`);
                });
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _resubscribeEntities() {
        if (this._subscriptionId) {
            const subscription = this._subscriptionId;
            this._subscriptionId = 0;
            this._sendWithId({type: 'unsubscribe_events', subscription})
                .catch(() => {});
        }

        const filter = this._effectiveFilter();
        this._subscribedFilter = filter;
        if (filter && filter.length === 0) {
            this._entities = new Map();
            this.emit('entities-changed', null);
            return;
        }
        this._replaceEntities = true;

        const message = {type: 'subscribe_entities'};
        if (filter)
            message.entity_ids = filter;

        const id = this._nextId++;
        this._subscriptionId = id;
        this._sendWithId(message, id).catch(e => {
            if (this._subscriptionId === id)
                this._subscriptionId = 0;
            console.warn(`[ha-companion] subscribe_entities failed: ${e.message}`);
        });
    }

    _onEntitiesEvent(event) {
        if (this._replaceEntities) {
            // The first event of a subscription has every entity.
            this._replaceEntities = false;
            const entities = new Map();
            applyEntitiesUpdate(entities, event);
            this._entities = entities;
            this.emit('entities-changed', null);
            return;
        }
        const changed = applyEntitiesUpdate(this._entities, event);
        if (changed.length)
            this.emit('entities-changed', changed);
    }

    _sendRaw(message) {
        if (!this._connection ||
            this._connection.get_state() !== Soup.WebsocketState.OPEN)
            return false;
        this._connection.send_text(JSON.stringify(message));
        return true;
    }

    _sendWithId(message, id = this._nextId++, timeout = COMMAND_TIMEOUT) {
        return new Promise((resolve, reject) => {
            if (!this._sendRaw({...message, id})) {
                reject(new Error('not-connected'));
                return;
            }
            const timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
                timeout, () => {
                    this._pending.delete(id);
                    reject(new Error('timeout'));
                    return GLib.SOURCE_REMOVE;
                });
            this._pending.set(id, {resolve, reject, timeoutId});
        });
    }

    _startHeartbeat() {
        this._stopHeartbeat();
        this._heartbeatId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            HEARTBEAT_INTERVAL, () => {
                const generation = this._generation;
                this._sendWithId({type: 'ping'}, undefined, HEARTBEAT_TIMEOUT)
                    .catch(() => {
                        if (generation !== this._generation)
                            return;
                        this._lastError = 'timeout';
                        this._onConnectionLost();
                    });
                return GLib.SOURCE_CONTINUE;
            });
    }

    _stopHeartbeat() {
        if (this._heartbeatId)
            GLib.source_remove(this._heartbeatId);
        this._heartbeatId = 0;
    }

    _onConnectionLost() {
        if (this._state === ConnectionState.AUTH_FAILED)
            return;
        this._closeSocket();
        this._setState(ConnectionState.ERROR);
        if (this._autoReconnect)
            this._scheduleReconnect();
    }

    _scheduleReconnect() {
        this._clearReconnect();
        const delay = this._reconnectDelay;
        this._reconnectDelay = Math.min(this._reconnectDelay * 2,
            this._maxReconnectDelay);
        this._nextRetryAt = Date.now() + delay * 1000;
        this._reconnectTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            delay, () => {
                this._reconnectTimeoutId = 0;
                this._open();
                return GLib.SOURCE_REMOVE;
            });
    }

    _clearReconnect() {
        if (this._reconnectTimeoutId)
            GLib.source_remove(this._reconnectTimeoutId);
        this._reconnectTimeoutId = 0;
    }

    _clearConnectTimeout() {
        if (this._connectTimeoutId)
            GLib.source_remove(this._connectTimeoutId);
        this._connectTimeoutId = 0;
    }

    _closeSocket() {
        this._generation++;
        this._clearConnectTimeout();
        this._stopHeartbeat();

        this._cancellable?.cancel();
        this._cancellable = null;

        if (this._connection) {
            for (const id of this._connectionSignals)
                this._connection.disconnect(id);
            this._connectionSignals = [];
            if (this._connection.get_state() === Soup.WebsocketState.OPEN)
                this._connection.close(Soup.WebsocketCloseCode.NORMAL, null);
            this._connection = null;
        }

        for (const pending of this._pending.values()) {
            GLib.source_remove(pending.timeoutId);
            pending.reject(new Error('not-connected'));
        }
        this._pending.clear();
        for (const stream of [...this._streams.values()])
            stream.reject(new Error('not-connected'));
        this._streams.clear();
        this._subscribedFilter = undefined;
        this._subscriptionId = 0;
        this._notificationSubscriptionId = 0;
    }
});
