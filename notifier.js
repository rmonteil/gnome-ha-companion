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
     */
    notify(title, body, onActivated) {
        const source = this._getSource();
        let notification;
        if (source.addNotification) {
            notification = new MessageTray.Notification({source, title, body});
            source.addNotification(notification);
        } else {
            notification = new MessageTray.Notification(source, title, body);
            source.showNotification(notification);
        }
        if (onActivated)
            notification.connect('activated', onActivated);
    }

    destroy() {
        this._source?.destroy();
        this._source = null;
    }
}
