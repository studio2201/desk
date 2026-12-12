// SPDX-License-Identifier: GPL-3.0-or-later
// Compositor desktop canvas manager attached to Main.layoutManager._backgroundGroup.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { ExtensionSettings } from '../../core/ui/settings/gsettings.js';
import { DesktopContextMenu } from './context_menu.js';
import {
    clear_canvases, hide_slot_previews, load_desktop_theme, move_tile_to_canvas_point,
    rebuild_canvases, render_all_canvases, show_slot_preview, sync_all_canvases, unload_desktop_theme,
} from './desktop_canvas.js';
import {
    apply_pending_drop_placements, bind_ext_dnd_signals, disconnect_ext_key_sig, prefetch_ext_dnd, setup_drag_monitor,
} from './desktop_dnd.js';
import { refresh_file_manager_cache } from './external_dnd.js';
import { clear_launch_cache } from './files/desktop_launch.js';
import { move_uri_to_target } from './files/file_actions.js';
import { DesktopFileScanner } from './files/file_scanner.js';

const RESCAN_KEYS = Object.freeze(['show-home', 'show-trash', 'show-volumes', 'show-network-volumes', 'show-hidden-files']);
const RELAYOUT_KEYS = Object.freeze([
    'icon-size', 'start-corner', 'arrange-order', 'sort-special-folders', 'show-link-emblem',
    'dark-text-in-labels', 'multi-monitor', 'show-selection-border', 'border-width', 'border-radius', 'border-color-rgba',
]);

const NULL_FIELDS = Object.freeze([
    'stylesheet_file', 'selected_id', 'dragged_entry', 'dragged_tile', 'ext_dnd_source', 'ext_dnd_uris',
    'ext_hover_target', 'drag_monitor', 'ext_dnd_cancellable', 'ext_dnd_pending_drop', '_hovered_drop_tile',
    'scanner', 'context_menu', '_tile_callbacks', 'ext_settings', 'settings',
]);

export class DesktopManager {
    constructor(ext) {
        for (const k of NULL_FIELDS) this[k] = null;
        Object.assign(this, {
            ext, ext_settings: ext.getSettings(), ext_dnd_cancelled: false, ext_dnd_last_mods: 0, ext_key_sig: 0,
            ext_dnd_reading: false, _loading_theme: false, _suppress_pos_sync: false, _rebuild_id: 0,
            _relayout_id: 0, transfer_cancellable: new Gio.Cancellable(), canvases: [], entries: [],
            signals: [], pending_drop_placements: [], fm_cache: { win_map: {} },
        });
        this.settings = new ExtensionSettings(this.ext_settings);
        this.load_theme();
        this.context_menu = new DesktopContextMenu(
            ext, this.settings, () => this.scanner?.scan_now(), this.transfer_cancellable);
        this._tile_callbacks = {
            on_select: (t) => this._select_tile(t),
            on_drag_begin: (t) => {
                Object.assign(this, { dragged_tile: t, dragged_entry: t.entry });
                refresh_file_manager_cache(this.fm_cache);
            },
            on_drag_end: () => {
                this._set_drop_hover_tile(null);
                hide_slot_previews(this.canvases);
                Object.assign(this, { dragged_tile: null, dragged_entry: null });
                this._sync_tile_positions();
            },
            on_context_menu: (t, sx, sy) => this.context_menu?.open_for_tile(t, sx, sy),
            on_tile_drag_over: (t, ext_drag, mods) => {
                hide_slot_previews(this.canvases);
                this._set_drop_hover_tile(t);
                if (!ext_drag) return;
                prefetch_ext_dnd(this);
                Object.assign(this, { ext_dnd_last_mods: mods, ext_hover_target: { kind: 'tile', uri: t.entry.uri } });
            },
            on_drop_into_entry: (s, d, is_copy = false) => {
                this._set_drop_hover_tile(null);
                hide_slot_previews(this.canvases);
                return move_uri_to_target(
                    s.uri, d.uri, () => this.scanner?.schedule_rescan(60), is_copy, this.transfer_cancellable);
            },
        };
        this._rebuild_canvases();
        setup_drag_monitor(this);
        refresh_file_manager_cache(this.fm_cache);
        this.scanner = new DesktopFileScanner(
            this.settings, (entries) => this._on_entries_scanned(entries),
            (id, gicon) => {
                for (const c of this.canvases) c.tiles.get(id)?.icon?.set_gicon(gicon);
            },
            (has_trash) => this._on_trash_changed(has_trash));
        this._bind_signals();
        this.scanner.scan_now();
    }

    _on_trash_changed(has_trash) {
        const tr = this.entries.find((e) => e.id === 'special:trash');
        if (!tr) {
            this.scanner?.schedule_rescan();
            return;
        }
        const gicon = Gio.ThemedIcon.new(has_trash ? 'user-trash-full' : 'user-trash');
        Object.assign(tr, { gicon, size: has_trash ? 1 : 0 });
        for (const c of this.canvases) c.tiles.get('special:trash')?.icon?.set_gicon(gicon);
    }

    _on_entries_scanned(entries) {
        this.entries = entries;
        const ids = new Set(entries.map((e) => e.id));
        this._suppress_pos_sync = true;
        try {
            this.settings.prune_icon_positions(ids);
            if (this.pending_drop_placements.length > 0) apply_pending_drop_placements(this, entries);
        } finally {
            this._suppress_pos_sync = false;
        }
        if (this.dragged_entry && !ids.has(this.dragged_entry.id)) {
            Object.assign(this, { dragged_entry: null, dragged_tile: null });
        }
        this._render_tiles();
    }

