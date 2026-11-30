// SPDX-License-Identifier: GPL-2.0-or-later
//
// Follows suspend and resume through logind, with a "delay" inhibitor so
// that the computer waits (a few seconds at most) for the extension to tell
// Home Assistant that it goes to sleep: without it, the network is often
// down before the message leaves.
// https://www.freedesktop.org/software/systemd/man/latest/org.freedesktop.login1.html

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const LOGIN1 = 'org.freedesktop.login1';
const LOGIN1_PATH = '/org/freedesktop/login1';
const LOGIN1_MANAGER = 'org.freedesktop.login1.Manager';

/** The longest time the sleep is delayed for the callbacks (ms). */
export const MAX_SLEEP_DELAY_MS = 3000;

function closeFd(fd) {
    try {
        GLib.close(fd);
    } catch (e) {
        console.warn(`[ha-companion] Cannot release the sleep inhibitor: ${e.message}`);
    }
}

export class SleepMonitor {
    /**
     * @param {object} [params]
     * @param {Gio.DBusConnection} [params.bus] the system bus
     */
    constructor({bus = null} = {}) {
        this._bus = bus ?? Gio.DBus.system;
        this._sleepCallbacks = [];
        this._wakeCallbacks = [];
        this._fd = -1;
        this._taking = false;
        this._destroyed = false;
        this._signalId = this._bus.signal_subscribe(LOGIN1, LOGIN1_MANAGER,
            'PrepareForSleep', LOGIN1_PATH, null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => {
                const [sleeping] = params.deepUnpack();
                if (sleeping)
                    this._onSleep();
                else
                    this._onWake();
            });
        this._takeInhibitor();
    }

    /** Whether a delay inhibitor is held. */
    get inhibiting() {
        return this._fd >= 0;
    }

    /**
     * @param {function(): Promise|void} callback called before sleeping;
     *   the sleep waits for its promise (MAX_SLEEP_DELAY_MS at most)
     */
    onSleep(callback) {
        this._sleepCallbacks.push(callback);
    }

    /** @param {Function} callback called after resuming */
    onWake(callback) {
        this._wakeCallbacks.push(callback);
    }

    _takeInhibitor() {
        if (this._fd >= 0 || this._taking || this._destroyed)
            return;
        this._taking = true;
        this._bus.call_with_unix_fd_list(LOGIN1, LOGIN1_PATH, LOGIN1_MANAGER, 'Inhibit',
            new GLib.Variant('(ssss)', ['sleep', 'Home Assistant Companion',
                'Telling Home Assistant that the computer goes to sleep', 'delay']),
            new GLib.VariantType('(h)'), Gio.DBusCallFlags.NONE, -1, null, null,
            (connection, result) => {
                this._taking = false;
                try {
                    const [reply, fdList] = connection.call_with_unix_fd_list_finish(result);
                    const fd = fdList.get(reply.deepUnpack()[0]);
                    if (this._destroyed)
                        closeFd(fd);
                    else
                        this._fd = fd;
                } catch (e) {
                    console.warn(`[ha-companion] No sleep inhibitor: ${e.message}`);
                }
            });
    }

    _releaseInhibitor() {
        if (this._fd < 0)
            return;
        closeFd(this._fd);
        this._fd = -1;
    }

    async _onSleep() {
        const done = Promise.allSettled(this._sleepCallbacks.map(async callback => {
            await callback();
        }));
        let timeoutId = 0;
        const timeout = new Promise(resolve => {
            timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MAX_SLEEP_DELAY_MS, () => {
                timeoutId = 0;
                resolve();
                return GLib.SOURCE_REMOVE;
            });
        });
        await Promise.race([done, timeout]);
        if (timeoutId)
            GLib.source_remove(timeoutId);
        this._releaseInhibitor();
    }

    _onWake() {
        this._takeInhibitor();
        for (const callback of this._wakeCallbacks) {
            try {
                callback();
            } catch (e) {
                logError(e, '[ha-companion] wake callback');
            }
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._signalId)
            this._bus.signal_unsubscribe(this._signalId);
        this._signalId = 0;
        this._releaseInhibitor();
        this._sleepCallbacks = [];
        this._wakeCallbacks = [];
    }
}
