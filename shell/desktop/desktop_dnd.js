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

function is_same_parent_dir(src_uri, target_dir_uri) {
    try {
        const src = Gio.File.new_for_uri(src_uri);
        const dst = Gio.File.new_for_uri(target_dir_uri);
        return Boolean(src.equal(dst) || src.get_parent()?.equal(dst));
    } catch (_e) {
        return false;
    }
}

function sync_hover_for_monitor(tiler, target_actor) {
    for (let cur = target_actor; cur; cur = cur.get_parent?.() || null) {
        const is_tile = Boolean(cur._delegate?.set_drop_hover);
        if (is_tile || tiler.canvases.some((c) => c.actor === cur)) {
            if (tiler._hovered_drop_tile && (!is_tile || tiler._hovered_drop_tile !== cur._delegate)) {
                tiler._hovered_drop_tile.set_drop_hover(false);
                tiler._hovered_drop_tile = null;
            }
            return;
        }
    }
    clear_drop_previews(tiler.canvases);
    tiler._hovered_drop_tile = null;
    tiler.ext_hover_target = null;
}

function handle_monitor_motion(tiler, ev) {
    sync_hover_for_monitor(tiler, ev?.targetActor || null);
    if (!ev?.source?.entry || ev.source.entry.is_special) return DND.DragMotionResult.CONTINUE;
    const fm_uri = find_open_file_manager_target_at(ev.x, ev.y, tiler.fm_cache);
    if (!fm_uri) return DND.DragMotionResult.CONTINUE;
    clear_drop_previews(tiler.canvases);
    Object.assign(tiler, { _hovered_drop_tile: null, ext_hover_target: null });
    const is_copy = Boolean((global.get_pointer?.()[2] ?? 0) & Clutter.ModifierType.CONTROL_MASK);
    if (!is_copy && is_same_parent_dir(ev.source.entry.uri, fm_uri)) return DND.DragMotionResult.CONTINUE;
    return is_copy ? DND.DragMotionResult.COPY_DROP : DND.DragMotionResult.MOVE_DROP;
}

function handle_monitor_drop(tiler, ev) {
    clear_drop_previews(tiler.canvases);
    tiler._hovered_drop_tile = null;
    const tile = tiler.dragged_tile;
    const entry = tiler.dragged_entry;
    const ok_tile = Boolean(tile &&
        (ev?.source === tile || ev?.dropActor === tile.actor || tile._draggable?._dragActor === ev?.dropActor));
    if (!ok_tile || !entry || entry.is_special || !ev?.clutterEvent) return DND.DragDropResult.CONTINUE;
    const [dx, dy] = ev.clutterEvent.get_coords();
    const fm_uri = find_open_file_manager_target_at(dx, dy, tiler.fm_cache);
    if (!fm_uri) return DND.DragDropResult.CONTINUE;
    const mods = ev.clutterEvent.get_state?.() ?? global.get_pointer?.()[2] ?? 0;
    const is_copy = Boolean(mods & Clutter.ModifierType.CONTROL_MASK);
    if (!is_copy && is_same_parent_dir(entry.uri, fm_uri)) return DND.DragDropResult.CONTINUE;
    Object.assign(tiler, { dragged_entry: null, dragged_tile: null });
    if (!move_uri_to_target(entry.uri, fm_uri, () => tiler.scanner?.schedule_rescan(60), is_copy)) {
        return DND.DragDropResult.CONTINUE;
    }
    tile.finish_external_drop(ev.clutterEvent.get_time?.() ?? 0);
    return DND.DragDropResult.SUCCESS;
}

export function setup_drag_monitor(tiler) {
    if (!DND || typeof DND.addDragMonitor !== 'function') return;
    tiler.drag_monitor = {
        dragMotion: (ev) => handle_monitor_motion(tiler, ev),
        dragDrop: (ev) => handle_monitor_drop(tiler, ev),
    };
    DND.addDragMonitor(tiler.drag_monitor);
}

