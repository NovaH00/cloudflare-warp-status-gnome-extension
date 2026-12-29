/* extension.js
 *
 * Shows the Cloudflare WARP (warp-cli) connection status in the GNOME Shell
 * top bar and connection details in a tooltip on hover.
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    buildMenuStatusText,
    buildTooltipText,
    fetchDetails,
    fetchStatus,
    runCommand,
    warpCliPath,
} from './warp.js';

const POLL_INTERVAL_SECONDS = 5;

const STATE_ASSETS = {
    connected: 'cloudflared.svg',
    connecting: 'cloudflared-dark.svg',
    disconnected: 'cloudflared-dark.svg',
    error: 'cloudflared-dark.svg',
};

const STATE_OPACITY = {
    connected: 255,
    connecting: 128,
    disconnected: 255,
    error: 128,
};

// ---------------------------------------------------------------------------
// Hover tooltip
// ---------------------------------------------------------------------------

class Tooltip {
    constructor(anchor) {
        this._anchor = anchor;

        this._box = new St.BoxLayout({
            style_class: 'warp-tooltip',
            vertical: true,
            reactive: false,
            can_focus: false,
            visible: false,
        });
        this._label = new St.Label({
            style_class: 'warp-tooltip-label',
            text: '',
        });
        this._box.add_child(this._label);

        Main.layoutManager.uiGroup.add_child(this._box);
    }

    get visible() {
        return this._box?.visible ?? false;
    }

    show(text) {
        if (!this._box)
            return;
        this._label.set_text(text);
        this._box.show();
        this._reposition();
    }

    hide() {
        this._box?.hide();
    }

    _reposition() {
        const [ax, ay] = this._anchor.get_transformed_position();
        const [aw, ah] = this._anchor.get_transformed_size();
        const [, width] = this._box.get_preferred_width(-1);

        let x = Math.round(ax + aw / 2 - width / 2);
        const y = Math.round(ay + ah + 6);

        const monitor = Main.layoutManager.findMonitorForActor(this._anchor);
        if (monitor) {
            const maxX = monitor.x + monitor.width - width - 4;
            x = Math.max(monitor.x + 4, Math.min(x, maxX));
        }

        this._box.set_position(x, y);
    }

    destroy() {
        if (this._label) {
            this._label.destroy();
            this._label = null;
        }
        if (this._box) {
            this._box.destroy();
            this._box = null;
        }
    }
}

// ---------------------------------------------------------------------------
// Panel indicator
// ---------------------------------------------------------------------------

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(dir) {
        super._init(0.0, 'Cloudflare WARP Status');

        this._destroyed = false;
        this._refreshing = false;
        this._hovered = false;
        this._pollId = 0;
        this._refreshLaterId = 0;
        this._cancellable = null;
        this._status = null;
        this._details = null;
        this._enterId = 0;
        this._leaveId = 0;
        this._menuOpenId = 0;
        this._toggleActivateId = 0;

        const assetsDir = dir.get_child('assets');
        this._stateIcons = {};
        for (const [state, assetName] of Object.entries(STATE_ASSETS)) {
            const file = assetsDir.get_child(assetName);
            this._stateIcons[state] = new Gio.FileIcon({file});
        }

        this._icon = new St.Icon({
            gicon: this._stateIcons.disconnected,
            style_class: 'system-status-icon warp-icon',
        });
        this.add_child(this._icon);

        this._statusItem = new PopupMenu.PopupMenuItem('Checking status…', {
            reactive: false,
        });
        this.menu.addMenuItem(this._statusItem);

        this._hintItem = new PopupMenu.PopupMenuItem('', {
            reactive: false,
            style_class: 'warp-menu-hint',
        });
        this._hintItem.visible = false;
        this.menu.addMenuItem(this._hintItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._toggleItem = new PopupMenu.PopupMenuItem('Connect');
        this._toggleActivateId = this._toggleItem.connect('activate',
            () => this._toggleConnection());
        this.menu.addMenuItem(this._toggleItem);

        this._tooltip = new Tooltip(this);

        this._enterId = this.connect('enter-event', () => {
            this._hovered = true;
            this._tooltip.show(buildTooltipText(this._status, this._details));
            this._refresh();
            return Clutter.EVENT_PROPAGATE;
        });
        this._leaveId = this.connect('leave-event', () => {
            this._hovered = false;
            this._tooltip.hide();
            return Clutter.EVENT_PROPAGATE;
        });
        this._menuOpenId = this.menu.connect('open-state-changed', (menu, isOpen) => {
            if (isOpen)
                this._tooltip.hide();
        });

        this._apply();
        this._startPolling();
    }

    _startPolling() {
        if (this._pollId)
            return;
        this._refresh();
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            POLL_INTERVAL_SECONDS, () => {
                this._refresh();
                return GLib.SOURCE_CONTINUE;
            });
    }

    _stopPolling() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
    }

    async _refresh() {
        if (this._refreshing || this._destroyed)
            return;
        this._refreshing = true;

        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        try {
            const status = await fetchStatus(cancellable);
            let details = null;
            if (status.state === 'connected')
                details = await fetchDetails(cancellable);

            if (this._destroyed)
                return;

            this._status = status;
            this._details = details;
            this._apply();
        } catch (e) {
            if (!cancellable.is_cancelled())
                console.error(`cloudflare-warp-status: ${e.message ?? e}`);
        } finally {
            if (this._cancellable === cancellable)
                this._cancellable = null;
            this._refreshing = false;
        }
    }

    _apply() {
        const state = this._status?.state ?? 'disconnected';

        this._icon.gicon = this._stateIcons[state] ?? this._stateIcons.disconnected;
        this._icon.opacity = STATE_OPACITY[state] ?? 255;

        this._statusItem.label.text = buildMenuStatusText(this._status);

        const hint = this._status?.hint;
        this._hintItem.label.text = hint ?? '';
        this._hintItem.visible = Boolean(hint);

        const active = state === 'connected' || state === 'connecting';
        this._toggleItem.label.text = active ? 'Disconnect' : 'Connect';
        this._toggleItem.setSensitive(Boolean(this._status) && state !== 'error');

        if (this._hovered && this._tooltip?.visible)
            this._tooltip.show(buildTooltipText(this._status, this._details));
    }

    async _toggleConnection() {
        const cli = warpCliPath();
        if (!cli)
            return;

        const active = this._status?.state === 'connected' ||
            this._status?.state === 'connecting';
        const command = active ? 'disconnect' : 'connect';

        try {
            await runCommand([cli, command]);
        } catch (e) {
            console.error(`cloudflare-warp-status: ${command} failed: ${e.message ?? e}`);
        }

        if (this._destroyed)
            return;

        // Give the daemon a moment to settle, then refresh.
        if (this._refreshLaterId) {
            GLib.source_remove(this._refreshLaterId);
            this._refreshLaterId = 0;
        }
        this._refreshLaterId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this._refreshLaterId = 0;
            if (!this._destroyed)
                this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        this._destroyed = true;
        this._stopPolling();

        if (this._refreshLaterId) {
            GLib.source_remove(this._refreshLaterId);
            this._refreshLaterId = 0;
        }

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._toggleActivateId) {
            this._toggleItem.disconnect(this._toggleActivateId);
            this._toggleActivateId = 0;
        }
        if (this._menuOpenId) {
            this.menu.disconnect(this._menuOpenId);
            this._menuOpenId = 0;
        }
        if (this._enterId) {
            this.disconnect(this._enterId);
            this._enterId = 0;
        }
        if (this._leaveId) {
            this.disconnect(this._leaveId);
            this._leaveId = 0;
        }

        this._tooltip?.destroy();
        this._tooltip = null;

        super.destroy();
    }
});

export default class CloudflareWarpStatusExtension extends Extension {
    enable() {
        this._indicator = new Indicator(this.dir);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
