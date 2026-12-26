// SPDX-License-Identifier: GPL-3.0-or-later
// Native compositor drag-and-drop monitor, external DND prefetch, and drop completion.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { compute_dropped_file_slots } from '../../core/desktop/desktop_grid.js';
import { sort_desktop_entries } from '../../core/desktop/entry_rules.js';
import { get_scaled_cell_metrics, hide_slot_previews } from './desktop_canvas.js';
import { find_fm_target_throttled, find_open_file_manager_target_at, read_external_dnd_uris } from './external_dnd.js';
import { resolve_desktop_dir_path } from './files/desktop_entries.js';
import { move_uris_to_target } from './files/file_actions.js';

const PENDING_DROP_TTL_US = 5 * 1000 * 1000;
const PENDING_DROP_MAX_SCANS = 5;

function is_same_parent_dir(src_uri, target_dir_uri) {
    try {
        const [src, dst] = [Gio.File.new_for_uri(src_uri), Gio.File.new_for_uri(target_dir_uri)];
        return Boolean(src.equal(dst) || src.get_parent()?.equal(dst));
    } catch (_e) { return false; }
}

function is_desk_actor(tiler, actor) {
    for (let cur = actor; cur; cur = cur.get_parent()) {
        if (cur._delegate?.set_drop_hover || tiler.canvases.some((c) => c.actor === cur)) return cur;
    }
    return null;
}

function clear_hover_state(tiler) {
    tiler._set_drop_hover_tile(null);
    hide_slot_previews(tiler.canvases);
    tiler.ext_hover_target = null;
}

function sync_hover_for_monitor(tiler, target_actor) {
    const hit = is_desk_actor(tiler, target_actor);
    if (hit) {
        const tile = hit._delegate?.set_drop_hover ? hit._delegate : null;
        if (tiler._hovered_drop_tile && tiler._hovered_drop_tile !== tile) tiler._set_drop_hover_tile(null);
        return true;
    }
    if (tiler._hovered_drop_tile || tiler.ext_hover_target || tiler.canvases.some((c) => c.preview.visible)) {
        clear_hover_state(tiler);
    }
    return false;
}

function handle_monitor_motion(tiler, ev) {
    if (sync_hover_for_monitor(tiler, ev?.targetActor || null)) return DND.DragMotionResult.CONTINUE;
    if (!ev?.source?.entry || ev.source.entry.is_special) return DND.DragMotionResult.CONTINUE;
    const fm_uri = find_fm_target_throttled(tiler, ev.x, ev.y, ev.targetActor);
    if (!fm_uri) return DND.DragMotionResult.CONTINUE;
    clear_hover_state(tiler);
    const is_copy = Boolean(global.get_pointer()[2] & Clutter.ModifierType.CONTROL_MASK);
    if (!is_copy && is_same_parent_dir(ev.source.entry.uri, fm_uri)) return DND.DragMotionResult.CONTINUE;
    return is_copy ? DND.DragMotionResult.COPY_DROP : DND.DragMotionResult.MOVE_DROP;
}

function handle_monitor_drop(tiler, ev) {
    if (is_desk_actor(tiler, ev?.targetActor || null)) return DND.DragDropResult.CONTINUE;
    tiler._set_drop_hover_tile(null);
    hide_slot_previews(tiler.canvases);
    const [tile, entry] = [tiler.dragged_tile, tiler.dragged_entry];
    const ok_tile = Boolean(tile && tile._draggable?._dragActor === ev?.dropActor);
    if (!ok_tile || !entry || entry.is_special || !ev?.clutterEvent) return DND.DragDropResult.CONTINUE;
    const [dx, dy] = ev.clutterEvent.get_coords();
    const fm_uri = find_open_file_manager_target_at(dx, dy, tiler.fm_cache, ev.targetActor);
    if (!fm_uri) return DND.DragDropResult.CONTINUE;
    const is_copy = Boolean(ev.clutterEvent.get_state() & Clutter.ModifierType.CONTROL_MASK);
    if (!is_copy && is_same_parent_dir(entry.uri, fm_uri)) return DND.DragDropResult.CONTINUE;
    const sel = tiler.selection?.has(entry.id) ? tiler.selection.get_selected_entries() : [entry];
    const uris = sel.filter((e) => e && !e.is_special && e.uri).map((e) => e.uri);
    if (uris.length === 0) return DND.DragDropResult.CONTINUE;
    if (move_uris_to_target(uris, fm_uri, () => tiler.scanner?.schedule_rescan(60),
        is_copy, tiler.transfer_cancellable).length === 0) return DND.DragDropResult.CONTINUE;
    Object.assign(tiler, { dragged_entry: null, dragged_tile: null });
    tile.finish_external_drop(ev.clutterEvent.get_time());
    return DND.DragDropResult.SUCCESS;
}