export function prefetch_ext_dnd(tiler) {
    if (tiler.ext_dnd_uris || tiler.ext_dnd_reading) return;
    tiler.ext_dnd_reading = true;
    tiler.ext_dnd_cancellable?.cancel();
    const cancel = new Gio.Cancellable();
    tiler.ext_dnd_cancellable = cancel;
    read_external_dnd_uris(tiler.ext_dnd_source, (uris) => {
        if (cancel.is_cancelled()) return;
        if (tiler.ext_dnd_cancellable === cancel) tiler.ext_dnd_cancellable = null;
        tiler.ext_dnd_reading = false;
        const pending = tiler.ext_dnd_pending_drop;
        if (pending && pending.cancel === cancel) {
            tiler.ext_dnd_pending_drop = null;
            tiler.ext_dnd_uris = null;
            apply_external_drop_uris(tiler, pending.target, pending.is_copy, uris);
            return;
        }
        if (uris.length > 0) tiler.ext_dnd_uris = uris;
    }, cancel);
}

function place_dropped_desktop_uris(tiler, target, desk_dir, moved) {
    const dims = compute_cell_dimensions(tiler.settings.icon_size());
    const map = tiler.settings.icon_positions();
    const sorted = sort_desktop_entries(
        tiler.entries, tiler.settings.arrange_order(), tiler.settings.sort_special_folders(),
    );
    const slots = compute_dropped_file_slots(
        { count: moved.length, start_col: target.col, start_row: target.row, custom_slots: map, entries: sorted },
        {
            workarea: target.local_wa, cell_width: dims.width, cell_height: dims.height,
            start_corner: tiler.settings.start_corner(), gap: dims.gap,
        },
    );
    for (let i = 0; i < moved.length; i += 1) {
        const base = Gio.File.new_for_uri(moved[i]).get_basename();
        const s = slots[i];
        if (base && s) map[`file:${desk_dir.get_child(base).get_uri()}`] = { col: s.col, row: s.row };
    }
    tiler.settings.set_icon_positions(map);
}

function is_seabed_drop_actor(tiler, actor) {
    let cur = actor;
    while (cur) {
        if (tiler.canvases.some((c) => c.actor === cur)) return true;
        cur = cur.get_parent?.() || null;
    }
    return false;
}

export function disconnect_ext_key_sig(tiler) {
    if (tiler.ext_key_sig) {
        try {
            global.stage?.disconnect(tiler.ext_key_sig);
        } catch (_e) {
            /* stage already disposed */
        }
        tiler.ext_key_sig = 0;
    }
}

function apply_external_drop_uris(tiler, target, is_copy, uris) {
    if (!tiler.settings || !Array.isArray(uris) || uris.length === 0) return;
    if (target.kind === 'tile') {
        move_uris_to_target(uris, target.uri, () => tiler.scanner?.schedule_rescan(60), is_copy);
        return;
    }
    const desk_dir = Gio.File.new_for_path(resolve_desktop_dir_path());
    const pre_existing = new Set();
    for (const u of uris) {
        try {
            const base = Gio.File.new_for_uri(u).get_basename();
            if (base && desk_dir.get_child(base).query_exists(null)) pre_existing.add(base);
        } catch (_e) { /* invalid URI skipped by transfer */ }
    }
    let queued = [];
    queued = move_uris_to_target(uris, desk_dir.get_uri(), (ok) => {
        if (!tiler.settings) return;
        if (ok) {
            const confirmed = [];
            for (const u of queued) {
                const base = Gio.File.new_for_uri(u).get_basename();
                if (base && !pre_existing.has(base) && desk_dir.get_child(base).query_exists(null)) confirmed.push(u);
            }
            if (confirmed.length > 0) place_dropped_desktop_uris(tiler, target, desk_dir, confirmed);
        }
        tiler.scanner?.schedule_rescan(60);
    }, is_copy);
}

