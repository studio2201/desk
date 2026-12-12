// SPDX-License-Identifier: GPL-3.0-or-later
// Multi-monitor desktop canvas builder, workarea resolver, gestures, and drop-slot previews.

import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { snap_pixel_to_slot } from '../../core/desktop/desktop_grid.js';
import { build_drop_preview_inline_style, compute_cell_dimensions } from '../../core/ui/tile_style.js';
import { DesktopIconTile } from './icon_tile.js';

function get_target_monitors(settings) {
    const monitors = Main.layoutManager?.monitors || [];
    if (monitors.length === 0) {
        return [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    }
    return settings.multi_monitor() ? monitors : [Main.layoutManager?.primaryMonitor || monitors[0]];
}

function get_workarea_for_monitor(monitor_index, fallback) {
    try {
        const ws = global.workspace_manager?.get_active_workspace?.();
        if (ws?.get_work_area_for_monitor) {
            return ws.get_work_area_for_monitor(monitor_index);
        }
    } catch (err) {
        console.warn(`[seabed] Failed to query monitor workarea ${monitor_index}: ${err.message}`);
    }
    return { x: fallback.x, y: fallback.y, width: fallback.width, height: fallback.height };
}

export function clear_canvases(canvases) {
    for (const c of canvases) {
        for (const tile of c.tiles.values()) {
            tile.destroy();
        }
        c.tiles.clear();
        c.actor._delegate = null;
        if (c.press_sig) {
            c.actor.disconnect(c.press_sig);
        }
        c.actor.destroy();
    }
    canvases.length = 0;
}

export function clear_drop_previews(canvases) {
    for (const c of canvases) {
        c.preview.hide();
        for (const tile of c.tiles.values()) {
            tile.set_drop_hover(false);
        }
    }
}

export function show_slot_preview(canvases, settings, canvas, tx, ty) {
    clear_drop_previews(canvases);
    const dims = compute_cell_dimensions(settings.icon_size());
    const snapped = snap_pixel_to_slot(
        tx - dims.width / 2,
        ty - dims.height / 2,
        canvas.local_wa,
        dims.width,
        dims.height,
        settings.start_corner(),
        dims.gap,
    );
    canvas.preview.set_style(build_drop_preview_inline_style({
        width: dims.width,
        icon_px: dims.icon_px,
        border_width: settings.border_width(),
        border_radius: settings.border_radius(),
        border_color: settings.border_color_rgba(),
    }));
    canvas.preview.set_position(snapped.x, snapped.y);
    canvas.preview.show();
    return snapped;
}

function attach_canvas_gestures(canvas, actor, handlers) {
    if (typeof Clutter.ClickGesture === 'function') {
        const add_bg = (name, btn, on_rec) => {
            const g = new Clutter.ClickGesture({ required_button: btn, recognize_on_press: true });
            g.connect('should-handle-sequence',
                (_g, ev) => (global.stage?.get_event_actor?.(ev) || ev?.get_source?.()) === actor);
            g.connect('may-recognize', () => {
                const { x, y } = g.get_coords_abs();
                return global.stage?.get_actor_at_pos?.(Clutter.PickMode.REACTIVE, x, y) === actor;
            });
            g.connect('recognize', () => on_rec(g));
            if (typeof actor.add_action_full === 'function' && Clutter.EventPhase?.TARGET !== undefined) {
                actor.add_action_full(name, Clutter.EventPhase.TARGET, g);
            } else {
                actor.add_action(g);
            }
        };
        add_bg('seabed-bg-context', Clutter.BUTTON_SECONDARY, (g) => {
            handlers.on_clear_selection();
            const { x, y } = g.get_coords_abs();
            handlers.on_bg_context_menu(x, y);
        });
        add_bg('seabed-bg-select', Clutter.BUTTON_PRIMARY, () => handlers.on_bg_primary_click());
        return;
    }
    canvas.press_sig = actor.connect('button-press-event', (_actor, event) => {
        if (event.get_source() !== actor) {
            return Clutter.EVENT_PROPAGATE;
        }
        const btn = event.get_button();
        if (btn === 1) {
            handlers.on_bg_primary_click();
            return Clutter.EVENT_PROPAGATE;
        }
        if (btn === 3) {
            const [sx, sy] = event.get_coords();
            handlers.on_clear_selection();
            handlers.on_bg_context_menu(sx, sy);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    });
}

export function rebuild_canvases(canvases, settings, handlers) {
    clear_canvases(canvases);
    const bg_group = Main.layoutManager?._backgroundGroup;
    if (!bg_group) {
        return;
    }
    for (const mon of get_target_monitors(settings)) {
        const wa = get_workarea_for_monitor(typeof mon.index === 'number' ? mon.index : 0, mon);
        const local_wa = { x: 0, y: 0, width: wa.width, height: wa.height };
        const actor = new St.Widget({
            style_class: 'seabed-desktop-canvas',
            reactive: true,
            x: wa.x,
            y: wa.y,
            width: wa.width,
            height: wa.height,
        });
        const preview = new St.Widget({ style_class: 'seabed-drop-preview', reactive: false, visible: false });
        actor.add_child(preview);
        const canvas = { actor, preview, press_sig: 0, workarea: wa, local_wa, tiles: new Map() };
        actor._delegate = {
            handleDragOver: (source, _actor, tx, ty) => {
                const ext = Boolean(Main.xdndHandler && source === Main.xdndHandler);
                if (!ext && !source?.entry) {
                    return DND.DragMotionResult.CONTINUE;
                }
                handlers.on_drag_over(canvas, ext, tx, ty);
                return DND.DragMotionResult.MOVE_DROP;
            },
            acceptDrop: (source, _drag_actor, tx, ty) => handlers.on_accept_drop(source, local_wa, tx, ty),
        };
        attach_canvas_gestures(canvas, actor, handlers);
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
