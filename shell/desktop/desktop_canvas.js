// SPDX-License-Identifier: GPL-3.0-or-later
// Multi-monitor desktop canvas builder, workarea resolver, gestures, and drop-slot previews.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import St from 'gi://St';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { compute_grid_positions, resolve_tile_slot_drop, snap_pixel_to_slot } from '../../core/desktop/desktop_grid.js';
import { sort_desktop_entries } from '../../core/desktop/entry_rules.js';
import { compute_cell_dimensions, resolve_cached_drop_preview_css } from '../../core/ui/tile_style.js';
import { DesktopIconTile } from './icon_tile.js';

const _preview_cache = { canvas: null, col: -1, row: -1, key: '', css: '' };

function get_target_monitors(settings) {
    const monitors = Main.layoutManager.monitors;
    if (monitors.length === 0) return [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    return settings.multi_monitor() ? monitors : [Main.layoutManager.primaryMonitor || monitors[0]];
}

function get_workarea_for_monitor(monitor_index, fallback) {
    try {
        return global.workspace_manager.get_active_workspace().get_work_area_for_monitor(monitor_index);
    } catch (err) {
        console.warn(`[seabed] Failed to query monitor workarea ${monitor_index}: ${err.message}`);
        return { x: fallback.x, y: fallback.y, width: fallback.width, height: fallback.height };
    }
}

export function clear_canvases(canvases) {
    Object.assign(_preview_cache, { canvas: null, col: -1, row: -1 });
    for (const c of canvases) {
        for (const tile of c.tiles.values()) tile.destroy();
        c.tiles.clear();
        c.actor._delegate = null;
        c.actor.destroy();
    }
    canvases.length = 0;
}

export function hide_slot_previews(canvases) {
    Object.assign(_preview_cache, { canvas: null, col: -1, row: -1 });
    for (const c of canvases) {
        if (c.preview.visible) c.preview.hide();
    }
}

export function show_slot_preview(canvases, settings, canvas, tx, ty) {
    const [dims, css] = resolve_cached_drop_preview_css(_preview_cache, settings);
    const snapped = snap_pixel_to_slot(
        tx - dims.width / 2, ty - dims.height / 2, canvas.local_wa,
        dims.width, dims.height, settings.start_corner(), dims.gap,
    );
    if (_preview_cache.canvas === canvas && _preview_cache.col === snapped.col &&
        _preview_cache.row === snapped.row && canvas.preview.visible && canvas._preview_css === css) {
        return snapped;
    }
    for (const c of canvases) {
        if (c !== canvas && c.preview.visible) c.preview.hide();
    }
    Object.assign(_preview_cache, { canvas, col: snapped.col, row: snapped.row });
    if (canvas._preview_css !== css) {
        canvas.preview.set_style(css);
        canvas._preview_css = css;
    }
    canvas.preview.set_position(snapped.x, snapped.y);
    if (!canvas.preview.visible) canvas.preview.show();
    return snapped;
}

function compute_layout_state(entries, settings) {
    return {
        sorted: sort_desktop_entries(entries, settings.arrange_order(), settings.sort_special_folders()),
        dims: compute_cell_dimensions(settings.icon_size()),
        corner: settings.start_corner(),
        positions: settings.icon_positions(),
    };
}

export function move_tile_to_canvas_point(canvases, settings, entries, source_tile, local_wa, tx, ty) {
    hide_slot_previews(canvases);
    if (!source_tile?.entry?.id) return false;
    const st = compute_layout_state(entries, settings);
    const snapped = snap_pixel_to_slot(
        tx - st.dims.width / 2, ty - st.dims.height / 2, local_wa,
        st.dims.width, st.dims.height, st.corner, st.dims.gap,
    );
    const coords = compute_grid_positions(
        st.sorted, local_wa, st.dims.width, st.dims.height, st.corner, st.dims.gap, st.positions,
    );
    settings.set_icon_positions(resolve_tile_slot_drop({
        src_id: source_tile.entry.id, target_col: snapped.col, target_row: snapped.row,
        sorted: st.sorted, coords, custom_slots: st.positions,
    }, {
        workarea: local_wa, cell_width: st.dims.width, cell_height: st.dims.height,
        start_corner: st.corner, gap: st.dims.gap,
    }));
    return true;
}

export function sync_all_canvases(canvases, entries, settings) {
    const st = compute_layout_state(entries, settings);
    sync_canvas_tile_positions(canvases, (wa) => [st.sorted, compute_grid_positions(
        st.sorted, wa, st.dims.width, st.dims.height, st.corner, st.dims.gap, st.positions)]);
}

export function render_all_canvases(canvases, entries, settings, selected_id, cbs) {
    if (canvases.length === 0) return;
    const st = compute_layout_state(entries, settings);
    for (const canvas of canvases) {
        const coords = compute_grid_positions(
            st.sorted, canvas.local_wa, st.dims.width, st.dims.height, st.corner, st.dims.gap, st.positions);
        render_canvas_tiles(canvas, st.sorted, coords, selected_id, settings, cbs);
    }
}

export function load_desktop_theme(ext_path) {
    try {
        const file = Gio.File.new_for_path(`${ext_path}/ui/stylesheet.css`);
        St.ThemeContext.get_for_stage(global.stage)?.get_theme()?.load_stylesheet(file);
        return file;
    } catch (err) {
        if (!err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
            console.warn(`[seabed] Failed to load stylesheet: ${err.message}`);
        }
        return null;
    }
}

export function unload_desktop_theme(stylesheet_file) {
    if (!stylesheet_file) return null;
    try {
        St.ThemeContext.get_for_stage(global.stage)?.get_theme()?.unload_stylesheet(stylesheet_file);
    } catch (err) {
        console.warn(`[seabed] Failed to unload stylesheet: ${err.message}`);
    }
    return null;
}

function attach_canvas_gestures(actor, handlers) {
    const add_bg = (name, btn, on_rec) => {
        const g = new Clutter.ClickGesture({ required_button: btn, recognize_on_press: true });
        g.connect('should-handle-sequence', (_g, ev) => global.stage.get_event_actor(ev) === actor);
        g.connect('may-recognize', () => {
            const { x, y } = g.get_coords_abs();
            return global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y) === actor;
        });
        g.connect('recognize', () => on_rec(g));
        actor.add_action_full(name, Clutter.EventPhase.TARGET, g);
    };
    add_bg('seabed-bg-context', Clutter.BUTTON_SECONDARY, (g) => {
        handlers.on_clear_selection();
        const { x, y } = g.get_coords_abs();
        handlers.on_bg_context_menu(x, y);
    });
    add_bg('seabed-bg-select', Clutter.BUTTON_PRIMARY, () => handlers.on_bg_primary_click());
}

