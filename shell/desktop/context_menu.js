// SPDX-License-Identifier: GPL-3.0-or-later
// Native GNOME Shell PopupMenu for Seabed desktop icons, file operations, and background actions.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { parse_uri_list } from '../../core/desktop/desktop_grid.js';
import { MAX_TRASH_PROBES, resolve_desktop_dir_path } from './file_scanner.js';
import {
    create_new_folder_async, empty_trash_async, launch_settings_panel, open_dir_in_terminal,
    open_uri_with_ctx, set_desktop_file_trusted, transfer_uris_async,
} from './file_actions.js';
import { launch_desktop_entry } from './icon_tile.js';

const DND_MIME_TYPES = Object.freeze(['text/uri-list', 'x-special/gnome-icon-list']);
const DND_DECODER = new TextDecoder('utf-8');
const SORT_MENU_OPTIONS = Object.freeze([
    ['NAME', 'Name (A -> Z)'],
    ['DESCENDINGNAME', 'Name (Z -> A)'],
    ['MODIFIEDTIME', 'Modified Time'],
    ['KIND', 'Kind / Type'],
    ['SIZE', 'File Size'],
]);

export function is_drop_target_entry(entry) {
    return Boolean(entry &&
        (entry.kind === 'folder' || entry.kind === 'home' || entry.kind === 'volume' || entry.kind === 'trash'));
}

export function move_uris_to_target(source_uris, target_uri, on_done, is_copy = false) {
    return transfer_uris_async(source_uris, target_uri, Boolean(is_copy), on_done);
}

export function move_uri_to_target(source_uri, target_uri, on_done, is_copy = false) {
    return transfer_uris_async([source_uri], target_uri, Boolean(is_copy), on_done).length > 0;
}

export function read_external_dnd_uris(src_snapshot, on_uris, cancel = null) {
    const finish_bytes = (bytes) => {
        if (cancel?.is_cancelled()) return;
        const uris = bytes ? parse_uri_list(DND_DECODER.decode(bytes.toArray())) : [];
        on_uris(uris);
    };
    const try_transfer = () => {
        if (cancel?.is_cancelled()) return;
        try {
            const sel = global.display?.get_selection?.(), dnd_t = Meta.SelectionType.SELECTION_DND;
            if (!sel || typeof sel.transfer_async !== 'function') { on_uris([]); return; }
            const mimes = sel.get_mimetypes?.(dnd_t) || [], mime = DND_MIME_TYPES.find((m) => mimes.includes(m));
            if (!mime) { on_uris([]); return; }
            const out = Gio.MemoryOutputStream.new_resizable();
            sel.transfer_async(dnd_t, mime, -1, out, cancel, (s, res) => {
                try {
                    s.transfer_finish(res);
                    const bytes = out.steal_as_bytes();
                    out.close_async(GLib.PRIORITY_DEFAULT, null, null);
                    finish_bytes(bytes);
                } catch (_e) { on_uris([]); }
            });
        } catch (_e2) { on_uris([]); }
    };
    try {
        if (src_snapshot && typeof src_snapshot.read_async === 'function') {
            const mimes = src_snapshot.get_mimetypes?.() || [];
            const mime = DND_MIME_TYPES.find((m) => mimes.includes(m)) || DND_MIME_TYPES[0];
            src_snapshot.read_async(mime, cancel, (s, res) => {
                if (cancel?.is_cancelled()) return;
                try {
                    const inp = s.read_finish(res), out = Gio.MemoryOutputStream.new_resizable();
                    const flags = Gio.OutputStreamSpliceFlags.CLOSE_SOURCE | Gio.OutputStreamSpliceFlags.CLOSE_TARGET;
                    out.splice_async(inp, flags, GLib.PRIORITY_DEFAULT, cancel, (o, sres) => {
                        try { o.splice_finish(sres); finish_bytes(o.steal_as_bytes()); } catch (_e) { try_transfer(); }
                    });
                } catch (_e2) { try_transfer(); }
            });
            return;
        }
    } catch (_e3) { /* fallback */ }
    try_transfer();
}

