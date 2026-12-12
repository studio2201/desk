// SPDX-License-Identifier: GPL-3.0-or-later
// Native GNOME Shell PopupMenu for Seabed desktop icons, file operations, and background actions.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { resolve_desktop_dir_path } from './files/desktop_entries.js';
import {
    launch_desktop_entry, launch_settings_panel, open_dir_in_terminal,
    open_uri_with_ctx, set_desktop_file_trusted,
} from './files/desktop_launch.js';
import { create_new_folder_async, empty_trash_async } from './files/file_actions.js';
import { MAX_TRASH_PROBES } from './files/file_scanner.js';

const SORT_MENU_OPTIONS = Object.freeze([
    ['NAME', 'Name (A -> Z)'],
    ['DESCENDINGNAME', 'Name (Z -> A)'],
    ['MODIFIEDTIME', 'Modified Time'],
    ['KIND', 'Kind / Type'],
    ['SIZE', 'File Size'],
]);

export class DesktopContextMenu {
    constructor(ext, settings, on_refresh, cancel = null) {
        this.ext = ext;
        this.settings = settings;
        this.on_refresh = on_refresh;
        this.cancel = cancel;
        this.anchor = new St.Widget({ width: 1, height: 1, opacity: 0, reactive: false });
        Main.uiGroup.add_child(this.anchor);
        this.menu = new PopupMenu.PopupMenu(this.anchor, 0.0, St.Side.TOP);
        Main.uiGroup.add_child(this.menu.actor);
        this.menu.actor.hide();
        this.menu_manager = new PopupMenu.PopupMenuManager(this.anchor);
        this.menu_manager.addMenu(this.menu);
    }

    _move_anchor(x, y) {
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        this.anchor.set_position(Math.round(x), Math.round(y));
    }

    open_for_tile(tile, x, y) {
        const entry = tile.entry;
        this.menu.removeAll();
        this._move_anchor(x, y);
        if (entry.is_desktop_launcher && !entry.trusted && entry.path) {
            this._add_item('Allow Launching',
                () => set_desktop_file_trusted(entry.path, () => this.on_refresh?.(), this.cancel));
        } else {
            this._add_item(`Open "${entry.name}"`, () => launch_desktop_entry(entry));
        }
        const parent_uri = Gio.File.new_for_path(resolve_desktop_dir_path()).get_uri();
        const files_uri = (entry.is_special || entry.kind === 'folder') ? entry.uri : parent_uri;
        this._add_item('Open in Files', () => open_uri_with_ctx(files_uri));
        if ((entry.kind === 'folder' || entry.kind === 'home' || entry.kind === 'volume') && entry.path) {
            this._add_item('Open in Terminal', () => open_dir_in_terminal(entry.path));
        }
        if (!entry.is_special && entry.uri) {
            this._add_item('Move to Trash', () => {
                Gio.File.new_for_uri(entry.uri).trash_async(GLib.PRIORITY_DEFAULT, this.cancel, (f, res) => {
                    try {
                        f.trash_finish(res);
                    } catch (err) {
                        if (this.cancel?.is_cancelled()) return;
                        console.warn(`[seabed] Failed to move ${entry.uri} to trash: ${err.message}`);
                    }
                    if (!this.cancel?.is_cancelled()) this.on_refresh?.();
                });
            });
        }
        if (entry.kind === 'trash') {
            this._add_item('Empty Trash',
                () => empty_trash_async(MAX_TRASH_PROBES, () => this.on_refresh?.(), this.cancel));
        }
        if (entry.kind === 'volume' && entry.mount) {
            this._add_item('Unmount', () => {
                try {
                    entry.mount.unmount_with_operation(Gio.MountUnmountFlags.NONE, null, this.cancel, (m, res) => {
                        try {
                            m.unmount_with_operation_finish(res);
                        } catch (err) {
                            if (this.cancel?.is_cancelled()) return;
                            console.warn(`[seabed] Failed to unmount ${entry.name}: ${err.message}`);
                        }
                        if (!this.cancel?.is_cancelled()) this.on_refresh?.();
                    });
                } catch (err) {
                    console.warn(`[seabed] Failed to start unmount for ${entry.name}: ${err.message}`);
                }
            });
        }
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._append_common_footer();
        this.menu.open();
    }

    open_for_background(x, y) {
        this.menu.removeAll();
        this._move_anchor(x, y);
        const desk_path = resolve_desktop_dir_path();
        const desk_uri = Gio.File.new_for_path(desk_path).get_uri();
        this._add_item('New Folder on Desktop',
            () => create_new_folder_async(desk_path, () => this.on_refresh?.(), this.cancel));
        this._add_item('Open in Files', () => open_uri_with_ctx(desk_uri));
        this._add_item('Open in Terminal', () => open_dir_in_terminal(desk_path));
        const sort_sub = new PopupMenu.PopupSubMenuMenuItem('Sort Desktop By');
        const active_order = this.settings.arrange_order();
        for (const [code, label] of SORT_MENU_OPTIONS) {
            const item = sort_sub.menu.addAction(label, () => {
                this.settings.clear_icon_positions();
                this.settings.set_arrange_order(code);
            });
            item.setOrnament(code === active_order ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
        }
        this.menu.addMenuItem(sort_sub);
        if (this.settings.show_trash()) {
            this._add_item('Empty Trash',
                () => empty_trash_async(MAX_TRASH_PROBES, () => this.on_refresh?.(), this.cancel));
        }
        this._add_item('Arrange All Icons to Grid', () => this.settings.clear_icon_positions());
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._add_item('Change Background…', () => launch_settings_panel('background'));
        this._add_item('Display Settings', () => launch_settings_panel('display'));
        this._append_common_footer();
        this.menu.open();
    }

    _append_common_footer() {
        this._add_item('Refresh Desktop Icons', () => this.on_refresh?.());
        this._add_item('Seabed Settings & About…', () => {
            try {
                this.ext.openPreferences();
            } catch (err) {
                console.warn(`[seabed] Failed to open Seabed preferences: ${err.message}`);
            }
        });
    }

    _add_item(label, callback) {
        const item = new PopupMenu.PopupMenuItem(label);
        item.connect('activate', () => {
            this.menu.close();
            callback();
        });
        this.menu.addMenuItem(item);
    }

    close() {
        this.menu?.close();
    }

    destroy() {
        if (this.menu) {
            this.menu.destroy();
            this.menu = null;
        }
        this.menu_manager = null;
        if (this.anchor) {
            this.anchor.destroy();
            this.anchor = null;
        }
        this.ext = null;
        this.settings = null;
        this.on_refresh = null;
        this.cancel = null;
    }
}
