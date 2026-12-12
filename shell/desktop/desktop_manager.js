// SPDX-License-Identifier: GPL-3.0-or-later
// Compositor desktop canvas manager attached to Main.layoutManager._backgroundGroup.

import Gio from 'gi://Gio';
import St from 'gi://St';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { compute_grid_positions, resolve_tile_slot_drop, snap_pixel_to_slot } from '../../core/desktop/desktop_grid.js';
import { sort_desktop_entries } from '../../core/desktop/entry_rules.js';
import { ExtensionSettings } from '../../core/ui/settings/gsettings.js';
import { compute_cell_dimensions } from '../../core/ui/tile_style.js';
import { DesktopContextMenu } from './context_menu.js';
import {
    clear_canvases, clear_drop_previews, hide_slot_previews, rebuild_canvases, render_canvas_tiles,
    show_slot_preview, sync_canvas_tile_positions,
} from './desktop_canvas.js';
import {
    bind_ext_dnd_signals, disconnect_ext_key_sig, prefetch_ext_dnd, setup_drag_monitor,
} from './desktop_dnd.js';
import { refresh_file_manager_cache } from './external_dnd.js';
import { move_uri_to_target } from './files/file_actions.js';
import { DesktopFileScanner } from './files/file_scanner.js';

const RESCAN_KEYS = Object.freeze(['show-home', 'show-trash', 'show-volumes', 'show-network-volumes', 'show-hidden-files']);
const RELAYOUT_KEYS = Object.freeze([
    'icon-size', 'start-corner', 'arrange-order', 'sort-special-folders', 'show-link-emblem',
    'dark-text-in-labels', 'multi-monitor', 'show-selection-border', 'border-width', 'border-radius', 'border-color-rgba',
]);

export class DesktopManager {
    constructor(ext) {
        Object.assign(this, {
            ext, ext_settings: ext.getSettings(), stylesheet_file: null, selected_id: null,
            dragged_entry: null, dragged_tile: null, ext_dnd_source: null, ext_dnd_uris: null,
            ext_hover_target: null, drag_monitor: null, ext_dnd_cancellable: null, ext_dnd_pending_drop: null,
            ext_dnd_cancelled: false, ext_dnd_last_mods: 0, ext_key_sig: 0,
            _hovered_drop_tile: null, _loading_theme: false,
            canvases: [], entries: [], signals: [], fm_cache: { win_map: {}, locs: [] },
        });
        this.ext_dnd_reading = false;
        this.settings = new ExtensionSettings(this.ext_settings);
        this.load_theme();
        this.context_menu = new DesktopContextMenu(ext, this.settings, () => this.scanner?.scan_now());
        this._rebuild_canvases();
        setup_drag_monitor(this);
        refresh_file_manager_cache(this.fm_cache);
        this.scanner = new DesktopFileScanner(this.settings, (entries) => {
            this.entries = entries;
            const ids = new Set(entries.map((e) => e.id));
            if (this.dragged_entry && !ids.has(this.dragged_entry.id)) {
                Object.assign(this, { dragged_entry: null, dragged_tile: null });
            }
            this._render_tiles();
        }, (entry_id, gicon) => this._update_tile_icon(entry_id, gicon));
        this._bind_signals();
        this.scanner.scan_now();
    }

    load_theme() {
        this._loading_theme = true;
        try {
            const file = Gio.File.new_for_path(`${this.ext.path}/ui/stylesheet.css`);
            if (!file.query_exists(null)) return;
            St.ThemeContext.get_for_stage(global.stage).get_theme().load_stylesheet(file);
            this.stylesheet_file = file;
        } catch (err) {
            this.stylesheet_file = null;
            console.warn(`[seabed] Failed to load stylesheet: ${err.message}`);
        } finally {
            this._loading_theme = false;
        }
    }

    unload_theme() {
        if (!this.stylesheet_file) return;
        this._loading_theme = true;
        try {
            const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
            theme.unload_stylesheet(this.stylesheet_file);
        } catch (err) {
            console.warn(`[seabed] Failed to unload stylesheet: ${err.message}`);
        } finally {
            this.stylesheet_file = null;
            this._loading_theme = false;
        }
    }

    _bind_signals() {
        const has = (k) => this.ext_settings.settings_schema?.has_key(k);
        const sub = (o, s, fn) => {
            if (o) this.signals.push([o, o.connect(s, fn)]);
        };
        const rebuild = () => {
            this._rebuild_canvases();
            this._render_tiles();
        };
        for (const k of RESCAN_KEYS) {
            if (has(k)) sub(this.ext_settings, `changed::${k}`, () => this.scanner?.schedule_rescan(50));
        }
        for (const k of RELAYOUT_KEYS) {
            if (has(k)) sub(this.ext_settings, `changed::${k}`, k === 'multi-monitor' ? rebuild : () => this._render_tiles());
        }
        if (has('icon-positions')) sub(this.ext_settings, 'changed::icon-positions', () => this._sync_tile_positions());
        for (const [obj, sig] of [[Main.layoutManager, 'monitors-changed'], [global.display, 'workareas-changed']]) {
            sub(obj, sig, rebuild);
        }
        sub(St.ThemeContext.get_for_stage(global.stage), 'changed', () => {
            if (this._loading_theme) return;
            this.unload_theme();
            this.load_theme();
        });
        bind_ext_dnd_signals(this, sub);
    }

    _update_tile_icon(entry_id, gicon) {
        for (const c of this.canvases) {
            const tile = c.tiles.get(entry_id);
            if (tile) tile.icon?.set_gicon(gicon);
        }
    }

    _set_drop_hover_tile(next_tile) {
        if (this._hovered_drop_tile === next_tile) return;
        this._hovered_drop_tile?.set_drop_hover(false);
        this._hovered_drop_tile = next_tile;
        this._hovered_drop_tile?.set_drop_hover(true);
    }