function cancel_ext_dnd_read(tiler) {
    tiler.ext_dnd_reading = false;
    tiler.ext_dnd_pending_drop = null;
    tiler.ext_dnd_cancellable?.cancel();
    tiler.ext_dnd_cancellable = null;
}

function complete_external_drop(tiler) {
    disconnect_ext_key_sig(tiler);
    const cancelled = tiler.ext_dnd_cancelled;
    const target = tiler.ext_hover_target;
    const src = tiler.ext_dnd_source;
    const cached = tiler.ext_dnd_uris;
    const was_reading = Boolean(tiler.ext_dnd_reading);
    const last_mods = tiler.ext_dnd_last_mods || 0;
    Object.assign(tiler, {
        ext_hover_target: null, ext_dnd_cancelled: false, ext_dnd_last_mods: 0,
        ext_dnd_uris: null, ext_dnd_pending_drop: null, _hovered_drop_tile: null,
    });
    clear_drop_previews(tiler.canvases);
    const [px, py, mods = 0] = global.get_pointer?.() ?? [0, 0, 0];
    const btn_mask = Clutter.ModifierType.BUTTON1_MASK |
        Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK;
    const hit = !cancelled && target && !Main.overview?.visible && (mods & btn_mask) === 0
        ? (global.stage?.get_actor_at_pos?.(Clutter.PickMode.REACTIVE, px, py) || null) : null;
    if (!is_seabed_drop_actor(tiler, hit)) {
        cancel_ext_dnd_read(tiler);
        return;
    }
    const ctrl = Clutter.ModifierType.CONTROL_MASK;
    const is_copy = Boolean((mods & ctrl) || (last_mods & ctrl));
    if (cached && cached.length > 0) {
        cancel_ext_dnd_read(tiler);
        apply_external_drop_uris(tiler, target, is_copy, cached);
        return;
    }
    if (was_reading && tiler.ext_dnd_cancellable && !tiler.ext_dnd_cancellable.is_cancelled()) {
        tiler.ext_dnd_pending_drop = { target, is_copy, cancel: tiler.ext_dnd_cancellable };
        return;
    }
    cancel_ext_dnd_read(tiler);
    const cancel = new Gio.Cancellable();
    tiler.ext_dnd_cancellable = cancel;
    read_external_dnd_uris(src, (uris) => {
        if (tiler.ext_dnd_cancellable === cancel) tiler.ext_dnd_cancellable = null;
        apply_external_drop_uris(tiler, target, is_copy, uris);
    }, cancel);
}

export function bind_ext_dnd_signals(tiler, sub) {
    sub(global.display?.get_selection?.(), 'owner-changed', (_s, t, src) => {
        if (t !== Meta.SelectionType.SELECTION_DND) return;
        if (!src) {
            tiler.ext_dnd_source = null;
            return;
        }
        tiler.ext_dnd_cancellable?.cancel();
        Object.assign(tiler, {
            ext_dnd_cancellable: null, ext_dnd_pending_drop: null,
            ext_dnd_source: src, ext_dnd_uris: null, ext_dnd_reading: false,
        });
        prefetch_ext_dnd(tiler);
    });
    sub(Main.xdndHandler, 'drag-begin', () => {
        disconnect_ext_key_sig(tiler);
        Object.assign(tiler, {
            ext_hover_target: null, ext_dnd_cancelled: false, ext_dnd_last_mods: 0, ext_dnd_pending_drop: null,
        });
        tiler.ext_key_sig = global.stage?.connect('captured-event', (_a, ev) => {
            if (ev.type() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                tiler.ext_dnd_cancelled = true;
            }
            return Clutter.EVENT_PROPAGATE;
        }) || 0;
        if (!tiler.ext_dnd_uris && !tiler.ext_dnd_reading) {
            prefetch_ext_dnd(tiler);
        }
    });
    sub(Main.xdndHandler, 'drag-end', () => complete_external_drop(tiler));
}
