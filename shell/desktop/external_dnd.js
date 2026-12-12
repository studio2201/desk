// SPDX-License-Identifier: GPL-3.0-or-later
// External drag-and-drop URI reader and open file-manager window target lookup.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { parse_uri_list } from '../../core/desktop/entry_rules.js';

const DND_MIME_TYPES = Object.freeze(['text/uri-list', 'x-special/gnome-icon-list']);
const DND_DECODER = new TextDecoder('utf-8');

function is_fm_absent(err) {
    return Boolean(
        err?.matches?.(Gio.DBusError, Gio.DBusError.SERVICE_UNKNOWN) ||
        err?.matches?.(Gio.DBusError, Gio.DBusError.NAME_HAS_NO_OWNER),
    );
}

export function refresh_file_manager_cache(cache) {
    try {
        Gio.DBus.session.call(
            'org.freedesktop.FileManager1', '/org/freedesktop/FileManager1',
            'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', ['org.freedesktop.FileManager1']),
            new GLib.VariantType('(a{sv})'), Gio.DBusCallFlags.NO_AUTO_START, 400, null,
            (conn, res) => {
                try {
                    const [props] = conn.call_finish(res).deepUnpack();
                    cache.win_map = props.OpenWindowsWithLocations
                        ? props.OpenWindowsWithLocations.deepUnpack()
                        : {};
                    cache.locs = props.OpenLocations ? props.OpenLocations.deepUnpack() : [];
                } catch (err) {
                    cache.win_map = {};
                    cache.locs = [];
                    if (!is_fm_absent(err)) {
                        console.warn(`[seabed] FileManager1 GetAll failed: ${err.message}`);
                    }
                }
            },
        );
    } catch (err) {
        cache.win_map = {};
        cache.locs = [];
        console.warn(`[seabed] Failed to query FileManager1 properties: ${err.message}`);
    }
}

function find_meta_window_at(sx, sy) {
    if (!global.window_group?.visible || Main.overview?.visible) {
        return null;
    }
    let cur = global.stage?.get_actor_at_pos?.(Clutter.PickMode.REACTIVE, sx, sy) || null;
    while (cur) {
        const win = cur.meta_window || cur.get_meta_window?.() || null;
        if (win) {
            return cur.visible && !win.minimized && (win.showing_on_its_workspace?.() ?? true) ? win : null;
        }
        cur = cur.get_parent?.() || null;
    }
    return null;
}

export function find_open_file_manager_target_at(sx, sy, cache) {
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || !cache?.win_map) {
        return null;
    }
    const meta_win = find_meta_window_at(sx, sy);
    if (!meta_win) {
        return null;
    }
    const obj_path = meta_win.get_gtk_window_object_path?.() || '';
    if (!obj_path) {
        return null;
    }
    for (const [key, uris] of Object.entries(cache.win_map)) {
        if ((key === obj_path || key.endsWith(obj_path)) && Array.isArray(uris) && uris.length > 0) {
            return uris[0];
        }
    }
    return null;
}

function transfer_selection_dnd(on_uris, finish_bytes, cancel) {
    if (cancel?.is_cancelled()) {
        return;
    }
    try {
        const sel = global.display?.get_selection?.();
        const dnd_t = Meta.SelectionType.SELECTION_DND;
        if (!sel || typeof sel.transfer_async !== 'function') {
            on_uris([]);
            return;
        }
        const mimes = sel.get_mimetypes?.(dnd_t) || [];
        const mime = DND_MIME_TYPES.find((m) => mimes.includes(m));
        if (!mime) {
            on_uris([]);
            return;
        }
        const out = Gio.MemoryOutputStream.new_resizable();
        sel.transfer_async(dnd_t, mime, -1, out, cancel, (s, res) => {
            try {
                s.transfer_finish(res);
                const bytes = out.steal_as_bytes();
                out.close_async(GLib.PRIORITY_DEFAULT, null, null);
                finish_bytes(bytes);
            } catch (err) {
                if (!cancel?.is_cancelled()) {
                    console.warn(`[seabed] DND selection transfer failed: ${err.message}`);
                    on_uris([]);
                }
            }
        });
    } catch (err) {
        if (!cancel?.is_cancelled()) {
            console.warn(`[seabed] Failed to initiate DND selection transfer: ${err.message}`);
            on_uris([]);
        }
    }
}

export function read_external_dnd_uris(src_snapshot, on_uris, cancel = null) {
    const finish_bytes = (bytes) => {
        if (cancel?.is_cancelled()) {
            return;
        }
        const uris = bytes ? parse_uri_list(DND_DECODER.decode(bytes.toArray())) : [];
        on_uris(uris);
    };
    const try_transfer = () => {
        if (cancel?.is_cancelled()) {
            return;
        }
        transfer_selection_dnd(on_uris, finish_bytes, cancel);
    };
    try {
        if (src_snapshot && typeof src_snapshot.read_async === 'function') {
            const mimes = src_snapshot.get_mimetypes?.() || [];
            const mime = DND_MIME_TYPES.find((m) => mimes.includes(m)) || DND_MIME_TYPES[0];
            src_snapshot.read_async(mime, cancel, (s, res) => {
                if (cancel?.is_cancelled()) {
                    return;
                }
                let inp;
                try {
                    inp = s.read_finish(res);
                } catch (err) {
                    if (!cancel?.is_cancelled()) {
                        console.debug(`[seabed] DND snapshot read_finish fallback: ${err.message}`);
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
                            console.debug(`[seabed] DND snapshot splice_finish fallback: ${err.message}`);
                            try_transfer();
                        }
                    }
                });
            });
            return;
        }
    } catch (err) {
        console.warn(`[seabed] DND source snapshot read failed: ${err.message}`);
    }
    if (!cancel?.is_cancelled()) {
        try_transfer();
    }
}