    _move_tile_to_canvas_point(source_tile, local_wa, tx, ty) {
        this._set_drop_hover_tile(null);
        clear_drop_previews(this.canvases);
        if (!source_tile?.entry?.id) return false;
        const dims = compute_cell_dimensions(this.settings.icon_size());
        const corner = this.settings.start_corner();
        const snapped = snap_pixel_to_slot(
            tx - dims.width / 2, ty - dims.height / 2, local_wa, dims.width, dims.height, corner, dims.gap,
        );
        const [sorted, coords] = this._compute_sorted_and_coords(local_wa);
        const next_map = resolve_tile_slot_drop({
            src_id: source_tile.entry.id, target_col: snapped.col, target_row: snapped.row,
            sorted, coords, custom_slots: this.settings.icon_positions(),
        }, { workarea: local_wa, cell_width: dims.width, cell_height: dims.height, start_corner: corner, gap: dims.gap });
        this.settings.set_icon_positions(next_map);
        return true;
    }

    _rebuild_canvases() {
        Object.assign(this, { dragged_tile: null, dragged_entry: null, _hovered_drop_tile: null });
        rebuild_canvases(this.canvases, this.settings, {
            on_drag_over: (canvas, ext, tx, ty) => {
                this._set_drop_hover_tile(null);
                const snapped = show_slot_preview(this.canvases, this.settings, canvas, tx, ty);
                if (ext) {
                    prefetch_ext_dnd(this);
                    this.ext_dnd_last_mods = global.get_pointer?.()[2] ?? 0;
                    this.ext_hover_target = { kind: 'canvas', local_wa: canvas.local_wa, col: snapped.col, row: snapped.row };
                }
            },
            on_accept_drop: (source, local_wa, tx, ty) => this._move_tile_to_canvas_point(source, local_wa, tx, ty),
            on_clear_selection: () => this._select_tile(null),
            on_bg_context_menu: (x, y) => this.context_menu?.open_for_background(x, y),
            on_bg_primary_click: () => {
                this._select_tile(null);
                this.context_menu?.close();
            },
        });
    }

    _select_tile(target_tile) {
        this.selected_id = target_tile ? target_tile.entry.id : null;
        for (const c of this.canvases) for (const t of c.tiles.values()) t.set_selected(t.entry.id === this.selected_id);
    }

    _compute_sorted_and_coords(local_wa) {
        const sorted = sort_desktop_entries(
            this.entries, this.settings.arrange_order(), this.settings.sort_special_folders());
        const dims = compute_cell_dimensions(this.settings.icon_size());
        const coords = compute_grid_positions(sorted, local_wa, dims.width, dims.height,
            this.settings.start_corner(), dims.gap, this.settings.icon_positions());
        return [sorted, coords];
    }

    _sync_tile_positions() {
        sync_canvas_tile_positions(this.canvases, (wa) => this._compute_sorted_and_coords(wa));
    }

    _build_tile_callbacks() {
        return {
            on_select: (t) => this._select_tile(t),
            on_drag_begin: (t) => {
                Object.assign(this, { dragged_tile: t, dragged_entry: t.entry });
                refresh_file_manager_cache(this.fm_cache);
            },
            on_drag_end: () => {
                this._set_drop_hover_tile(null);
                clear_drop_previews(this.canvases);
                Object.assign(this, { dragged_tile: null, dragged_entry: null });
                this._sync_tile_positions();
            },
            on_context_menu: (t, sx, sy) => this.context_menu?.open_for_tile(t, sx, sy),
            on_tile_drag_over: (t, ext) => {
                hide_slot_previews(this.canvases);
                this._set_drop_hover_tile(t);
                if (ext) {
                    prefetch_ext_dnd(this);
                    this.ext_dnd_last_mods = global.get_pointer?.()[2] ?? 0;
                    this.ext_hover_target = { kind: 'tile', uri: t.entry.uri };
                }
            },
            on_drop_into_entry: (s, d, is_copy = false) => {
                this._set_drop_hover_tile(null);
                clear_drop_previews(this.canvases);
                return move_uri_to_target(s.uri, d.uri, () => this.scanner?.schedule_rescan(60), is_copy);
            },
        };
    }

    _render_tiles() {
        if (this.canvases.length === 0) return;
        const cbs = this._build_tile_callbacks();
        for (const canvas of this.canvases) {
            const [sorted, coords] = this._compute_sorted_and_coords(canvas.local_wa);
            render_canvas_tiles(canvas, sorted, coords, this.selected_id, this.settings, cbs);
        }
    }

    destroy() {
        if (this.drag_monitor && DND?.removeDragMonitor) DND.removeDragMonitor(this.drag_monitor);
        disconnect_ext_key_sig(this);
        this.ext_dnd_cancellable?.cancel();
        for (const [obj, id] of this.signals) {
            try {
                obj.disconnect(id);
            } catch (err) {
                console.warn(`[seabed] Failed to disconnect signal ${id}: ${err.message}`);
            }
        }
        this.signals.length = 0;
        this.scanner?.destroy();
        this.context_menu?.destroy();
        clear_canvases(this.canvases);
        this.unload_theme();
        this.entries.length = 0;
        Object.assign(this, {
            drag_monitor: null, ext_dnd_cancellable: null, ext_dnd_pending_drop: null, ext_dnd_reading: false,
            scanner: null, context_menu: null,
            ext_dnd_source: null, ext_dnd_uris: null, ext_hover_target: null, _hovered_drop_tile: null,
            selected_id: null, dragged_entry: null, dragged_tile: null, ext_settings: null, settings: null,
        });
    }
}