export function setup_drag_monitor(tiler) {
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
        tiler.ext_dnd_uris = uris;
        if (uris.length === 0 && tiler.ext_hover_target) clear_hover_state(tiler);
    }, cancel);
}

function place_dropped_desktop_uris(tiler, target, desk_dir, moved) {
    const dims = get_scaled_cell_metrics(tiler.settings.icon_size());
    const [map, moved_ids] = [tiler.settings.icon_positions(), new Set()];
    for (const u of moved) {
        const base = Gio.File.new_for_uri(u).get_basename();
        if (base) moved_ids.add(`file:${desk_dir.get_child(base).get_uri()}`);
    }
    const existing = tiler.entries.filter((e) => !moved_ids.has(e.id));
    const sorted = sort_desktop_entries(existing, tiler.settings.arrange_order(), tiler.settings.sort_special_folders());
    const slots = compute_dropped_file_slots(
        { count: moved.length, start_col: target.col, start_row: target.row, custom_slots: map, entries: sorted }, {
            workarea: target.local_wa, cell_width: dims.width, cell_height: dims.height,
            start_corner: tiler.settings.start_corner(), gap: dims.gap, pad: dims.pad,
        });
    for (let i = 0; i < moved.length; i += 1) {
        const [base, s] = [Gio.File.new_for_uri(moved[i]).get_basename(), slots[i]];
        if (base && s) map[`file:${desk_dir.get_child(base).get_uri()}`] = { col: s.col, row: s.row };
    }
    tiler.settings.set_icon_positions(map);
}

export function apply_pending_drop_placements(tiler, entries) {
    if (tiler.pending_drop_placements.length === 0) return;
    const now_us = GLib.get_monotonic_time();
    const present = new Set();
    for (const e of entries) if (!e.is_special && e.path) present.add(GLib.path_get_basename(e.path));
    const keep = [];
    for (const item of tiler.pending_drop_placements.splice(0)) {
        const [confirmed, remaining] = [[], []];
        for (const u of item.queued) {
            const base = Gio.File.new_for_uri(u).get_basename();
            if (!base || item.pre_existing.has(base)) continue;
            if (present.has(base)) confirmed.push(u);
            else remaining.push(u);
        }
        if (confirmed.length > 0) place_dropped_desktop_uris(tiler, item.target, item.desk_dir, confirmed);
        item.scans = (item.scans || 0) + 1;
        if (remaining.length > 0 && item.scans < PENDING_DROP_MAX_SCANS && now_us < item.expires_us) {
            item.queued = remaining;
            keep.push(item);
        }
    }
    tiler.pending_drop_placements.push(...keep);
}

export function disconnect_ext_key_sig(tiler) {
    if (!tiler.ext_key_sig) return;
    try { global.stage.disconnect(tiler.ext_key_sig); } catch (_e) { /* stage already disposed */ }
    tiler.ext_key_sig = 0;
}