export function rebuild_canvases(canvases, settings, handlers) {
    clear_canvases(canvases);
    const bg_group = Main.layoutManager._backgroundGroup;
    if (!bg_group) return;
    for (const mon of get_target_monitors(settings)) {
        const wa = get_workarea_for_monitor(typeof mon.index === 'number' ? mon.index : 0, mon);
        const local_wa = { x: 0, y: 0, width: wa.width, height: wa.height };
        const actor = new St.Widget({
            style_class: 'seabed-desktop-canvas', reactive: true,
            x: wa.x, y: wa.y, width: wa.width, height: wa.height,
        });
        const preview = new St.Widget({ style_class: 'seabed-drop-preview', reactive: false, visible: false });
        actor.add_child(preview);
        const canvas = { actor, preview, local_wa, tiles: new Map(), _preview_css: '' };
        actor._delegate = {
            handleDragOver: (source, _actor, tx, ty) => {
                const ext = Boolean(Main.xdndHandler && source === Main.xdndHandler);
                if (!ext && !source?.entry) return DND.DragMotionResult.CONTINUE;
                const mods = ext ? global.get_pointer()[2] : 0;
                handlers.on_drag_over(canvas, ext, tx, ty, mods);
                if (ext && (mods & Clutter.ModifierType.CONTROL_MASK)) return DND.DragMotionResult.COPY_DROP;
                return DND.DragMotionResult.MOVE_DROP;
            },
            acceptDrop: (source, _drag_actor, tx, ty) => {
                if (Main.xdndHandler && source === Main.xdndHandler) return false;
                return handlers.on_accept_drop(source, local_wa, tx, ty);
            },
        };
        attach_canvas_gestures(actor, handlers);
        bg_group.add_child(actor);
        canvases.push(canvas);
    }
}

export function render_canvas_tiles(canvas, sorted, coords, selected_id, settings, cbs) {
    const seen = new Set();
    for (let i = 0; i < sorted.length; i += 1) {
        const entry = sorted[i];
        const pos = coords[i] || { x: 16, y: 16 };
        const sel = entry.id === selected_id;
        seen.add(entry.id);
        let tile = canvas.tiles.get(entry.id);
        if (tile) {
            tile.update(entry, pos, sel);
            continue;
        }
        tile = new DesktopIconTile(entry, settings, cbs);
        tile.set_selected(sel);
        tile.set_position(pos.x, pos.y);
        canvas.actor.add_child(tile.actor);
        canvas.tiles.set(entry.id, tile);
    }
    for (const [id, tile] of canvas.tiles.entries()) {
        if (!seen.has(id)) {
            tile.destroy();
            canvas.tiles.delete(id);
        }
    }
}

export function sync_canvas_tile_positions(canvases, compute_fn) {
    for (const canvas of canvases) {
        const [sorted, coords] = compute_fn(canvas.local_wa);
        for (let i = 0; i < sorted.length; i += 1) {
            const t = canvas.tiles.get(sorted[i].id);
            const p = coords[i];
            if (t && p) t.set_position(p.x, p.y);
        }
    }
}
