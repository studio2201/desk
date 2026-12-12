// SPDX-License-Identifier: GPL-3.0-or-later
// Native compositor drag-and-drop monitor, external DND prefetch, and drop completion.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { compute_dropped_file_slots } from '../../core/desktop/desktop_grid.js';
import { sort_desktop_entries } from '../../core/desktop/entry_rules.js';
import { compute_cell_dimensions } from '../../core/ui/tile_style.js';
import { clear_drop_previews } from './desktop_canvas.js';
import { find_open_file_manager_target_at, read_external_dnd_uris } from './external_dnd.js';
import { resolve_desktop_dir_path } from './files/desktop_entries.js';
import { move_uri_to_target, move_uris_to_target } from './files/file_actions.js';

export function setup_drag_monitor(tiler) {
    if (!DND || typeof DND.addDragMonitor !== 'function') {
        return;
    }
    tiler.drag_monitor = {
        dragMotion: (ev) => {
            clear_drop_previews(tiler.canvases);
            tiler.ext_hover_target = null;
            if (!ev?.source?.entry || ev.source.entry.is_special) {
                return DND.DragMotionResult.CONTINUE;
            }
            return find_open_file_manager_target_at(ev.x, ev.y, tiler.fm_cache)
                ? DND.DragMotionResult.MOVE_DROP
                : DND.DragMotionResult.CONTINUE;
        },
        dragDrop: (ev) => {
            clear_drop_previews(tiler.canvases);
            const tile = tiler.dragged_tile;
            const entry = tiler.dragged_entry;
            if (!entry || entry.is_special || !ev?.clutterEvent) {
                return DND.DragDropResult.CONTINUE;
            }
            const [dx, dy] = ev.clutterEvent.get_coords();
            const fm_uri = find_open_file_manager_target_at(dx, dy, tiler.fm_cache);
            if (!fm_uri) {
                return DND.DragDropResult.CONTINUE;
            }
            tiler.dragged_entry = null;
            tiler.dragged_tile = null;
            if (!move_uri_to_target(entry.uri, fm_uri, () => tiler.scanner?.schedule_rescan(60))) {
                return DND.DragDropResult.CONTINUE;
            }
            tile?.finish_external_drop(ev.clutterEvent.get_time?.() ?? 0);
            return DND.DragDropResult.SUCCESS;
        },
    };
    DND.addDragMonitor(tiler.drag_monitor);
}

export function prefetch_ext_dnd(tiler) {
    if (tiler.ext_dnd_uris || tiler.ext_dnd_reading) {
        return;
    }
    tiler.ext_dnd_reading = true;
    tiler.ext_dnd_cancellable?.cancel();
    const cancel = new Gio.Cancellable();
    tiler.ext_dnd_cancellable = cancel;
    read_external_dnd_uris(
        tiler.ext_dnd_source,
        (uris) => {
            tiler.ext_dnd_reading = false;
            if (uris.length > 0) {
                tiler.ext_dnd_uris = uris;
            }
        },
        cancel,
    );
}

function place_dropped_desktop_uris(tiler, target, desk_dir, moved) {
    const dims = compute_cell_dimensions(tiler.settings.icon_size());
    const map = tiler.settings.icon_positions();
    const sorted = sort_desktop_entries(
        tiler.entries,
        tiler.settings.arrange_order(),
        tiler.settings.sort_special_folders(),
    );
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
        const base = Gio.File.new_for_uri(moved[i]).get_basename();
        const s = slots[i];
        if (base && s) {
            map[`file:${desk_dir.get_child(base).get_uri()}`] = { col: s.col, row: s.row };
        }
    }
    tiler.settings.set_icon_positions(map);
}

function apply_external_drop_uris(tiler, target, is_copy, uris) {
    if (!Array.isArray(uris) || uris.length === 0) {
        return;
    }
    if (target.kind === 'tile') {
        move_uris_to_target(uris, target.uri, () => tiler.scanner?.schedule_rescan(60), is_copy);
        return;
    }
    const desk_dir = Gio.File.new_for_path(resolve_desktop_dir_path());
    const moved = move_uris_to_target(
        uris,
        desk_dir.get_uri(),
        () => tiler.scanner?.schedule_rescan(60),
        is_copy,
    );
    if (moved.length === 0) {
        return;
    }
    place_dropped_desktop_uris(tiler, target, desk_dir, moved);
}

function complete_external_drop(tiler) {
    const confirmed = tiler.ext_drop_confirmed;
    const is_copy = tiler.ext_drop_is_copy;
    const target = tiler.ext_hover_target;
    const src = tiler.ext_dnd_source;
    const cached = tiler.ext_dnd_uris;
    tiler.ext_dnd_cancellable?.cancel();
    tiler.ext_dnd_cancellable = null;
    tiler.ext_hover_target = null;
    tiler.ext_dnd_uris = null;
    tiler.ext_dnd_reading = false;
    tiler.ext_drop_confirmed = false;
    tiler.ext_drop_is_copy = false;
    clear_drop_previews(tiler.canvases);
    if (!confirmed || !target) {
        return;
    }
    if (cached && cached.length > 0) {
        apply_external_drop_uris(tiler, target, is_copy, cached);
    } else {
        read_external_dnd_uris(src, (uris) => apply_external_drop_uris(tiler, target, is_copy, uris));
    }
}

export function capture_ext_drop(tiler) {
    tiler.ext_drop_confirmed = true;
    const mods = global.get_pointer?.()[2] ?? 0;
    tiler.ext_drop_is_copy = Boolean(mods & Clutter.ModifierType.CONTROL_MASK);
}

export function bind_ext_dnd_signals(tiler, sub) {
    sub(global.display?.get_selection?.(), 'owner-changed', (_s, t, src) => {
        if (t === Meta.SelectionType.SELECTION_DND && src) {
            Object.assign(tiler, { ext_dnd_source: src, ext_dnd_uris: null, ext_dnd_reading: false });
            prefetch_ext_dnd(tiler);
        }
    });
    sub(Main.xdndHandler, 'drag-begin', () => {
        tiler.ext_dnd_cancellable?.cancel();
        Object.assign(tiler, {
            ext_dnd_cancellable: null, ext_hover_target: null,
            ext_dnd_reading: false, ext_drop_confirmed: false, ext_drop_is_copy: false,
        });
        prefetch_ext_dnd(tiler);
    });
    sub(Main.xdndHandler, 'drag-end', () => complete_external_drop(tiler));
}
