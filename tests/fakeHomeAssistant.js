// SPDX-License-Identifier: GPL-2.0-or-later
//
// A tiny fake Home Assistant WebSocket server for tests and manual testing.
// Run standalone: gjs -m tests/fakeHomeAssistant.js [port]

import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

export const TOKEN = 'test-token';

export function createStates() {
    const now = Date.now() / 1000;
    return {
        'sensor.living_room_temperature': {
            s: '21.456', a: {friendly_name: 'Living room', unit_of_measurement: '°C', device_class: 'temperature'}, lc: now,
        },
        'sensor.humidity': {
            s: '48', a: {friendly_name: 'Living room humidity', unit_of_measurement: '%', device_class: 'humidity'}, lc: now,
        },
        'light.kitchen': {s: 'off', a: {friendly_name: 'Kitchen'}, lc: now},
        'switch.coffee': {s: 'on', a: {friendly_name: 'Coffee maker', icon: 'mdi:coffee-maker'}, lc: now},
        'binary_sensor.front_door': {s: 'off', a: {friendly_name: 'Front door', device_class: 'door'}, lc: now},
        'scene.movie': {s: '2026-11-29T20:00:00+00:00', a: {friendly_name: 'Movie night'}, lc: now},
        'light.living_room': {s: 'on', a: {friendly_name: 'Living room lamp', brightness: 128, supported_color_modes: ['brightness']}, lc: now},
        'media_player.living_room': {s: 'playing', a: {friendly_name: 'Living room speaker', volume_level: 0.35, media_title: 'Radio'}, lc: now},
        'climate.living_room': {s: 'heat', a: {friendly_name: 'Thermostat', current_temperature: 20.5, temperature: 21, min_temp: 7, max_temp: 30, target_temp_step: 0.5}, lc: now},
        'lock.front': {s: 'locked', a: {friendly_name: 'Front lock'}, lc: now},
        'binary_sensor.entrance_motion': {s: 'off', a: {friendly_name: 'Entrance motion', device_class: 'motion'}, lc: now},
        'camera.entrance': {s: 'idle', a: {friendly_name: 'Entrance camera'}, lc: now},
        'image.entrance_snapshot': {s: new Date().toISOString(), a: {friendly_name: 'Last entrance detection'}, lc: now},
        'weather.home': {s: 'partlycloudy', a: {friendly_name: 'Home', temperature: 8.2, temperature_unit: '°C'}, lc: now},
    };
}

function toFullState(id, s) {
    return {
        entity_id: id, state: s.s, attributes: s.a,
        last_changed: new Date(s.lc * 1000).toISOString(),
        last_updated: new Date(s.lc * 1000).toISOString(),
        context: {id: 'x'},
    };
}

