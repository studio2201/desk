// SPDX-License-Identifier: GPL-3.0-or-later
// Async file operations, desktop-entry trust, terminal dispatch, and Settings panels.

import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';

const TERMINAL_DBUS_APPS = Object.freeze({
    'org.gnome.Ptyxis.desktop': ['org.gnome.Ptyxis', '/org/gnome/Ptyxis', 'ptyxis'],
    'org.gnome.Console.desktop': ['org.gnome.Console', '/org/gnome/Console', 'kgx'],
});
const TERMINAL_DESKTOP_IDS = Object.freeze([
    'org.gnome.Ptyxis.desktop', 'org.gnome.Console.desktop', 'org.gnome.Terminal.desktop',
    'kitty.desktop', 'com.mitchellh.ghostty.desktop', 'Alacritty.desktop', 'foot.desktop',
]);
const NAUTILUS_DBUS = Object.freeze([
    'org.gnome.Nautilus', '/org/gnome/Nautilus/FileOperations2', 'org.gnome.Nautilus.FileOperations2',
]);
const THUMB_CACHE = new Map();

export function square_pixbuf(pb) {
    if (!pb) return null;
    const pw = pb.get_width(), ph = pb.get_height();
    if (pw === ph) return pb;
    const side = Math.max(pw, ph), sq = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, side, side);
    sq.fill(0x00000000);
    pb.copy_area(0, 0, pw, ph, sq, Math.floor((side - pw) / 2), Math.floor((side - ph) / 2));
    return sq;
}

export function get_cached_thumb(key) { return THUMB_CACHE.get(key); }

export function load_thumb_async(img_path, cache_key, cancel, on_ready) {
    Gio.File.new_for_path(img_path).read_async(GLib.PRIORITY_DEFAULT, cancel, (file, res) => {
        let stream;
        try { stream = file.read_finish(res); } catch (_e) { return; }
        GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, 128, 128, true, cancel, (_s, pres) => {
            try { stream.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_e2) { /* ignore */ }
            if (cancel?.is_cancelled()) return;
            try {
                const sq = square_pixbuf(GdkPixbuf.Pixbuf.new_from_stream_finish(pres));
                if (sq) {
                    if (THUMB_CACHE.size >= 128) THUMB_CACHE.delete(THUMB_CACHE.keys().next().value);
                    THUMB_CACHE.set(cache_key, sq);
                    on_ready(sq);
                }
            } catch (_e3) { /* keep provisional icon */ }
        });
    });
}

export function make_launch_ctx() {
    try { return global.create_app_launch_context?.(0, -1) || null; } catch (_e) { return null; }
}

export function open_uri_with_ctx(uri) {
    if (!uri) return;
    const ctx = make_launch_ctx();
    try { Gio.AppInfo.launch_default_for_uri_async(uri, ctx, null, null); } catch (_e) {
        try { Gio.AppInfo.launch_default_for_uri(uri, ctx); } catch (_e2) { /* ignore */ }
    }
}

export function set_desktop_file_trusted(path, on_done) {
    if (!path) return;
    const file = Gio.File.new_for_path(path);
    file.query_info_async('unix::mode', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (f, res) => {
        let mode = 0o744;
        try { mode = f.query_info_finish(res).get_attribute_uint32('unix::mode') | 0o100; } catch (_e) { /* default */ }
        const info = new Gio.FileInfo();
        info.set_attribute_string('metadata::trusted', 'true');
        info.set_attribute_uint32('unix::mode', mode);
        f.set_attributes_async(info, Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (_f2, sres) => {
            try { f.set_attributes_finish(sres); } catch (_e2) { /* ignore */ }
            on_done?.();
        });
    });
}

export function launch_settings_panel(panel_id) {
    const args = new GLib.Variant('(sava{sv})', ['launch-panel', [new GLib.Variant('(sav)', [panel_id, []])], {}]);
    Gio.DBus.session.call(
        'org.gnome.Settings', '/org/gnome/Settings', 'org.gtk.Actions', 'Activate',
        args, null, Gio.DBusCallFlags.NONE, 3000, null,
        (conn, res) => {
            try { conn.call_finish(res); } catch (_e) {
                try { GioUnix.DesktopAppInfo.new('org.gnome.Settings.desktop')?.launch([], make_launch_ctx()); } catch (_e2) {}
            }
        },
    );
}

export function create_new_folder_async(desk_path, on_done) {
    const desk_dir = Gio.File.new_for_path(desk_path);
    const try_idx = (idx) => {
        if (idx > 64) return;
        const candidate = desk_dir.get_child(idx === 1 ? 'New Folder' : `New Folder (${idx})`);
        candidate.make_directory_async(GLib.PRIORITY_DEFAULT, null, (f, res) => {
            try {
                if (f.make_directory_finish(res)) on_done?.();
            } catch (err) {
                if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS)) try_idx(idx + 1);
            }
        });
    };
    try_idx(1);
}

