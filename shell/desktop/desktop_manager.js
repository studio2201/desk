// SPDX-License-Identifier: GPL-3.0-or-later
// Compositor desktop canvas manager attached to Main.layoutManager._backgroundGroup.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { compute_cell_dimensions } from '../../core/ui/tile_style.js';
import { ExtensionSettings } from '../../core/ui/settings/gsettings.js';
import { DesktopContextMenu, move_uri_to_target } from './context_menu.js';
import { compute_grid_positions, snap_pixel_to_slot, sort_desktop_entries } from '../../core/desktop/desktop_grid.js';
import { DesktopFileScanner } from './file_scanner.js';
import { DesktopIconTile, refresh_file_manager_cache } from './icon_tile.js';
import {
    _attach_canvas_gestures, _clear_drop_previews, _show_slot_preview, _setup_drag_monitor,
    _prefetch_ext_dnd, _complete_external_drop,
} from './desktop_dnd.js';

const RESCAN_SETTING_KEYS = Object.freeze(['show-home',
    'show-trash', 'show-volumes', 'show-network-volumes', 'show-hidden-files']);
const RELAYOUT_SETTING_KEYS = Object.freeze([
    'icon-size', 'start-corner', 'arrange-order', 'sort-special-folders', 'show-link-emblem',
    'dark-text-in-labels', 'multi-monitor', 'show-selection-border', 'border-width', 'border-radius', 'border-color-rgba',
]);

