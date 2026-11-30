// SPDX-License-Identifier: GPL-2.0-or-later
//
// Desktop notifications from a "Home Assistant" source in the message tray.
// It belongs to the extension rather than to the indicator, so it is not
// destroyed while GNOME Shell itself shuts down.

import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

export class Notifier {
    /** @param {Gio.Icon} gicon icon of the notification source */
    constructor(gicon) {
        this._gicon = gicon;
        this._source = null;
        this._tagged = new Map();
    }

    _getSource() {
        if (this._source)
            return this._source;

        const gicon = this._gicon;
        // GNOME 46 changed the MessageTray constructors to take objects.
        if (MessageTray.Source.prototype.addNotification) {
            this._source = new MessageTray.Source({title: 'Home Assistant', icon: gicon});
        } else {
            this._source = new MessageTray.Source('Home Assistant', null);
            this._source.createIcon = size => new St.Icon({gicon, icon_size: size});
        }
        this._source.connect('destroy', () => {
            this._source = null;
        });
        Main.messageTray.add(this._source);
        return this._source;
    }

    /**
     * @param {string} title
     * @param {string} body
     * @param {Function} [onActivated] called when the notification is clicked
     * @param {object} [options]
     * @param {{label: string, callback: Function}[]} [options.actions] buttons
     * @param {string} [options.tag] a new notification with the same tag
     *   replaces this one, and remove(tag) closes it
     * @returns {MessageTray.Notification}
     */
    notify(title, body, onActivated, {actions = [], tag = null} = {}) {
        if (tag)
            this.remove(tag);
        const source = this._getSource();
        let notification;
        if (source.addNotification)
            notification = new MessageTray.Notification({source, title, body});
        else
            notification = new MessageTray.Notification(source, title, body);
        for (const {label, callback} of actions)
            notification.addAction(label, callback);
        if (onActivated)
            notification.connect('activated', onActivated);
        if (tag) {
            this._tagged.set(tag, notification);
            notification.connect('destroy', () => {
                if (this._tagged.get(tag) === notification)
                    this._tagged.delete(tag);
            });
        }
        if (source.addNotification)
            source.addNotification(notification);
        else
            source.showNotification(notification);
        return notification;
    }

    /** Closes the notification shown with this tag. */
    remove(tag) {
        const notification = this._tagged.get(tag);
        this._tagged.delete(tag);
        notification?.destroy();
    }

    destroy() {
        this._source?.destroy();
        this._source = null;
    }
}
