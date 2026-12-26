// SPDX-License-Identifier: GPL-3.0-or-later
// Multi-monitor desktop canvas builder, workarea resolver, gestures, marquee, and drop-slot previews.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import St from 'gi://St';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {
    compute_grid_positions, resolve_multi_tile_drop, resolve_tile_slot_drop, snap_pixel_to_slot,
} from '../../core/desktop/desktop_grid.js';
import { sort_desktop_entries } from '../../core/desktop/entry_rules.js';
import { compute_cell_dimensions, resolve_cached_drop_preview_css } from '../../core/ui/tile_style.js';
import { DesktopIconTile } from './icon_tile.js';

const _preview_cache = { canvas: null, col: -1, row: -1, key: '', css: '' };
const CTRL_KEYS = Object.freeze({
    [Clutter.KEY_c]: 'copy', [Clutter.KEY_C]: 'copy', [Clutter.KEY_x]: 'cut', [Clutter.KEY_X]: 'cut',
    [Clutter.KEY_v]: 'paste', [Clutter.KEY_V]: 'paste', [Clutter.KEY_a]: 'select-all', [Clutter.KEY_A]: 'select-all',
});

export function get_scaled_cell_metrics(icon_size) {
    const [d, sf] = [compute_cell_dimensions(icon_size), St.ThemeContext.get_for_stage(global.stage)?.scale_factor || 1];
    return {
        icon_px: d.icon_px, width: Math.round(d.width * sf), height: Math.round(d.height * sf),
        gap: Math.round(d.gap * sf), pad: Math.round(16 * sf),
    };
}