function empty_trash_via_gio(batch_size, on_done) {
    const trash = Gio.File.new_for_uri('trash:///');
    trash.enumerate_children_async(
        'standard::name', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null,
        (src, eres) => {
            let enumerator;
            try { enumerator = src.enumerate_children_finish(eres); } catch (_e) { on_done?.(); return; }
            const step = () => {
                enumerator.next_files_async(batch_size, GLib.PRIORITY_DEFAULT, null, (esrc, nres) => {
                    let infos = [];
                    try { infos = esrc.next_files_finish(nres); } catch (_e2) { infos = []; }
                    if (!infos || infos.length === 0) {
                        try { esrc.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_e3) { /* ignore */ }
                        on_done?.();
                        return;
                    }
                    let pending = infos.length;
                    for (const info of infos) {
                        trash.get_child(info.get_name()).delete_async(GLib.PRIORITY_DEFAULT, null, () => {
                            if ((pending -= 1) === 0) step();
                        });
                    }
                });
            };
            step();
        },
    );
}

export function empty_trash_async(batch_size, on_done) {
    Gio.DBus.session.call(
        NAUTILUS_DBUS[0], NAUTILUS_DBUS[1], NAUTILUS_DBUS[2], 'EmptyTrash',
        new GLib.Variant('(ba{sv})', [false, {}]), null, Gio.DBusCallFlags.NONE, 15000, null,
        (conn, res) => {
            try { conn.call_finish(res); on_done?.(); return; } catch (_e) { /* fallback to GIO trash */ }
            empty_trash_via_gio(batch_size, on_done);
        },
    );
}

export function open_dir_in_terminal(dir_path) {
    if (!dir_path) return;
    const try_next = (idx) => {
        if (idx >= TERMINAL_DESKTOP_IDS.length) {
            open_uri_with_ctx(Gio.File.new_for_path(dir_path).get_uri());
            return;
        }
        const id = TERMINAL_DESKTOP_IDS[idx];
        let app = null;
        try { app = GioUnix.DesktopAppInfo.new(id); } catch (_e) { app = null; }
        if (!app) { try_next(idx + 1); return; }
        const dbus_spec = TERMINAL_DBUS_APPS[id];
        if (dbus_spec) {
            const [bus, obj, bin] = dbus_spec;
            const args = new GLib.Variant('(oaaya{sv})', [
                '/', [bin, `--working-directory=${dir_path}`],
                { cwd: GLib.Variant.new_bytestring(dir_path) },
            ]);
            Gio.DBus.session.call(
                bus, obj, 'org.gtk.Application', 'CommandLine', args,
                null, Gio.DBusCallFlags.NONE, 3000, null,
                (conn, res) => { try { conn.call_finish(res); } catch (_e2) { try_next(idx + 1); } },
            );
            return;
        }
        try {
            if (app.launch([Gio.File.new_for_path(dir_path)], make_launch_ctx())) return;
        } catch (_e3) { /* try next */ }
        try_next(idx + 1);
    };
    try_next(0);
}

function fallback_gio_pairs_async(pairs, is_copy, on_done) {
    let pending = pairs.length;
    if (pending === 0) { on_done?.(); return; }
    const done_one = () => { if ((pending -= 1) === 0) on_done?.(); };
    for (const [src, dst] of pairs) {
        if (is_copy) {
            src.copy_async(dst, Gio.FileCopyFlags.NONE, GLib.PRIORITY_DEFAULT, null, null, (f, res) => {
                try { f.copy_finish(res); } catch (_e) { /* ignore */ }
                done_one();
            });
        } else {
            src.move_async(dst, Gio.FileCopyFlags.NONE, GLib.PRIORITY_DEFAULT, null, null, (f, res) => {
                try { f.move_finish(res); } catch (_e) { /* ignore */ }
                done_one();
            });
        }
    }
}

export function transfer_uris_async(source_uris, target_uri, is_copy, on_done) {
    if (!Array.isArray(source_uris) || !target_uri) return [];
    const valid = [], pairs = [], is_trash = target_uri === 'trash:///';
    let dst_dir = null;
    try { if (!is_trash) dst_dir = Gio.File.new_for_uri(target_uri); } catch (_e) { return []; }
    for (const u of source_uris) {
        if (!u || u === target_uri) continue;
        try {
            const src = Gio.File.new_for_uri(u);
            if (is_trash) {
                src.trash_async(GLib.PRIORITY_DEFAULT, null, () => on_done?.());
                valid.push(u);
                continue;
            }
            const base = src.get_basename();
            if (!base) continue;
            const dst = dst_dir.get_child(base);
            if (!is_copy && (src.equal(dst) || src.get_parent()?.equal(dst_dir))) continue;
            if (is_copy && src.equal(dst)) continue;
            valid.push(u);
            pairs.push([src, dst]);
        } catch (_e2) { /* skip invalid uri */ }
    }
    if (pairs.length > 0) {
        const method = is_copy ? 'CopyURIs' : 'MoveURIs';
        Gio.DBus.session.call(
            NAUTILUS_DBUS[0], NAUTILUS_DBUS[1], NAUTILUS_DBUS[2], method,
            new GLib.Variant('(assa{sv})', [pairs.map(([s]) => s.get_uri()), target_uri, {}]),
            null, Gio.DBusCallFlags.NONE, 5000, null,
            (conn, res) => {
                try { conn.call_finish(res); on_done?.(); } catch (_e3) {
                    fallback_gio_pairs_async(pairs, is_copy, on_done);
                }
            },
        );
    }
    return valid;
}