export class FakeHomeAssistant {
    constructor({port = 0, autoChange = false} = {}) {
        this.states = createStates();
        this.calls = [];
        this.connections = new Set();
        this._subs = new Map(); // connection -> [{id, filter}]
        this.server = new Soup.Server();
        this.server.add_websocket_handler('/api/websocket', null, null,
            (_server, _msg, _path, connection) => this._onConnection(connection));
        this.server.add_handler('/api/camera_proxy', (_server, msg, path) => this._onCamera(msg, path));
        this.server.add_handler('/api/image_proxy', (_server, msg, path) => this._onCamera(msg, path));
        this.server.add_handler('/api/camera_proxy_stream',
            (server, msg, path) => this._onCameraStream(server, msg, path));
        this.streamFrames = 0;
        this.streamLength = 30;
        // Test helper: /__test/set_state?entity_id=…&state=…
        this.server.add_handler('/__test/set_state', (_server, msg, _path, query) => {
            this.setState(query.entity_id, query.state);
            msg.set_status(200, null);
            msg.set_response('text/plain', Soup.MemoryUse.COPY, new TextEncoder().encode('ok'));
        });
        this.cameraRequests = 0;
        // Test helper: /__test/notify?title=…&message=…
        this.server.add_handler('/__test/notify', (_server, msg, _path, query) => {
            this.addNotification(query.title ?? '', query.message ?? '');
            msg.set_status(200, null);
            msg.set_response('text/plain', Soup.MemoryUse.COPY, new TextEncoder().encode('ok'));
        });
        // Mobile app integration
        this.registrations = [];
        this.webhookCalls = [];
        this.pushConfirms = [];
        this._pushChannels = new Map(); // connection -> {id, webhook_id}
        this.server.add_handler('/api/mobile_app/registrations', (_server, msg) => {
            const auth = msg.get_request_headers().get_one('Authorization');
            if (auth !== `Bearer ${TOKEN}`) {
                msg.set_status(401, null);
                return;
            }
            const body = JSON.parse(new TextDecoder().decode(msg.get_request_body().flatten().toArray()));
            const webhookId = `webhook-${this.registrations.length + 1}`;
            // Like Home Assistant: the same device_id replaces the previous entry.
            for (const r of this.registrations) {
                if (r.device_id === body.device_id)
                    r.removed = true;
            }
            this.registrations.push({...body, webhook_id: webhookId, sensors: new Set()});
            msg.set_status(201, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode(JSON.stringify({webhook_id: webhookId, secret: null})));
        });
        this.server.add_handler('/api/webhook', (_server, msg, path) => {
            const webhookId = path.split('/').pop();
            const registration = this.registrations.find(r => r.webhook_id === webhookId && !r.removed);
            const json = value => msg.set_response('application/json', Soup.MemoryUse.COPY,
                new TextEncoder().encode(JSON.stringify(value)));
            // Like Home Assistant: an unknown webhook answers 200 with no body.
            msg.set_status(200, null);
            if (!registration || this.goneWebhooks?.has(webhookId))
                return;
            const body = JSON.parse(new TextDecoder().decode(msg.get_request_body().flatten().toArray()));
            this.webhookCalls.push({webhookId, type: body.type, data: body.data});
            switch (body.type) {
            case 'register_sensor':
                registration.sensors.add(body.data.unique_id);
                json({success: true});
                break;
            case 'update_sensor_states':
                json(Object.fromEntries(body.data.map(d => [d.unique_id,
                    registration.sensors.has(d.unique_id) ? {success: true}
                        : {success: false, error: {code: 'not_registered', message: 'not registered'}}])));
                break;
            case 'update_registration':
                Object.assign(registration, body.data);
                json({device_name: registration.device_name});
                break;
            case 'get_config':
                json({components: ['mobile_app']});
                break;
            default:
                // fire_event: an empty answer.
                break;
            }
        });
        // Test helper: what the devices sent
        this.server.add_handler('/__test/mobile_app', (_server, msg) => {
            msg.set_status(200, null);
            msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode(JSON.stringify({
                registrations: this.registrations, webhookCalls: this.webhookCalls, confirms: this.pushConfirms,
            })));
        });
        // Test helper: /__test/push?title=…&message=…&actions=<JSON>&tag=…
        this.server.add_handler('/__test/push', (_server, msg, _path, query) => {
            const data = {};
            if (query.actions)
                data.actions = JSON.parse(query.actions);
            if (query.tag)
                data.tag = query.tag;
            this.push({title: query.title ?? '', message: query.message ?? '', data});
            msg.set_status(200, null);
            msg.set_response('text/plain', Soup.MemoryUse.COPY, new TextEncoder().encode('ok'));
        });
        this.notifications = {
            welcome: {notification_id: 'welcome', title: 'Welcome', message: 'Setup complete', created_at: new Date().toISOString()},
        };
        this._notificationSubs = new Map(); // connection -> id
        this.server.listen_local(port, Soup.ServerListenOptions.IPV4_ONLY);
        this.port = GLib.Uri.parse(this.server.get_uris()[0].to_string(), GLib.UriFlags.NONE).get_port();
        if (autoChange) {
            GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
                const t = (18 + Math.random() * 6).toFixed(2);
                this.setState('sensor.living_room_temperature', t);
                return GLib.SOURCE_CONTINUE;
            });
        }
    }

    /** Sends a notification to the registered devices (push channel). */
    push(notification) {
        this._pushCount = (this._pushCount ?? 0) + 1;
        for (const [connection, channel] of this._pushChannels) {
            this._send(connection, {id: channel.id, type: 'event',
                event: {...notification, hash: `h${this._pushCount}`, confirm_id: `c${this._pushCount}`}});
        }
    }

    /** Test helper: fires a Home Assistant event to its subscribers. */
    fireEvent(eventType, data) {
        for (const sub of this.eventSubscriptions ?? []) {
            if (sub.eventType === eventType) {
                this._send(sub.connection, {id: sub.id, type: 'event',
                    event: {event_type: eventType, data}});
            }
        }
    }

    get pushChannelCount() {
        return this._pushChannels.size;
    }

    get url() {
        return `http://127.0.0.1:${this.port}`;
    }

    _send(connection, message) {
        if (connection.get_state() === Soup.WebsocketState.OPEN)
            connection.send_text(JSON.stringify(message));
    }

    _onConnection(connection) {
        connection.set_max_incoming_payload_size(0);
        this.connections.add(connection);
        this._subs.set(connection, []);
        let authed = false;
        connection.connect('closed', () => {
            this._notificationSubs?.delete(connection);
            this._pushChannels?.delete(connection);
            this.connections.delete(connection);
            this._subs.delete(connection);
        });
        connection.connect('message', (_c, _type, bytes) => {
            const m = JSON.parse(new TextDecoder().decode(bytes.toArray()));
            if (!authed) {
                if (m.type === 'auth' && m.access_token === TOKEN) {
                    authed = true;
                    this._send(connection, {type: 'auth_ok', ha_version: '2026.11.0'});
                } else {
                    this._send(connection, {type: 'auth_invalid', message: 'Invalid access token or password'});
                }
                return;
            }
            this._handle(connection, m);
        });
        this._send(connection, {type: 'auth_required', ha_version: '2026.11.0'});
    }

    _handle(connection, m) {
        const ok = result => this._send(connection, {id: m.id, type: 'result', success: true, result});
        switch (m.type) {
        case 'ping':
            this._send(connection, {id: m.id, type: 'pong'});
            break;
        case 'get_config':
            ok({location_name: 'Home', version: '2026.11.0', unit_system: {temperature: '°C'}});
            break;
        case 'get_services':
            ok({
                light: {turn_on: {name: 'Turn on', description: 'Turns on lights.'}, toggle: {name: 'Toggle'}},
                input_number: {set_value: {name: 'Set', description: 'Sets the value.'}},
                script: {leave: {}},
            });
            break;
        case 'get_states':
            ok(Object.entries(this.states).map(([id, s]) => toFullState(id, s)));
            break;
        case 'subscribe_entities': {
            const filter = m.entity_ids ?? null;
            this._subs.get(connection).push({id: m.id, filter});
            ok(null);
            const a = {};
            for (const [id, s] of Object.entries(this.states)) {
                if (!filter || filter.includes(id))
                    a[id] = s;
            }
            this._send(connection, {id: m.id, type: 'event', event: {a}});
            break;
        }
        case 'subscribe_events':
            this.eventSubscriptions = [...this.eventSubscriptions ?? [],
                {connection, id: m.id, eventType: m.event_type}];
            ok(null);
            break;
        case 'config/area_registry/list':
            this.areaListCount = (this.areaListCount ?? 0) + 1;
            ok([{area_id: 'living_room', name: 'Living room'}, {area_id: 'kitchen', name: 'Kitchen'}, {area_id: 'entrance', name: 'Entrance'}]);
            break;
        case 'config/device_registry/list':
            ok([{id: 'dev-camera', area_id: 'entrance'}, {id: 'dev-motion', area_id: 'entrance'},
                {id: 'dev-computer', area_id: 'office', identifiers: [['mobile_app', 'app-device-1']]}]);
            break;
        case 'config/entity_registry/list_for_display':
            ok({entity_categories: {}, entities: [
                {ei: 'sensor.living_room_temperature', ai: 'living_room', dp: 1},
                {ei: 'sensor.humidity', ai: 'living_room'},
                {ei: 'light.kitchen', ai: 'kitchen'},
                {ei: 'switch.coffee', ai: 'kitchen'},
                {ei: 'camera.entrance', di: 'dev-camera'},
                {ei: 'binary_sensor.entrance_motion', di: 'dev-motion'},
                {ei: 'lock.front'},
            ]});
            break;
        case 'persistent_notification/subscribe':
            this._notificationSubs.set(connection, m.id);
            ok(null);
            this._send(connection, {id: m.id, type: 'event', event: {type: 'current', notifications: this.notifications}});
            break;
        case 'unsubscribe_events': {
            const subs = this._subs.get(connection);
            this._subs.set(connection, subs.filter(s => s.id !== m.subscription));
            ok(null);
            break;
        }
        case 'history/history_during_period': {
            // A smooth curve over the period for the numeric entities, a few
            // changes for the binary sensors.
            const start = Date.parse(m.start_time) / 1000;
            const end = Date.now() / 1000;
            const result = {};
            for (const id of m.entity_ids ?? []) {
                const base = Number(this.states[id]?.s);
                if (id.startsWith('binary_sensor.')) {
                    result[id] = Array.from({length: 12}, (_x, i) => ({
                        s: i % 2 ? 'on' : 'off',
                        lu: start + (end - start) * (i + (i % 3) / 4) / 12,
                    }));
                    continue;
                }
                if (!Number.isFinite(base))
                    continue;
                result[id] = Array.from({length: 48}, (_x, i) => ({
                    s: (base + 3 * Math.sin(i / 5) + (i % 7) / 10).toFixed(1),
                    lu: start + (end - start) * i / 48,
                }));
            }
            this.historyRequests = (this.historyRequests ?? 0) + 1;
            ok(result);
            break;
        }
        case 'mobile_app/push_notification_channel':
            if (!this.registrations.some(r => r.webhook_id === m.webhook_id && !r.removed)) {
                this._send(connection, {id: m.id, type: 'result', success: false,
                    error: {code: 'not_found', message: 'Webhook ID not found'}});
                break;
            }
            this._pushChannels.set(connection, {id: m.id, webhook_id: m.webhook_id});
            ok(null);
            break;
        case 'mobile_app/push_notification_confirm':
            this.pushConfirms.push(m.confirm_id);
            ok(null);
            break;
        case 'assist_pipeline/pipeline/list':
            ok({
                pipelines: [
                    {id: 'p1', name: 'Home Assistant', conversation_engine: 'conversation.home_assistant', conversation_language: 'en'},
                    {id: 'p2', name: 'Maison', conversation_engine: 'conversation.maison', conversation_language: 'fr'},
                ],
                preferred_pipeline: this.preferredPipeline ?? 'p2',
            });
            break;
        case 'assist_pipeline/run': {
            if (this.noPipelineRun) {
                this._send(connection, {id: m.id, type: 'result', success: false,
                    error: {code: 'unknown_command', message: 'Unknown command.'}});
                break;
            }
            if (m.pipeline && !['p1', 'p2'].includes(m.pipeline)) {
                this._send(connection, {id: m.id, type: 'result', success: false,
                    error: {code: 'pipeline-not-found', message: `Pipeline not found: id=${m.pipeline}`}});
                break;
            }
            this.pipelineRuns = [...this.pipelineRuns ?? [], m];
            ok(null);
            const event = (type, data = {}) =>
                this._send(connection, {id: m.id, type: 'event', event: {type, data}});
            event('run-start', {pipeline: m.pipeline ?? 'p2'});
            event('intent-start', {engine: 'conversation.maison'});
            // "light" without an area works only from a device in an area.
            const text = m.input?.text ?? '';
            const kitchen = /kitchen/i.test(text) || (/light/i.test(text) && m.device_id === 'dev-computer');
            const code = /light/i.test(text) ? 'no_valid_targets' : 'no_intent_match';
            event('intent-end', {intent_output: {
                conversation_id: m.conversation_id ?? `run-${this.pipelineRuns.length}`,
                response: {
                    response_type: kitchen ? 'action_done' : 'error',
                    speech: {plain: {speech: kitchen ? 'Turned off the kitchen' : 'Sorry, I couldn\'t understand that'}},
                    data: kitchen ? {} : {code},
                },
            }});
            event('run-end');
            break;
        }
        case 'conversation/process': {
            this.conversations = [...this.conversations ?? [], m];
            const kitchen = /kitchen/i.test(m.text);
            ok({
                conversation_id: m.conversation_id ?? `conv-${this.conversations.length}`,
                response: {
                    response_type: kitchen ? 'action_done' : 'error',
                    speech: {plain: {speech: kitchen ? 'Turned off the kitchen' : 'Sorry, I couldn\'t understand that'}},
                },
            });
            break;
        }
        case 'call_service': {
            this.calls.push(m);
            const ids = [].concat(m.target?.entity_id ?? []);
            for (const id of ids) {
                const s = this.states[id];
                if (!s)
                    continue;
                if (m.service === 'toggle')
                    this.setState(id, s.s === 'on' ? 'off' : 'on');
                else if (m.service === 'lock')
                    this.setState(id, 'locked');
                else if (m.service === 'unlock')
                    this.setState(id, 'unlocked');
                else if (m.service === 'turn_on' && m.service_data?.brightness_pct !== undefined)
                    this.setState(id, 'on', {brightness: Math.round(m.service_data.brightness_pct * 2.55)});
                else if (m.service === 'volume_set')
                    this.setState(id, s.s, {volume_level: m.service_data.volume_level});
                else if (m.service === 'set_temperature')
                    this.setState(id, s.s, {temperature: m.service_data.temperature});
            }
            if (m.domain === 'persistent_notification' && m.service === 'dismiss') {
                const nid = m.service_data?.notification_id;
                const removed = {[nid]: this.notifications[nid]};
                delete this.notifications[nid];
                this._broadcastNotifications('removed', removed);
            }
            ok({context: {id: 'y'}});
            break;
        }
        default:
            this._send(connection, {id: m.id, type: 'result', success: false, error: {code: 'unknown_command', message: 'Unknown command.'}});
        }
    }

    /** A gradient that moves with time, to see the image refresh. */
    _makeJpeg() {
        // A gradient that moves with time, to see the image refresh.
        const width = 640, height = 360;
        const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, width, height);
        const stride = pixbuf.get_rowstride();
        const pixels = new Uint8Array(stride * height);
        const shift = Math.floor(Date.now() / 20) % width;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const o = y * stride + x * 3;
                pixels[o] = ((x + shift) % width) * 255 / width;
                pixels[o + 1] = y * 255 / height;
                pixels[o + 2] = 160;
            }
        }
        const image = GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(pixels),
            GdkPixbuf.Colorspace.RGB, false, 8, width, height, stride);
        const [, buffer] = image.save_to_bufferv('jpeg', [], []);
        return buffer;
    }

    /** MJPEG stream like Home Assistant: an image every 100 ms, streamLength images. */
    _onCameraStream(server, msg, path) {
        const frames = this.streamLength;
        const auth = msg.get_request_headers().get_one('Authorization');
        const id = decodeURIComponent(path.split('/').pop());
        if (auth !== `Bearer ${TOKEN}`) {
            msg.set_status(401, null);
            return;
        }
        if (!this.states[id] || !id.startsWith('camera.')) {
            msg.set_status(404, null);
            return;
        }
        msg.set_status(200, null);
        const headers = msg.get_response_headers();
        headers.set_encoding(Soup.Encoding.CHUNKED);
        headers.set_content_type('multipart/x-mixed-replace', {boundary: '--frameboundary'});
        const body = msg.get_response_body();
        const pause = () => (msg.pause ? msg.pause() : server.pause_message(msg));
        const unpause = () => (msg.unpause ? msg.unpause() : server.unpause_message(msg));
        let sent = 0;
        let finished = false;
        msg.connect('finished', () => {
            finished = true;
        });
        const send = () => {
            if (finished)
                return GLib.SOURCE_REMOVE;
            const jpeg = this._makeJpeg();
            const header = new TextEncoder().encode(
                `--frameboundary\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
            const part = new Uint8Array(header.length + jpeg.length + 2);
            part.set(header);
            part.set(jpeg, header.length);
            part.set([13, 10], header.length + jpeg.length);
            body.append_bytes(new GLib.Bytes(part));
            sent++;
            this.streamFrames++;
            if (sent >= frames)
                body.complete();
            unpause();
            return sent >= frames ? GLib.SOURCE_REMOVE : GLib.SOURCE_CONTINUE;
        };
        pause();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, send);
    }

    _onCamera(msg, path) {
        const auth = msg.get_request_headers().get_one('Authorization');
        const id = decodeURIComponent(path.split('/').pop());
        if (auth !== `Bearer ${TOKEN}`) {
            msg.set_status(401, null);
            return;
        }
        const domain = path.startsWith('/api/image_proxy/') ? 'image.' : 'camera.';
        if (!this.states[id] || !id.startsWith(domain)) {
            msg.set_status(404, null);
            return;
        }
        this.cameraRequests++;
        const buffer = this._makeJpeg();
        msg.set_status(200, null);
        msg.set_response('image/jpeg', Soup.MemoryUse.COPY, buffer);
    }

    addNotification(title, message) {
        const id = `n${Date.now()}`;
        this.notifications[id] = {notification_id: id, title, message, created_at: new Date().toISOString()};
        this._broadcastNotifications('added', {[id]: this.notifications[id]});
    }

    _broadcastNotifications(type, notifications) {
        for (const [connection, id] of this._notificationSubs)
            this._send(connection, {id, type: 'event', event: {type, notifications}});
    }

    setState(id, state, attributes = null) {
        const s = this.states[id];
        s.s = state;
        s.lc = Date.now() / 1000;
        const plus = {s: state, lc: s.lc};
        if (attributes) {
            Object.assign(s.a, attributes);
            plus.a = attributes;
        }
        for (const [connection, subs] of this._subs) {
            for (const sub of subs) {
                if (!sub.filter || sub.filter.includes(id))
                    this._send(connection, {id: sub.id, type: 'event', event: {c: {[id]: {'+': plus}}}});
            }
        }
    }

    dropConnections() {
        for (const c of this.connections)
            c.close(Soup.WebsocketCloseCode.GOING_AWAY, null);
    }

    stop() {
        this.dropConnections();
        this.server.disconnect();
    }
}

export function main(port) {
    const fake = new FakeHomeAssistant({port, autoChange: true});
    fake.streamLength = Infinity;
    print(`Fake Home Assistant listening on ${fake.url} (token: ${TOKEN})`);
    new GLib.MainLoop(null, false).run();
}