export class DesktopManager {
    _clear_drop_previews() { return _clear_drop_previews(this, ); }
    _show_slot_preview(canvas, tx, ty) { return _show_slot_preview(this, canvas, tx, ty); }
    _setup_drag_monitor() { return _setup_drag_monitor(this, ); }
    _prefetch_ext_dnd() { return _prefetch_ext_dnd(this, ); }
    _complete_external_drop() { return _complete_external_drop(this, ); }
    constructor(ext) {
        this.ext = ext;
        this.ext_settings = ext.getSettings();
        this.settings = new ExtensionSettings(this.ext_settings);
        this.stylesheet_file = this.selected_id = this.dragged_entry = this.dragged_tile = null;
        this.ext_dnd_source = this.ext_dnd_uris = this.ext_hover_target = this.drag_monitor = null;
        this.ext_dnd_cancellable = null; this.ext_drop_confirmed = this.ext_drop_is_copy = this._reloading_theme = false;
        this.canvases = []; this.entries = []; this.signals = [];
        this.fm_cache = { win_map: {}, locs: [] };
        this.load_theme();
        this.context_menu = new DesktopContextMenu(ext, this.settings, () => this.scanner?.scan_now());
        this._rebuild_canvases(); this._setup_drag_monitor(); refresh_file_manager_cache(this.fm_cache);
        this.scanner = new DesktopFileScanner(this.settings, (entries) => {
            this.entries = entries;
            const ids = new Set(entries.map((e) => e.id));
            if (this.dragged_entry && !ids.has(this.dragged_entry.id)) this.dragged_entry = this.dragged_tile = null;
            this._render_tiles();
        }, (entry_id, gicon) => this._update_tile_icon(entry_id, gicon));
        this._bind_signals();
        this.scanner.scan_now();
    }
    load_theme() {
        try {
            const file = Gio.File.new_for_path(`${this.ext.path}/ui/stylesheet.css`);
            if (file.query_exists(null)) {
                St.ThemeContext.get_for_stage(global.stage).get_theme().load_stylesheet(file);
                this.stylesheet_file = file;
            }
        } catch (_e) { this.stylesheet_file = null; }
    }
    unload_theme() {
        if (this.stylesheet_file) {
            const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
            try { theme.unload_stylesheet(this.stylesheet_file); } catch (_e) { /* ignore */ }
        }
        this.stylesheet_file = null;
    }
    _bind_signals() {
        const has = (k) => this.ext_settings.settings_schema?.has_key(k),
            sub = (o, s, fn) => { if (o) this.signals.push([o, o.connect(s, fn)]); };
        const rebuild = () => { this._rebuild_canvases(); this._render_tiles(); };
        for (const k of RESCAN_SETTING_KEYS) if (has(k)) sub(this.ext_settings,
            `changed::${k}`, () => this.scanner?.schedule_rescan(50));
        for (const k of RELAYOUT_SETTING_KEYS) if (has(k)) sub(this.ext_settings,
            `changed::${k}`, () => { if (k === 'multi-monitor') this._rebuild_canvases(); this._render_tiles(); });
        if (has('icon-positions')) sub(this.ext_settings, 'changed::icon-positions', () => this._sync_tile_positions());
        for (const [obj,
            sig] of [[Main.layoutManager, 'monitors-changed'], [global.display, 'workareas-changed']]) sub(obj, sig, rebuild);
        sub(St.ThemeContext.get_for_stage(global.stage), 'changed', () => {
            if (this._reloading_theme) return;
            this._reloading_theme = true;
            try { this.unload_theme(); this.load_theme(); } finally { this._reloading_theme = false; }
        });
        sub(global.display?.get_selection?.(), 'owner-changed', (_s, t, src) => {
            if (t === Meta.SelectionType.SELECTION_DND &&
                src) { this.ext_dnd_source = src; this.ext_dnd_uris = this.ext_dnd_reading = null; this._prefetch_ext_dnd(); }
        });
        sub(Main.xdndHandler, 'drag-begin', () => {
            this.ext_dnd_cancellable?.cancel();
            this.ext_dnd_cancellable = this.ext_hover_target = this.ext_dnd_reading = null;
            this.ext_drop_confirmed = this.ext_drop_is_copy = false;
            this._prefetch_ext_dnd();
        });
        sub(Main.xdndHandler, 'drag-end', () => this._complete_external_drop());
    }
    _capture_ext_drop() {
        this.ext_drop_confirmed = true;
        const mods = global.get_pointer?.()[2] ?? 0;
        this.ext_drop_is_copy = Boolean(mods & Clutter.ModifierType.CONTROL_MASK);
    }
    _update_tile_icon(entry_id, gicon) {
        for (const c of this.canvases) {
            const tile = c.tiles.get(entry_id);
            if (tile) tile.icon?.set_gicon(gicon);
        }
    }
    _get_target_monitors() {
        const monitors = Main.layoutManager?.monitors || [];
        if (monitors.length === 0) return [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
        return this.settings.multi_monitor() ? monitors : [Main.layoutManager?.primaryMonitor || monitors[0]];
    }
    _get_workarea_for_monitor(monitor_index, fallback) {
        try {
            const ws = global.workspace_manager?.get_active_workspace?.();
            if (ws?.get_work_area_for_monitor) return ws.get_work_area_for_monitor(monitor_index);
        } catch (_e) { /* fallback */ }
        return { x: fallback.x, y: fallback.y, width: fallback.width, height: fallback.height };
    }
    _clear_canvases() {
        for (const c of this.canvases) {
            for (const tile of c.tiles.values()) tile.destroy();
            c.tiles.clear(); c.actor._delegate = null;
            if (c.press_sig) c.actor.disconnect(c.press_sig);
            c.actor.destroy();
        }
        this.canvases.length = 0;
    }
    _move_tile_to_canvas_point(source_tile, local_wa, tx, ty) {
        this._clear_drop_previews();
        if (Main.xdndHandler && source_tile === Main.xdndHandler) { this._capture_ext_drop(); return true; }
        if (!source_tile?.entry?.id) return false;
        const dims = compute_cell_dimensions(this.settings.icon_size());
        const snapped = snap_pixel_to_slot(tx - dims.width / 2,
            ty - dims.height / 2, local_wa, dims.width, dims.height, this.settings.start_corner(), dims.gap);
        this.settings.set_icon_slot(source_tile.entry.id, snapped.col, snapped.row);
        return true;
    }
    _rebuild_canvases() {
        this._clear_canvases();
        const bg_group = Main.layoutManager?._backgroundGroup;
        if (!bg_group) return;
        for (const mon of this._get_target_monitors()) {
            const wa = this._get_workarea_for_monitor(typeof mon.index === 'number' ? mon.index : 0,
                mon), local_wa = { x: 0, y: 0, width: wa.width, height: wa.height };
            const actor = new St.Widget({ style_class: 'seabed-desktop-canvas',
                reactive: true, x: wa.x, y: wa.y, width: wa.width, height: wa.height });
            const preview = new St.Widget({ style_class: 'seabed-drop-preview', reactive: false, visible: false });
            actor.add_child(preview);
            const canvas = { actor, preview, press_sig: 0, workarea: wa, local_wa, tiles: new Map() };
            actor._delegate = {
                handleDragOver: (source, _actor, tx, ty) => {
                    const ext = Boolean(Main.xdndHandler && source === Main.xdndHandler);
                    if (!ext && !source?.entry) return DND.DragMotionResult.CONTINUE;
                    const snapped = this._show_slot_preview(canvas, tx, ty);
                    if (ext) { this._prefetch_ext_dnd(); this.ext_hover_target = { kind: 'canvas',
                        local_wa, col: snapped.col, row: snapped.row }; }
                    return DND.DragMotionResult.MOVE_DROP;
                },
                acceptDrop: (source, _drag_actor, tx, ty) => this._move_tile_to_canvas_point(source, local_wa, tx, ty),
            };
            _attach_canvas_gestures(this, canvas, actor);
            bg_group.add_child(actor);
            this.canvases.push(canvas);
        }
    }
    _select_tile(target_tile) {
        this.selected_id = target_tile ? target_tile.entry.id : null;
        for (const c of this.canvases)
            for (const tile of c.tiles.values()) tile.set_selected(tile.entry.id === this.selected_id);
    }
    _compute_sorted_and_coords(local_wa) {
        const sorted = sort_desktop_entries(this.entries, this.settings.arrange_order(),
            this.settings.sort_special_folders()), dims = compute_cell_dimensions(this.settings.icon_size());
        return [sorted, compute_grid_positions(sorted, local_wa, dims.width, dims.height,
            this.settings.start_corner(), dims.gap, this.settings.icon_positions())];
    }
    _sync_tile_positions() {
        for (const canvas of this.canvases) {
            const [sorted, coords] = this._compute_sorted_and_coords(canvas.local_wa);
            for (let i = 0; i < sorted.length; i += 1) { const t = canvas.tiles.get(sorted[i].id),
                p = coords[i]; if (t && p) t.set_position(p.x, p.y); }
        }
    }
    _render_tiles() {
        if (this.canvases.length === 0) return;
        const cbs = {
            on_select: (t) => this._select_tile(t),
            on_drag_begin: (t) => {
                this.dragged_tile = t; this.dragged_entry = t.entry; refresh_file_manager_cache(this.fm_cache);
            },
            on_drag_end: () => {
                this._clear_drop_previews();
                this.dragged_tile = this.dragged_entry = null;
                this._sync_tile_positions();
            },
            on_context_menu: (t, sx, sy) => this.context_menu?.open_for_tile(t, sx, sy),
            on_tile_drag_over: (t, ext) => {
                this._clear_drop_previews();
                t.set_drop_hover(true);
                if (ext) {
                    this._prefetch_ext_dnd();
                    this.ext_hover_target = { kind: 'tile', uri: t.entry.uri };
                }
            },
            on_ext_tile_drop: () => this._capture_ext_drop(),
            on_drop_into_entry: (s, d) => {
                this._clear_drop_previews();
                return move_uri_to_target(s.uri, d.uri, () => this.scanner?.schedule_rescan(60));
            },
        };
        for (const canvas of this.canvases) {
            const [sorted, coords] = this._compute_sorted_and_coords(canvas.local_wa), seen = new Set();
            for (let i = 0; i < sorted.length; i += 1) {
                const entry = sorted[i], pos = coords[i] || { x: 16, y: 16 }, sel = entry.id === this.selected_id;
                seen.add(entry.id);
                let tile = canvas.tiles.get(entry.id);
                if (tile) { tile.update(entry, pos, sel); continue; }
                tile = new DesktopIconTile(entry, this.settings, cbs);
                tile.set_selected(sel);
                tile.set_position(pos.x, pos.y);
                canvas.actor.add_child(tile.actor);
                canvas.tiles.set(entry.id, tile);
            }
            for (const [id, tile] of canvas.tiles.entries()) { if (!seen.has(id)) { tile.destroy(); canvas.tiles.delete(id); } }
        }
    }
    destroy() {
        if (this.drag_monitor && DND && typeof DND.removeDragMonitor === 'function') {
            DND.removeDragMonitor(this.drag_monitor); this.drag_monitor = null;
        }
        this.ext_dnd_cancellable?.cancel();
        this.ext_dnd_cancellable = null;
        for (const [obj, id] of this.signals) { try { obj.disconnect(id); } catch (_e) { /* ignore */ } }
        this.signals.length = 0;
        this.scanner?.destroy(); this.context_menu?.destroy();
        this._clear_canvases(); this.unload_theme();
        this.entries.length = 0;
        this.scanner = this.context_menu = this.ext_dnd_source = this.ext_dnd_uris = this.ext_hover_target = null;
        this.selected_id = this.dragged_entry = this.dragged_tile = this.ext_settings = this.settings = null;
    }
}