export class DesktopContextMenu {
    constructor(ext, settings, on_refresh) {
        this.ext = ext; this.settings = settings; this.on_refresh = on_refresh;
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
        const rx = Math.round(x), ry = Math.round(y);
        this.anchor.set_position(rx, ry);
        Main.layoutManager?.setDummyCursorGeometry?.(rx, ry, 0, 0);
    }
    open_for_tile(tile, x, y) {
        const entry = tile.entry;
        this.menu.removeAll(); this._move_anchor(x, y);
        if (entry.is_desktop_launcher && !entry.trusted && entry.path) {
            this._add_item('Allow Launching', () => set_desktop_file_trusted(entry.path, () => this.on_refresh?.()));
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
            this._add_item('Move to Trash',
                () => Gio.File.new_for_uri(entry.uri).trash_async(GLib.PRIORITY_DEFAULT, null, () => this.on_refresh?.()));
        }
        if (entry.kind === 'trash') {
            this._add_item('Empty Trash', () => empty_trash_async(MAX_TRASH_PROBES, () => this.on_refresh?.()));
        }
        if (entry.kind === 'volume' && entry.mount) {
            this._add_item('Unmount', () => {
                try { entry.mount.unmount_with_operation(Gio.MountUnmountFlags.NONE, null, null, () => this.on_refresh?.()); }
                catch (_e) { /* ignore */ }
            });
        }
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._append_common_footer();
        this.menu.open(true);
    }
    open_for_background(x, y) {
        this.menu.removeAll(); this._move_anchor(x, y);
        const desk_path = resolve_desktop_dir_path(), desk_uri = Gio.File.new_for_path(desk_path).get_uri();
        this._add_item('New Folder on Desktop', () => create_new_folder_async(desk_path, () => this.on_refresh?.()));
        this._add_item('Open in Files', () => open_uri_with_ctx(desk_uri));
        this._add_item('Open in Terminal', () => open_dir_in_terminal(desk_path));
        const sort_sub = new PopupMenu.PopupSubMenuMenuItem('Sort Desktop By'), active_order = this.settings.arrange_order();
        for (const [code, label] of SORT_MENU_OPTIONS) {
            const item = sort_sub.menu.addAction(label,
                () => { this.settings.clear_icon_positions(); this.settings.set_arrange_order(code); });
            if (typeof item.setOrnament === 'function') {
                const mark = code === active_order ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE;
                item.setOrnament(mark);
            }
        }
        this.menu.addMenuItem(sort_sub);
        if (this.settings.show_trash()) {
            this._add_item('Empty Trash', () => empty_trash_async(MAX_TRASH_PROBES, () => this.on_refresh?.()));
        }
        this._add_item('Arrange All Icons to Grid', () => this.settings.clear_icon_positions());
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._add_item('Change Background…', () => launch_settings_panel('background'));
        this._add_item('Display Settings', () => launch_settings_panel('display'));
        this._append_common_footer();
        this.menu.open(true);
    }
    _append_common_footer() {
        this._add_item('Refresh Desktop Icons', () => this.on_refresh?.());
        this._add_item('Seabed Settings & About…', () => { try { this.ext.openPreferences(); } catch (_e) { /* ignore */ } });
    }
    _add_item(label, callback) {
        const item = new PopupMenu.PopupMenuItem(label);
        item.connect('activate', () => { this.menu.close(); callback(); });
        this.menu.addMenuItem(item);
        return item;
    }
    close() { if (this.menu) this.menu.close(); }
    destroy() {
        if (this.menu) { this.menu.close(); this.menu.destroy(); this.menu = null; }
        this.menu_manager = null;
        if (this.anchor) { this.anchor.destroy(); this.anchor = null; }
    }
}