function apply_external_drop_uris(tiler, target, is_copy, uris) {
    if (!tiler.settings || !Array.isArray(uris) || uris.length === 0) return;
    if (target.kind === 'tile') {
        move_uris_to_target(uris, target.uri, () => tiler.scanner?.schedule_rescan(60), is_copy, tiler.transfer_cancellable);
        return;
    }
    const desk_dir = Gio.File.new_for_path(resolve_desktop_dir_path());
    const pre_existing = new Set();
    for (const e of tiler.entries) if (!e.is_special && e.path) pre_existing.add(GLib.path_get_basename(e.path));
    let queued = [];
    queued = move_uris_to_target(uris, desk_dir.get_uri(), (ok) => {
        if (!tiler.settings) return;
        if (ok && queued.length > 0) {
            tiler.pending_drop_placements.push({
                target, desk_dir, pre_existing, queued,
                expires_us: GLib.get_monotonic_time() + PENDING_DROP_TTL_US, scans: 0,
            });
        }
        tiler.scanner?.schedule_rescan(60);
    }, is_copy, tiler.transfer_cancellable);
}

function cancel_ext_dnd_read(tiler) {
    tiler.ext_dnd_cancellable?.cancel();
    Object.assign(tiler, { ext_dnd_reading: false, ext_dnd_pending_drop: null, ext_dnd_cancellable: null });
}

function complete_external_drop(tiler) {
    disconnect_ext_key_sig(tiler);
    const [cancelled, target, src, cached] = [
        tiler.ext_dnd_cancelled, tiler.ext_hover_target, tiler.ext_dnd_source, tiler.ext_dnd_uris,
    ];
    const [was_reading, last_mods] = [Boolean(tiler.ext_dnd_reading), tiler.ext_dnd_last_mods || 0];
    clear_hover_state(tiler);
    Object.assign(tiler, { ext_dnd_cancelled: false, ext_dnd_last_mods: 0, ext_dnd_uris: null, ext_dnd_pending_drop: null });
    const [px, py, mods] = global.get_pointer();
    const btn_mask = Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK;
    const hit = !cancelled && target && !Main.overview.visible && (mods & btn_mask) === 0
        ? global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, px, py) : null;
    if (!is_desk_actor(tiler, hit)) return cancel_ext_dnd_read(tiler);
    const is_copy = Boolean((mods | last_mods) & Clutter.ModifierType.CONTROL_MASK);
    if (cached) {
        cancel_ext_dnd_read(tiler);
        if (cached.length > 0) apply_external_drop_uris(tiler, target, is_copy, cached);
        return undefined;
    }
    if (was_reading && tiler.ext_dnd_cancellable && !tiler.ext_dnd_cancellable.is_cancelled()) {
        tiler.ext_dnd_pending_drop = { target, is_copy, cancel: tiler.ext_dnd_cancellable };
        return undefined;
    }
    cancel_ext_dnd_read(tiler);
    const cancel = new Gio.Cancellable();
    tiler.ext_dnd_cancellable = cancel;
    read_external_dnd_uris(src, (uris) => {
        if (tiler.ext_dnd_cancellable === cancel) tiler.ext_dnd_cancellable = null;
        apply_external_drop_uris(tiler, target, is_copy, uris);
    }, cancel);
    return undefined;
}

export function bind_ext_dnd_signals(tiler, sub) {
    sub(global.display.get_selection(), 'owner-changed', (_s, t, src) => {
        if (t !== Meta.SelectionType.SELECTION_DND) return;
        if (!src) {
            tiler.ext_dnd_source = null;
            if (!tiler.ext_dnd_pending_drop && !tiler.ext_key_sig) { cancel_ext_dnd_read(tiler); tiler.ext_dnd_uris = null; }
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
        tiler.ext_key_sig = global.stage.connect('captured-event', (_a, ev) => {
            if (ev.type() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                tiler.ext_dnd_cancelled = true;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        if (!tiler.ext_dnd_uris && !tiler.ext_dnd_reading) prefetch_ext_dnd(tiler);
    });
    sub(Main.xdndHandler, 'drag-end', () => complete_external_drop(tiler));
}