    load_theme() {
        this._loading_theme = true;
        this.stylesheet_file = load_desktop_theme(this.ext.path);
        this._loading_theme = false;
    }

    unload_theme() {
        this._loading_theme = true;
        this.stylesheet_file = unload_desktop_theme(this.stylesheet_file);
        this._loading_theme = false;
    }

    _schedule_ui(is_rebuild) {
        if (!is_rebuild && (this._rebuild_id !== 0 || this._relayout_id !== 0)) return;
        const key = is_rebuild ? '_rebuild_id' : '_relayout_id';
        if (is_rebuild) {
            if (this._relayout_id !== 0) GLib.Source.remove(this._relayout_id);
            this._relayout_id = 0;
        }
        if (this[key] !== 0) GLib.Source.remove(this[key]);
        this[key] = is_rebuild ? GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._rebuild_id = 0;
            this._rebuild_canvases();
            this._render_tiles();
            return GLib.SOURCE_REMOVE;
        }) : GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._relayout_id = 0;
            this._render_tiles();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this[key], is_rebuild ? '[seabed] rebuild-debounce' : '[seabed] relayout-coalesce');
    }

    _bind_signals() {
        const sub = (o, s, fn) => this.signals.push([o, o.connect(s, fn)]);
        for (const k of RESCAN_KEYS) sub(this.ext_settings, `changed::${k}`, () => this.scanner?.schedule_rescan(50));
        for (const k of RELAYOUT_KEYS) {
            sub(this.ext_settings, `changed::${k}`, () => this._schedule_ui(k === 'multi-monitor'));
        }
        sub(this.ext_settings, 'changed::icon-positions', () => {
            if (!this._suppress_pos_sync && this._relayout_id === 0 && this._rebuild_id === 0) {
                this._sync_tile_positions();
            }
        });
        for (const [obj, sig] of [[Main.layoutManager, 'monitors-changed'], [global.display, 'workareas-changed']]) {
            sub(obj, sig, () => this._schedule_ui(true));
        }
        const theme_ctx = St.ThemeContext.get_for_stage(global.stage);
        sub(theme_ctx, 'changed', () => {
            if (this._loading_theme || !this.stylesheet_file) return;
            if (theme_ctx.get_theme()?.get_custom_stylesheets().some((f) => f.equal(this.stylesheet_file))) return;
            this.unload_theme();
            this.load_theme();
        });
        bind_ext_dnd_signals(this, sub);
    }

    _set_drop_hover_tile(next_tile) {
        if (this._hovered_drop_tile === next_tile) return;
        this._hovered_drop_tile?.set_drop_hover(false);
        this._hovered_drop_tile = next_tile;
        this._hovered_drop_tile?.set_drop_hover(true);
    }

    _rebuild_canvases() {
        Object.assign(this, { dragged_tile: null, dragged_entry: null, _hovered_drop_tile: null });
        rebuild_canvases(this.canvases, this.settings, {
            on_drag_over: (canvas, ext, tx, ty, mods) => {
                this._set_drop_hover_tile(null);
                const snapped = show_slot_preview(this.canvases, this.settings, canvas, tx, ty);
                if (!ext) return;
                prefetch_ext_dnd(this);
                Object.assign(this, {
                    ext_dnd_last_mods: mods,
                    ext_hover_target: { kind: 'canvas', local_wa: canvas.local_wa, col: snapped.col, row: snapped.row },
                });
            },
            on_accept_drop: (src, wa, tx, ty) => {
                this._set_drop_hover_tile(null);
                return move_tile_to_canvas_point(this.canvases, this.settings, this.entries, src, wa, tx, ty);
            },
            on_clear_selection: () => this._select_tile(null),
            on_bg_context_menu: (x, y) => this.context_menu?.open_for_background(x, y),
            on_bg_primary_click: () => {
                this._select_tile(null);
                this.context_menu?.close();
            },
        });
    }

    _select_tile(target_tile) {
        const [prev_id, next_id] = [this.selected_id, target_tile ? target_tile.entry.id : null];
        if (prev_id === next_id) return;
        this.selected_id = next_id;
        for (const c of this.canvases) {
            if (prev_id) c.tiles.get(prev_id)?.set_selected(false);
            if (next_id) c.tiles.get(next_id)?.set_selected(true);
        }
    }

    _sync_tile_positions() {
        sync_all_canvases(this.canvases, this.entries, this.settings);
    }

    _render_tiles() {
        render_all_canvases(this.canvases, this.entries, this.settings, this.selected_id, this._tile_callbacks);
    }

    destroy() {
        for (const k of ['_rebuild_id', '_relayout_id']) {
            if (this[k] !== 0) GLib.Source.remove(this[k]);
            this[k] = 0;
        }
        if (this.drag_monitor) DND.removeDragMonitor(this.drag_monitor);
        disconnect_ext_key_sig(this);
        this.ext_dnd_cancellable?.cancel();
        this.transfer_cancellable?.cancel();
        for (const [obj, id] of this.signals) {
            try {
                obj.disconnect(id);
            } catch (err) {
                console.warn(`[seabed] disconnect ${id}: ${err.message}`);
            }
        }
        this.signals.length = 0;
        this.scanner?.destroy();
        this.context_menu?.destroy();
        this.settings?.destroy();
        clear_canvases(this.canvases);
        clear_launch_cache();
        this.unload_theme();
        this.entries.length = 0;
        this.pending_drop_placements.length = 0;
        for (const k of NULL_FIELDS) this[k] = null;
        this.ext_dnd_reading = false;
    }
}
