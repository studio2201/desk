// SPDX-License-Identifier: GPL-3.0-or-later
// External drag-and-drop URI reader and open file-manager window target lookup.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { parse_uri_list, resolve_meta_window_target, select_dnd_mime } from '../../core/desktop/entry_rules.js';

const DND_DECODER = new TextDecoder('utf-8');

function is_fm_absent(err) {
    return Boolean(
        err?.matches?.(Gio.DBusError, Gio.DBusError.SERVICE_UNKNOWN) ||
        err?.matches?.(Gio.DBusError, Gio.DBusError.NAME_HAS_NO_OWNER),
    );
}

export function refresh_file_manager_cache(cache, cancel = null) {
    if (cancel?.is_cancelled()) return;
    try {
        Gio.DBus.session.call(
            'org.freedesktop.FileManager1', '/org/freedesktop/FileManager1',
            'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', ['org.freedesktop.FileManager1']),
            new GLib.VariantType('(a{sv})'), Gio.DBusCallFlags.NO_AUTO_START, 400, cancel,
            (conn, res) => {
                if (cancel?.is_cancelled()) return;
                try {
                    const [props] = conn.call_finish(res).deepUnpack();
                    cache.win_map = props.OpenWindowsWithLocations
                        ? props.OpenWindowsWithLocations.deepUnpack() : {};
                } catch (err) {
                    if (cancel?.is_cancelled() || err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                    cache.win_map = {};
                    if (!is_fm_absent(err)) {
                        console.warn(`[desk] FileManager1 GetAll failed: ${err.message}`);
                    }
                }
            },
        );
    } catch (err) {
        cache.win_map = {};
        console.warn(`[desk] Failed to query FileManager1 properties: ${err.message}`);
    }
}

function find_meta_window_at(sx, sy, target_actor = null) {
    if (!global.window_group.visible || Main.overview.visible) return null;
    return resolve_meta_window_target(
        target_actor, () => global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, sx, sy));
}

export function find_open_file_manager_target_at(sx, sy, cache, target_actor = null) {
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || !cache?.win_map || Object.keys(cache.win_map).length === 0) {
        return null;
    }
    const meta_win = find_meta_window_at(sx, sy, target_actor);
    if (!meta_win) return null;
    const obj_path = meta_win.get_gtk_window_object_path() || '';
    if (!obj_path) return null;
    for (const [key, uris] of Object.entries(cache.win_map)) {
        if ((key === obj_path || key.endsWith(obj_path)) && Array.isArray(uris) && uris.length > 0) {
            return uris[0];
        }
    }
    return null;
}

// Motion events fire per frame; the stage pick + window scan above is too heavy for that,
// so throttle to one pick per 50 ms per 8px pointer bucket.
const FM_PICK_THROTTLE_US = 50 * 1000;

export function find_fm_target_throttled(tiler, sx, sy, target_actor = null) {
    const now_us = GLib.get_monotonic_time();
    const px = Math.round((sx ?? 0) / 8);
    const py = Math.round((sy ?? 0) / 8);
    const cached = tiler._fm_pick_cache;
    if (cached && cached.px === px && cached.py === py && now_us - cached.us < FM_PICK_THROTTLE_US) return cached.uri;
    const uri = find_open_file_manager_target_at(sx, sy, tiler.fm_cache, target_actor);
    tiler._fm_pick_cache = { us: now_us, px, py, uri };
    return uri;
}

function transfer_selection_dnd(on_uris, finish_bytes, cancel) {
    if (cancel?.is_cancelled()) return;
    try {
        const sel = global.display.get_selection();
        const dnd_t = Meta.SelectionType.SELECTION_DND;
        const mime = select_dnd_mime(sel.get_mimetypes(dnd_t));
        if (!mime) {
            on_uris([]);
            return;
        }
        const out = Gio.MemoryOutputStream.new_resizable();
        sel.transfer_async(dnd_t, mime, -1, out, cancel, (s, res) => {
            try {
                s.transfer_finish(res);
                finish_bytes(out.steal_as_bytes());
            } catch (err) {
                if (!cancel?.is_cancelled()) {
                    console.warn(`[desk] DND selection transfer failed: ${err.message}`);
                    on_uris([]);
                }
            }
        });
    } catch (err) {
        if (!cancel?.is_cancelled()) {
            console.warn(`[desk] Failed to initiate DND selection transfer: ${err.message}`);
            on_uris([]);
        }
    }
}

export function read_external_dnd_uris(src_snapshot, on_uris, cancel = null) {
    const finish_bytes = (bytes) => {
        if (cancel?.is_cancelled()) return;
        on_uris(bytes ? parse_uri_list(DND_DECODER.decode(bytes.toArray())) : []);
    };
    const try_transfer = () => {
        if (!cancel?.is_cancelled()) transfer_selection_dnd(on_uris, finish_bytes, cancel);
    };
    try {
        if (src_snapshot) {
            const mime = select_dnd_mime(src_snapshot.get_mimetypes());
            if (!mime) {
                on_uris([]);
                return;
            }
            src_snapshot.read_async(mime, cancel, (s, res) => {
                if (cancel?.is_cancelled()) return;
                let inp;
                try {
                    inp = s.read_finish(res);
                } catch (err) {
                    if (!cancel?.is_cancelled()) {
                        console.debug(`[desk] DND snapshot read_finish fallback: ${err.message}`);
                        try_transfer();
                    }
                    return;
                }
                const out = Gio.MemoryOutputStream.new_resizable();
                const flags = Gio.OutputStreamSpliceFlags.CLOSE_SOURCE | Gio.OutputStreamSpliceFlags.CLOSE_TARGET;
                out.splice_async(inp, flags, GLib.PRIORITY_DEFAULT, cancel, (o, sres) => {
                    try {
                        o.splice_finish(sres);
                        finish_bytes(o.steal_as_bytes());
                    } catch (err) {
                        if (!cancel?.is_cancelled()) {
                            console.debug(`[desk] DND snapshot splice_finish fallback: ${err.message}`);
                            try_transfer();
                        }
                    }
                });
            });
            return;
        }
    } catch (err) {
        console.warn(`[desk] DND source snapshot read failed: ${err.message}`);
    }
    try_transfer();
}