function get_target_monitors(settings) {
    const monitors = Main.layoutManager.monitors;
    if (monitors.length === 0) return [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    return settings.multi_monitor() ? monitors : [Main.layoutManager.primaryMonitor || monitors[0]];
}

function get_workarea_for_monitor(monitor_index, fallback) {
    try { return global.workspace_manager.get_active_workspace().get_work_area_for_monitor(monitor_index); }
    catch (err) {
        console.warn(`[desk] Failed to query monitor workarea ${monitor_index}: ${err.message}`);
        return { x: fallback.x, y: fallback.y, width: fallback.width, height: fallback.height };
    }
}

export function clear_canvases(canvases) {
    Object.assign(_preview_cache, { canvas: null, col: -1, row: -1 });
    for (const c of canvases) {
        if (c._key_sig) c.actor.disconnect(c._key_sig);
        for (const tile of c.tiles.values()) tile.destroy();
        c.tiles.clear();
        c.actor._delegate = null;
        c.actor.destroy();
    }
    canvases.length = 0;
}

export function hide_slot_previews(canvases) {
    Object.assign(_preview_cache, { canvas: null, col: -1, row: -1 });
    for (const c of canvases) if (c.preview.visible) c.preview.hide();
}

export function show_slot_preview(canvases, settings, canvas, tx, ty) {
    const [, css] = resolve_cached_drop_preview_css(_preview_cache, settings);
    const dims = get_scaled_cell_metrics(settings.icon_size());
    const snapped = snap_pixel_to_slot(
        tx - dims.width / 2, ty - dims.height / 2, canvas.local_wa,
        dims.width, dims.height, settings.start_corner(), dims.gap, dims.pad);
    if (_preview_cache.canvas === canvas && _preview_cache.col === snapped.col &&
        _preview_cache.row === snapped.row && canvas.preview.visible && canvas._preview_css === css) return snapped;
    for (const c of canvases) if (c !== canvas && c.preview.visible) c.preview.hide();
    Object.assign(_preview_cache, { canvas, col: snapped.col, row: snapped.row });
    if (canvas._preview_css !== css) { canvas.preview.set_style(css); canvas._preview_css = css; }
    canvas.preview.set_position(snapped.x, snapped.y);
    if (!canvas.preview.visible) canvas.preview.show();
    return snapped;
}

function compute_layout_state(entries, settings) {
    return {
        sorted: sort_desktop_entries(entries, settings.arrange_order(), settings.sort_special_folders()),
        dims: get_scaled_cell_metrics(settings.icon_size()),
        corner: settings.start_corner(), positions: settings.icon_positions(),
    };
}

export function move_tile_to_canvas_point(canvases, settings, entries, source_tile, local_wa, tx, ty, selected_ids = null) {
    hide_slot_previews(canvases);
    if (!source_tile?.entry?.id) return false;
    const st = compute_layout_state(entries, settings);
    const { width, height, gap, pad } = st.dims;
    const snapped = snap_pixel_to_slot(tx - width / 2, ty - height / 2, local_wa, width, height, st.corner, gap, pad);
    const coords = compute_grid_positions(st.sorted, local_wa, width, height, st.corner, gap, st.positions, pad);
    const layout = { workarea: local_wa, cell_width: width, cell_height: height, start_corner: st.corner, gap, pad };
    const is_multi = selected_ids instanceof Set && selected_ids.size > 1 && selected_ids.has(source_tile.entry.id);
    const req = {
        src_id: source_tile.entry.id, selected_ids, target_col: snapped.col,
        target_row: snapped.row, sorted: st.sorted, coords, custom_slots: st.positions,
    };
    settings.set_icon_positions(is_multi ? resolve_multi_tile_drop(req, layout) : resolve_tile_slot_drop(req, layout));
    return true;
}

export function sync_all_canvases(canvases, entries, settings) {
    const st = compute_layout_state(entries, settings);
    const { width, height, gap, pad } = st.dims;
    for (const canvas of canvases) {
        const coords = compute_grid_positions(st.sorted, canvas.local_wa, width, height, st.corner, gap, st.positions, pad);
        for (let i = 0; i < st.sorted.length; i += 1) {
            const [t, p] = [canvas.tiles.get(st.sorted[i].id), coords[i]];
            if (t && p) t.set_position(p.x, p.y);
        }
    }
}

export function render_all_canvases(canvases, entries, settings, selection, cbs, focus_id = null) {
    if (canvases.length === 0) return;
    const st = compute_layout_state(entries, settings);
    const { width, height, gap, pad } = st.dims;
    let focus_target = null;
    for (const canvas of canvases) {
        const coords = compute_grid_positions(st.sorted, canvas.local_wa, width, height, st.corner, gap, st.positions, pad);
        render_canvas_tiles(canvas, st.sorted, coords, selection, settings, cbs, pad);
        if (focus_id && !focus_target) focus_target = canvas.tiles.get(focus_id)?.actor || null;
    }
    if (focus_id) (focus_target || canvases[0]?.actor)?.grab_key_focus();
}

export function sync_canvas_workareas(canvases, settings) {
    const mons = get_target_monitors(settings);
    if (mons.length !== canvases.length) return 'rebuild';
    let changed = false;
    for (let i = 0; i < mons.length; i += 1) {
        const [mon, c] = [mons[i], canvases[i]];
        const idx = typeof mon.index === 'number' ? mon.index : 0;
        if (c.mon_index !== idx) return 'rebuild';
        const wa = get_workarea_for_monitor(idx, mon);
        if (c.wa.x === wa.x && c.wa.y === wa.y && c.wa.width === wa.width && c.wa.height === wa.height) continue;
        c.wa = { x: wa.x, y: wa.y, width: wa.width, height: wa.height };
        Object.assign(c.local_wa, { width: wa.width, height: wa.height });
        c.actor.set_position(wa.x, wa.y);
        c.actor.set_size(wa.width, wa.height);
        changed = true;
    }
    return changed ? 'relayout' : 'noop';
}

export function load_desktop_theme(ext_path) {
    try {
        const file = Gio.File.new_for_path(`${ext_path}/ui/stylesheet.css`);
        St.ThemeContext.get_for_stage(global.stage)?.get_theme()?.load_stylesheet(file);
        return file;
    } catch (err) {
        if (!err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) console.warn(`[desk] Load CSS: ${err.message}`);
        return null;
    }
}

export function unload_desktop_theme(stylesheet_file) {
    if (!stylesheet_file) return null;
    try { St.ThemeContext.get_for_stage(global.stage)?.get_theme()?.unload_stylesheet(stylesheet_file); }
    catch (err) { console.warn(`[desk] Failed to unload stylesheet: ${err.message}`); }
    return null;
}

function handle_canvas_key(ev, handlers) {
    const [mods, sym] = [ev.get_state(), ev.get_key_symbol()];
    let act = (mods & Clutter.ModifierType.CONTROL_MASK) ? CTRL_KEYS[sym] : null;
    if (!act && sym === Clutter.KEY_F2) act = 'rename';
    else if (!act && (sym === Clutter.KEY_Delete || sym === Clutter.KEY_KP_Delete)) {
        act = (mods & Clutter.ModifierType.SHIFT_MASK) ? 'delete-permanent' : 'trash';
    } else if (!act && sym === Clutter.KEY_Escape) act = 'escape';
    return act && handlers.on_shortcut?.(act) ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
}

function attach_canvas_gestures(canvas, handlers) {
    const actor = canvas.actor;
    const is_bg = (pt) => global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, pt.x, pt.y) === actor;
    const bind_g = (name, g, pt_fn, on_rec) => {
        g.connect('should-handle-sequence', (_g, ev) => global.stage.get_event_actor(ev) === actor);
        g.connect('may-recognize', () => is_bg(pt_fn(g)));
        g.connect('recognize', () => { actor.grab_key_focus(); on_rec(g); });
        actor.add_action_full(name, Clutter.EventPhase.TARGET, g);
    };
    const mk_click = (btn, rec_press) => new Clutter.ClickGesture({ required_button: btn, recognize_on_press: rec_press });
    bind_g('desk-bg-context', mk_click(Clutter.BUTTON_SECONDARY, true), (g) => g.get_coords_abs(), (g) => {
        handlers.on_clear_selection();
        const { x, y } = g.get_coords_abs();
        handlers.on_bg_context_menu(x, y);
    });
    bind_g('desk-bg-select', mk_click(Clutter.BUTTON_PRIMARY, false), (g) => g.get_coords_abs(),
        () => handlers.on_bg_primary_click());
    const pan = new Clutter.PanGesture({
        required_button: Clutter.BUTTON_PRIMARY, min_n_points: 1, max_n_points: 1, begin_threshold: 4,
    });
    bind_g('desk-bg-marquee', pan, (g) => g.get_begin_centroid_abs(), (g) => {
        const pt = g.get_begin_centroid();
        handlers.on_marquee_begin?.(canvas, pt.x, pt.y, Boolean(global.get_pointer()[2] & Clutter.ModifierType.CONTROL_MASK));
    });
    pan.connect('pan-update', () => { const pt = pan.get_centroid(); handlers.on_marquee_update?.(pt.x, pt.y); });
    for (const s of ['end', 'cancel']) pan.connect(s, () => handlers.on_marquee_end?.());
}

