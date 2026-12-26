// SPDX-License-Identifier: GPL-3.0-or-later
// Native GNOME Shell PopupMenu and action dispatcher for Desk desktop icons and background actions.

import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {
    delete_entries_permanently_async, has_pasteable_clipboard, paste_from_clipboard_async,
    trash_entries_async, write_files_to_clipboard,
} from './files/clipboard_ops.js';
import { resolve_desktop_dir_path } from './files/desktop_entries.js';
import {
    launch_desktop_entry, launch_settings_panel, open_dir_in_terminal,
    open_uri_with_ctx, set_desktop_file_trusted,
} from './files/desktop_launch.js';
import { create_new_folder_async, empty_trash_async } from './files/file_actions.js';
import {
    close_all_dialogs, open_confirm_delete_dialog, open_properties_dialog, open_rename_dialog,
} from './files/file_dialogs.js';
import { MAX_TRASH_PROBES } from './files/file_scanner.js';

const SORT_MENU_OPTIONS = Object.freeze([
    ['NAME', 'Name (A -> Z)'], ['DESCENDINGNAME', 'Name (Z -> A)'],
    ['MODIFIEDTIME', 'Modified Time'], ['KIND', 'Kind / Type'], ['SIZE', 'File Size'],
]);

export class DesktopContextMenu {
    constructor(ext, settings, on_refresh, cancel = null, selection = null, get_entries = null) {
        Object.assign(this, { ext, settings, on_refresh, cancel, selection, _get_entries: get_entries });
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

    _migrate_renamed_slot(old_id, new_id) {
        if (old_id !== new_id) {
            const map = this.settings.icon_positions();
            if (map[old_id]) {
                map[new_id] = map[old_id];
                delete map[old_id];
                this.settings.set_icon_positions(map);
            }
        }
        this.selection?.select_only(new_id);
    }

    run_action(action, anchor_entry = null) {
        const sel = this.selection?.get_selected_entries() || [];
        const active = sel.length > 0 ? sel : (anchor_entry ? [anchor_entry] : []);
        const files = active.filter((e) => e && !e.is_special && e.uri);
        const on_done = () => {
            if (!this.cancel?.is_cancelled()) this.on_refresh?.();
        };
        if (action === 'copy') return write_files_to_clipboard('copy', files.map((e) => e.uri));
        if (action === 'cut') return write_files_to_clipboard('cut', files.map((e) => e.uri));
        if (action === 'paste') {
            if (anchor_entry?.kind === 'trash') return false;
            let dir = resolve_desktop_dir_path();
            if (anchor_entry?.kind === 'volume') {
                dir = anchor_entry.uri ? Gio.File.new_for_uri(anchor_entry.uri) : (anchor_entry.path || dir);
            } else if (anchor_entry && (anchor_entry.kind === 'folder' || anchor_entry.kind === 'home')) {
                dir = anchor_entry.path || (anchor_entry.uri ? Gio.File.new_for_uri(anchor_entry.uri) : dir);
            }
            paste_from_clipboard_async(dir, this.cancel, on_done);
            return true;
        }
        if (action === 'select-all') { this.selection?.select_all(); return true; }
        if (action === 'rename') {
            const target = active.length === 1 && !active[0].is_special ? active[0] : null;
            if (!target) return false;
            const base_of = (e) => (e.path ? e.path.split('/').pop() : e.name);
            const names = new Set((this._get_entries?.() || []).filter((e) => !e.is_special).map(base_of));
            open_rename_dialog(target, names, this.cancel,
                (oid, nid) => this._migrate_renamed_slot(oid, nid), (nid) => this.on_refresh?.(nid));
            return true;
        }
        if (action === 'trash') {
            if (files.length === 0) return false;
            trash_entries_async(files, this.cancel, on_done);
            return true;
        }
        if (action === 'delete-permanent') {
            if (files.length === 0) return false;
            open_confirm_delete_dialog(files, (t) => delete_entries_permanently_async(t, this.cancel, on_done));
            return true;
        }
        if (action === 'properties') {
            const target = anchor_entry || (active.length === 1 ? active[0] : null);
            if (target) open_properties_dialog(target, this.cancel);
            return Boolean(target);
        }
        if (action === 'escape') { this.close(); this.selection?.clear(); return true; }
        return false;
    }

    _add_unmount_item(entry) {
        this._add_item('Unmount', () => {
            try {
                entry.mount.unmount_with_operation(Gio.MountUnmountFlags.NONE, null, this.cancel, (m, res) => {
                    try {
                        m.unmount_with_operation_finish(res);
                    } catch (err) {
                        if (this.cancel?.is_cancelled()) return;
                        console.warn(`[desk] Failed to unmount ${entry.name}: ${err.message}`);
                    }
                    if (!this.cancel?.is_cancelled()) this.on_refresh?.();
                });
            } catch (err) {
                console.warn(`[desk] Failed to start unmount for ${entry.name}: ${err.message}`);
            }
        });
    }

    _add_tile_clipboard_items(entry, multi, file_sel) {
        if (multi) {
            if (file_sel.length === 0) return;
            this._add_item(`Copy (${file_sel.length} Items)`, () => this.run_action('copy'));
            this._add_item(`Cut (${file_sel.length} Items)`, () => this.run_action('cut'));
            this._add_item(`Move ${file_sel.length} Items to Trash`, () => this.run_action('trash'));
            return;
        }
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        if (!entry.is_special && entry.uri) {
            this._add_item('Copy', () => this.run_action('copy', entry));
            this._add_item('Cut', () => this.run_action('cut', entry));
        }
        if (entry.kind !== 'trash') {
            const paste_item = this._add_item('Paste', () => this.run_action('paste', entry));
            paste_item.setSensitive(has_pasteable_clipboard());
        }
        if (!entry.is_special && entry.uri) {
            this._add_item('Rename…', () => this.run_action('rename', entry));
            this._add_item('Move to Trash', () => this.run_action('trash', entry));
        }
    }

    open_for_tile(tile, x, y) {
        const entry = tile.entry;
        const sel = this.selection?.get_selected_entries() || [entry];
        const multi = sel.length > 1 && Boolean(this.selection?.has(entry.id));
        const file_sel = (multi ? sel : [entry]).filter((e) => e && !e.is_special && e.uri);
        this.menu.removeAll();
        this._move_anchor(x, y);
        if (!multi) {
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
        }
        this._add_tile_clipboard_items(entry, multi, file_sel);
        if (!multi && entry.kind === 'trash') {
            this._add_item('Empty Trash',
                () => empty_trash_async(MAX_TRASH_PROBES, () => this.on_refresh?.(), this.cancel));
        }
        if (!multi && entry.kind === 'volume' && entry.mount) this._add_unmount_item(entry);
        if (!multi) this._add_item('Properties…', () => this.run_action('properties', entry));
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
        const paste_item = this._add_item('Paste', () => this.run_action('paste'));
        paste_item.setSensitive(has_pasteable_clipboard());
        this._add_item('Select All', () => this.run_action('select-all'));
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
        this._add_item('Desk Settings & About…', () => {
            try {
                this.ext.openPreferences();
            } catch (err) {
                console.warn(`[desk] Failed to open Desk preferences: ${err.message}`);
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
        return item;
    }

    close() {
        this.menu?.close();
    }

    destroy() {
        close_all_dialogs();
        if (this.menu) {
            this.menu.destroy();
            this.menu = null;
        }
        this.menu_manager = null;
        if (this.anchor) {
            this.anchor.destroy();
            this.anchor = null;
        }
        Object.assign(this, { ext: null, settings: null, on_refresh: null, cancel: null, selection: null, _get_entries: null });
    }
}
