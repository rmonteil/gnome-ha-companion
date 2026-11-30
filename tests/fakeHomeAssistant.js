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
            s: '21.456', a: {friendly_name: 'Salon', unit_of_measurement: '°C', device_class: 'temperature'}, lc: now,
        },
        'sensor.humidity': {
            s: '48', a: {friendly_name: 'Humidité salon', unit_of_measurement: '%', device_class: 'humidity'}, lc: now,
        },
        'light.kitchen': {s: 'off', a: {friendly_name: 'Cuisine'}, lc: now},
        'switch.coffee': {s: 'on', a: {friendly_name: 'Machine à café'}, lc: now},
        'binary_sensor.front_door': {s: 'off', a: {friendly_name: 'Porte d’entrée', device_class: 'door'}, lc: now},
        'scene.movie': {s: '2026-11-29T20:00:00+00:00', a: {friendly_name: 'Soirée film'}, lc: now},
        'lock.front': {s: 'locked', a: {friendly_name: 'Serrure entrée'}, lc: now},
        'binary_sensor.entrance_motion': {s: 'off', a: {friendly_name: 'Mouvement entrée', device_class: 'motion'}, lc: now},
        'camera.entrance': {s: 'idle', a: {friendly_name: 'Caméra entrée'}, lc: now},
        'weather.home': {s: 'partlycloudy', a: {friendly_name: 'Maison', temperature: 8.2, temperature_unit: '°C'}, lc: now},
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
        // Test helper: /__test/set_state?entity_id=…&state=…
        this.server.add_handler('/__test/set_state', (_server, msg, _path, query) => {
            this.setState(query.entity_id, query.state);
            msg.set_status(200, null);
            msg.set_response('text/plain', Soup.MemoryUse.COPY, new TextEncoder().encode('ok'));
        });
        this.cameraRequests = 0;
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
            ok({location_name: 'Maison', version: '2026.11.0', unit_system: {temperature: '°C'}});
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
        case 'unsubscribe_events': {
            const subs = this._subs.get(connection);
            this._subs.set(connection, subs.filter(s => s.id !== m.subscription));
            ok(null);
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
            }
            ok({context: {id: 'y'}});
            break;
        }
        default:
            this._send(connection, {id: m.id, type: 'result', success: false, error: {code: 'unknown_command', message: 'Unknown command.'}});
        }
    }

    _onCamera(msg, path) {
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
        this.cameraRequests++;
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
        msg.set_status(200, null);
        msg.set_response('image/jpeg', Soup.MemoryUse.COPY, buffer);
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
    print(`Fake Home Assistant listening on ${fake.url} (token: ${TOKEN})`);
    new GLib.MainLoop(null, false).run();
}