export function rebuild_canvases(canvases, settings, handlers) {
    clear_canvases(canvases);
    const bg_group = Main.layoutManager._backgroundGroup;
    if (!bg_group) return;
    for (const mon of get_target_monitors(settings)) {
        const mon_index = typeof mon.index === 'number' ? mon.index : 0;
        const wa = get_workarea_for_monitor(mon_index, mon);
        const local_wa = { x: 0, y: 0, width: wa.width, height: wa.height };
        const actor = new St.Widget({
            style_class: 'desk-desktop-canvas', reactive: true, can_focus: true,
            x: wa.x, y: wa.y, width: wa.width, height: wa.height,
        });
        const preview = new St.Widget({ style_class: 'desk-drop-preview', reactive: false, visible: false });
        actor.add_child(preview);
        const canvas = {
            actor, preview, local_wa, mon_index, wa: { x: wa.x, y: wa.y, width: wa.width, height: wa.height },
            tiles: new Map(), _preview_css: '', _key_sig: 0,
        };
        actor._delegate = {
            handleDragOver: (source, _actor, tx, ty) => {
                const ext = Boolean(Main.xdndHandler && source === Main.xdndHandler);
                if (!ext && !source?.entry) return DND.DragMotionResult.CONTINUE;
                const mods = ext ? global.get_pointer()[2] : 0;
                if (handlers.on_drag_over(canvas, ext, tx, ty, mods) === false) return DND.DragMotionResult.CONTINUE;
                return ext && (mods & Clutter.ModifierType.CONTROL_MASK)
                    ? DND.DragMotionResult.COPY_DROP : DND.DragMotionResult.MOVE_DROP;
            },
            acceptDrop: (source, _a, tx, ty) => (
                Main.xdndHandler && source === Main.xdndHandler
                    ? false : handlers.on_accept_drop(source, canvas.local_wa, tx, ty)
            ),
        };
        canvas._key_sig = actor.connect('key-press-event', (_a, ev) => handle_canvas_key(ev, handlers));
        attach_canvas_gestures(canvas, handlers); bg_group.add_child(actor); canvases.push(canvas);
    }
}

function render_canvas_tiles(canvas, sorted, coords, selection, settings, cbs, pad) {
    const seen = new Set();
    for (let i = 0; i < sorted.length; i += 1) {
        const [entry, pos] = [sorted[i], coords[i] || { x: pad, y: pad }];
        const [sel, cut] = [Boolean(selection?.has?.(entry.id)), Boolean(selection?.is_cut?.(entry.id))];
        seen.add(entry.id);
        let tile = canvas.tiles.get(entry.id);
        if (tile) { tile.update(entry, pos, sel); tile.set_cut(cut); continue; }
        tile = new DesktopIconTile(entry, settings, cbs);
        tile.set_selected(sel); tile.set_cut(cut); tile.set_position(pos.x, pos.y);
        canvas.actor.add_child(tile.actor);
        canvas.tiles.set(entry.id, tile);
    }
    for (const [id, tile] of canvas.tiles.entries()) {
        if (!seen.has(id)) { tile.destroy(); canvas.tiles.delete(id); }
    }
}
