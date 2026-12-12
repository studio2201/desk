// SPDX-License-Identifier: GPL-3.0-or-later
// Compositor desktop canvas manager attached to Main.layoutManager._backgroundGroup.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { build_drop_preview_inline_style, compute_cell_dimensions } from '../../core/ui/tile_style.js';
import { move_uri_to_target, move_uris_to_target, read_external_dnd_uris } from './context_menu.js';
import { compute_dropped_file_slots, snap_pixel_to_slot, sort_desktop_entries } from '../../core/desktop/desktop_grid.js';
import { resolve_desktop_dir_path } from './file_scanner.js';
import { find_open_file_manager_target_at } from './icon_tile.js';

export function _clear_drop_previews(tiler, ) {
    for (const c of tiler.canvases) { c.preview.hide(); for (const tile of c.tiles.values()) tile.set_drop_hover(false); }
}

export function _show_slot_preview(tiler, canvas, tx, ty) {
    tiler._clear_drop_previews();
    const dims = compute_cell_dimensions(tiler.settings.icon_size());
    const snapped = snap_pixel_to_slot(tx - dims.width / 2,
        ty - dims.height / 2, canvas.local_wa, dims.width, dims.height, tiler.settings.start_corner(), dims.gap);
    canvas.preview.set_style(build_drop_preview_inline_style({
        width: dims.width,
            icon_px: dims.icon_px,
            border_width: tiler.settings.border_width(),
            border_radius: tiler.settings.border_radius(), border_color: tiler.settings.border_color_rgba(),
    }));
    canvas.preview.set_position(snapped.x, snapped.y); canvas.preview.show();
    return snapped;
}

export function _setup_drag_monitor(tiler, ) {
    if (!DND || typeof DND.addDragMonitor !== 'function') return;
    tiler.drag_monitor = {
        dragMotion: (ev) => {
            tiler._clear_drop_previews(); tiler.ext_hover_target = null;
            if (!ev?.source?.entry || ev.source.entry.is_special) return DND.DragMotionResult.CONTINUE;
            return find_open_file_manager_target_at(ev.x,
                ev.y, tiler.fm_cache) ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.CONTINUE;
        },
        dragDrop: (ev) => {
            tiler._clear_drop_previews();
            const tile = tiler.dragged_tile, entry = tiler.dragged_entry;
            if (!entry || entry.is_special || !ev?.clutterEvent) return DND.DragDropResult.CONTINUE;
            const [dx, dy] = ev.clutterEvent.get_coords(), fm_uri = find_open_file_manager_target_at(dx, dy, tiler.fm_cache);
            if (!fm_uri) return DND.DragDropResult.CONTINUE;
            tiler.dragged_entry = tiler.dragged_tile = null;
            if (!move_uri_to_target(entry.uri,
                fm_uri, () => tiler.scanner?.schedule_rescan(60))) return DND.DragDropResult.CONTINUE;
            tile?.finish_external_drop(ev.clutterEvent.get_time?.() ?? 0);
            return DND.DragDropResult.SUCCESS;
        },
    };
    DND.addDragMonitor(tiler.drag_monitor);
}

export function _prefetch_ext_dnd(tiler, ) {
    if (tiler.ext_dnd_uris || tiler.ext_dnd_reading) return;
    tiler.ext_dnd_reading = true;
    tiler.ext_dnd_cancellable?.cancel();
    const cancel = new Gio.Cancellable();
    tiler.ext_dnd_cancellable = cancel;
    read_external_dnd_uris(tiler.ext_dnd_source,
        (uris) => { tiler.ext_dnd_reading = false; if (uris.length > 0) tiler.ext_dnd_uris = uris; }, cancel);
}

export function _complete_external_drop(tiler, ) {
    const confirmed = tiler.ext_drop_confirmed, is_copy = tiler.ext_drop_is_copy;
    const target = tiler.ext_hover_target, src = tiler.ext_dnd_source, cached = tiler.ext_dnd_uris;
    tiler.ext_dnd_cancellable?.cancel();
    tiler.ext_dnd_cancellable = tiler.ext_hover_target = tiler.ext_dnd_uris = tiler.ext_dnd_reading = null;
    tiler.ext_drop_confirmed = tiler.ext_drop_is_copy = false;
    tiler._clear_drop_previews();
    if (!confirmed || !target) return;
    const apply_uris = (uris) => {
        if (!Array.isArray(uris) || uris.length === 0) return;
        if (target.kind === 'tile') {
            move_uris_to_target(uris, target.uri, () => tiler.scanner?.schedule_rescan(60), is_copy);
            return;
        }
        const desk_dir = Gio.File.new_for_path(resolve_desktop_dir_path()),
            moved = move_uris_to_target(uris, desk_dir.get_uri(), () => tiler.scanner?.schedule_rescan(60), is_copy);
        if (moved.length === 0) return;
        const dims = compute_cell_dimensions(tiler.settings.icon_size()), map = tiler.settings.icon_positions();
        const sorted = sort_desktop_entries(tiler.entries,
            tiler.settings.arrange_order(), tiler.settings.sort_special_folders());
        const slots = compute_dropped_file_slots({
            count: moved.length,
            start_col: target.col,
            start_row: target.row,
            custom_slots: map,
            entries: sorted,
        }, {
            workarea: target.local_wa,
            cell_width: dims.width,
            cell_height: dims.height,
            start_corner: tiler.settings.start_corner(),
            gap: dims.gap,
        });
        for (let i = 0; i < moved.length; i += 1) {
            const base = Gio.File.new_for_uri(moved[i]).get_basename(), s = slots[i];
            if (base && s) map[`file:${desk_dir.get_child(base).get_uri()}`] = { col: s.col, row: s.row };
        }
        tiler.settings.set_icon_positions(map);
    };
    if (cached && cached.length > 0) apply_uris(cached);
    else read_external_dnd_uris(src, apply_uris);
}

export function _attach_canvas_gestures(tiler, canvas, actor) {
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
            tiler._select_tile(null);
            const { x, y } = g.get_coords_abs();
            tiler.context_menu?.open_for_background(x, y);
        });
        add_bg('seabed-bg-select', Clutter.BUTTON_PRIMARY, () => {
            tiler._select_tile(null);
            tiler.context_menu?.close();
        });
        return;
    }
    canvas.press_sig = actor.connect('button-press-event', (_actor, event) => {
        if (event.get_source() !== actor) return Clutter.EVENT_PROPAGATE;
        const btn = event.get_button();
        if (btn === 1) { tiler._select_tile(null); tiler.context_menu?.close(); return Clutter.EVENT_PROPAGATE; }
        if (btn === 3) {
            const [sx, sy] = event.get_coords();
            tiler._select_tile(null);
            tiler.context_menu?.open_for_background(sx, sy);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    });
}

