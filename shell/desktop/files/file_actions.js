// SPDX-License-Identifier: GPL-3.0-or-later
// Pure asynchronous GIO and FileOperations2 D-Bus file mutation operations.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { is_self_or_descendant_path, next_unique_name } from '../../../core/desktop/clipboard_rules.js';
import { is_cancelled_err, list_dir_entries_async, run_bounded } from './gio_traverse.js';

const NAUTILUS_DBUS = Object.freeze([
    'org.gnome.Nautilus', '/org/gnome/Nautilus/FileOperations2', 'org.gnome.Nautilus.FileOperations2',
]);
const DBUS_UNAVAILABLE_CODES = Object.freeze([
    Gio.DBusError.SERVICE_UNKNOWN, Gio.DBusError.NAME_HAS_NO_OWNER,
    Gio.DBusError.UNKNOWN_METHOD, Gio.DBusError.UNKNOWN_OBJECT,
]);

export function is_dbus_unavailable_error(err) {
    return DBUS_UNAVAILABLE_CODES.some((code) => err?.matches?.(Gio.DBusError, code));
}

export function create_new_folder_async(desk_path, on_done, cancel = null) {
    const desk_dir = Gio.File.new_for_path(desk_path);
    const try_idx = (idx) => {
        if (idx > 64 || cancel?.is_cancelled()) return;
        const candidate = desk_dir.get_child(idx === 1 ? 'New Folder' : `New Folder (${idx})`);
        candidate.make_directory_async(GLib.PRIORITY_DEFAULT, cancel, (f, res) => {
            try {
                if (f.make_directory_finish(res) && !cancel?.is_cancelled()) on_done?.();
            } catch (err) {
                if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS)) try_idx(idx + 1);
                else if (!is_cancelled_err(err, cancel)) {
                    console.warn(`[desk] Failed to create folder ${candidate.get_path()}: ${err.message}`);
                }
            }
        });
    };
    try_idx(1);
}

function empty_trash_via_gio(batch_size, on_done, cancel) {
    const trash = Gio.File.new_for_uri('trash:///');
    list_dir_entries_async(trash, 'standard::name', Gio.FileQueryInfoFlags.NONE, batch_size, cancel, (_ok, items) => {
        run_bounded(items, 4, ([child], next) => {
            child.delete_async(GLib.PRIORITY_DEFAULT, cancel, (df, dres) => {
                try {
                    df.delete_finish(dres);
                } catch (e) {
                    if (!is_cancelled_err(e, cancel)) console.warn(`[desk] Trash delete failed: ${e.message}`);
                }
                next(!cancel?.is_cancelled());
            });
        }, () => !cancel?.is_cancelled() && on_done?.(), cancel);
    });
}

export function empty_trash_async(batch_size, on_done, cancel = null) {
    Gio.DBus.session.call(
        NAUTILUS_DBUS[0], NAUTILUS_DBUS[1], NAUTILUS_DBUS[2], 'EmptyTrash',
        new GLib.Variant('(ba{sv})', [false, {}]), null, Gio.DBusCallFlags.NONE, 15000, cancel, (conn, res) => {
            try {
                conn.call_finish(res);
                if (!cancel?.is_cancelled()) on_done?.();
                return;
            } catch (err) {
                if (is_cancelled_err(err, cancel)) return;
                console.warn(`[desk] EmptyTrash D-Bus fallback to GIO: ${err.message}`);
            }
            empty_trash_via_gio(batch_size, on_done, cancel);
        });
}

function transfer_dir_recursive_async(src, dst, is_move, cb, cancel) {
    dst.make_directory_async(GLib.PRIORITY_DEFAULT, cancel, (df, mres) => {
        try {
            df.make_directory_finish(mres);
        } catch (err) {
            if (!is_cancelled_err(err, cancel)) console.warn(`[desk] GIO mkdir failed: ${err.message}`);
            cb(false);
            return;
        }
        list_dir_entries_async(src, 'standard::name,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, 64,
            cancel, (enum_ok, items) => {
                const [files, dirs] = [[], []];
                for (const [cs, info] of items) {
                    const pair = [cs, dst.get_child(info.get_name())];
                    if (info.get_file_type() === Gio.FileType.DIRECTORY) dirs.push(pair);
                    else files.push(pair);
                }
                const finish_dir = (ok) => {
                    if (cancel?.is_cancelled() || !is_move || !ok) return cb(!cancel?.is_cancelled() && ok);
                    src.delete_async(GLib.PRIORITY_DEFAULT, cancel, (rf, dres) => {
                        let r_ok = ok;
                        try {
                            rf.delete_finish(dres);
                        } catch (e) {
                            r_ok = false;
                            if (!is_cancelled_err(e, cancel)) console.warn(`[desk] rmdir: ${e.message}`);
                        }
                        cb(!cancel?.is_cancelled() && r_ok);
                    });
                    return undefined;
                };
                run_bounded(files, 2, ([cs, cd], next) => transfer_single_gio_async(cs, cd, !is_move, next, cancel),
                    (f_ok) => run_bounded(dirs, 1,
                        ([cs, cd], next) => transfer_dir_recursive_async(cs, cd, is_move, next, cancel),
                        (d_ok) => finish_dir(enum_ok && f_ok && d_ok), cancel), cancel);
            });
    });
}

function transfer_single_gio_async(src, dst, is_copy, cb, cancel) {
    const flags = Gio.FileCopyFlags.NOFOLLOW_SYMLINKS;
    const on_finish = (op, finish_fn) => {
        try {
            finish_fn();
            cb(!cancel?.is_cancelled());
        } catch (err) {
            if (is_cancelled_err(err, cancel)) cb(false);
            else if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.WOULD_RECURSE)) {
                transfer_dir_recursive_async(src, dst, !is_copy, cb, cancel);
            } else {
                console.warn(`[desk] GIO ${op} failed for ${src.get_uri()}: ${err.message}`);
                cb(false);
            }
        }
    };
    if (is_copy) {
        src.copy_async(dst, flags, GLib.PRIORITY_DEFAULT, cancel, null,
            (f, res) => on_finish('copy', () => f.copy_finish(res)));
        return;
    }
    src.move_async(dst, flags, GLib.PRIORITY_DEFAULT, cancel, null,
        (f, res) => on_finish('move', () => f.move_finish(res)));
}

function resolve_same_dir_copies(pairs, cancel, cb) {
    const parents = new Map();
    for (const [src, dst] of pairs) {
        const parent = src.equal(dst) ? dst.get_parent() : null;
        if (parent) parents.set(parent.get_uri(), parent);
    }
    if (parents.size === 0) return cb(pairs);
    const dir_info = new Map();
    run_bounded(Array.from(parents.entries()), 4, ([uri, parent], next) => {
        list_dir_entries_async(parent, 'standard::name,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            64, cancel, (_ok, items) => {
                const [taken, dirs] = [new Set(), new Set()];
                for (const [, info] of items) {
                    const n = info.get_name();
                    taken.add(n);
                    if (info.get_file_type() === Gio.FileType.DIRECTORY) dirs.add(n);
                }
                dir_info.set(uri, { taken, dirs });
                next(true);
            });
    }, () => {
        const out = pairs.map(([src, dst]) => {
            const parent = src.equal(dst) ? dst.get_parent() : null;
            const meta = parent ? dir_info.get(parent.get_uri()) : null;
            if (!meta) return [src, dst];
            const base = src.get_basename() || '';
            const uniq = next_unique_name(base, meta.taken, !meta.dirs.has(base));
            meta.taken.add(uniq);
            return [src, parent.get_child(uniq)];
        });
        cb(out);
    }, cancel);
    return undefined;
}

export function fallback_gio_pairs_async(pairs, is_copy, on_done, cancel = null) {
    if (pairs.length === 0) {
        if (!cancel?.is_cancelled()) on_done?.(true);
        return;
    }
    const exec = (resolved) => run_bounded(resolved, 4,
        ([src, dst], next) => transfer_single_gio_async(src, dst, is_copy, next, cancel),
        (ok) => !cancel?.is_cancelled() && on_done?.(ok), cancel);
    if (is_copy && pairs.some(([s, d]) => s.equal(d))) resolve_same_dir_copies(pairs, cancel, exec);
    else exec(pairs);
}

function dispatch_dbus_transfer(pairs, target_uri, is_copy, on_done, cancel) {
    const method = is_copy ? 'CopyURIs' : 'MoveURIs';
    Gio.DBus.session.call(
        NAUTILUS_DBUS[0], NAUTILUS_DBUS[1], NAUTILUS_DBUS[2], method,
        new GLib.Variant('(assa{sv})', [pairs.map(([s]) => s.get_uri()), target_uri, {}]),
        null, Gio.DBusCallFlags.NONE, 600000, cancel, (conn, res) => {
            try {
                conn.call_finish(res);
                if (!cancel?.is_cancelled()) on_done?.(true);
            } catch (err) {
                if (is_cancelled_err(err, cancel)) return;
                if (is_dbus_unavailable_error(err)) {
                    console.warn(`[desk] D-Bus ${method} unavailable, falling back to GIO: ${err.message}`);
                    fallback_gio_pairs_async(pairs, is_copy, on_done, cancel);
                    return;
                }
                console.warn(`[desk] D-Bus ${method} failed: ${err.message}`);
                on_done?.(false);
            }
        });
}

export function move_uris_to_target(source_uris, target_uri, on_done, is_copy = false, cancel = null) {
    if (!Array.isArray(source_uris) || !target_uri || cancel?.is_cancelled()) return [];
    const [valid, pairs, trash_srcs] = [[], [], []];
    const [copy, is_trash] = [Boolean(is_copy), target_uri === 'trash:///'];
    let dst_dir = null;
    try {
        if (!is_trash) dst_dir = Gio.File.new_for_uri(target_uri);
    } catch (err) {
        console.warn(`[desk] Invalid target URI ${target_uri}: ${err.message}`);
        return [];
    }
    for (const u of source_uris) {
        if (!u || u === target_uri) continue;
        try {
            const src = Gio.File.new_for_uri(u);
            if (is_trash) { trash_srcs.push([u, src]); valid.push(u); continue; }
            if (dst_dir.equal(src) || dst_dir.has_prefix(src) ||
                is_self_or_descendant_path(src.get_path(), dst_dir.get_path())) continue;
            const base = src.get_basename();
            if (!base) continue;
            const dst = dst_dir.get_child(base);
            if (!copy && (src.equal(dst) || src.get_parent()?.equal(dst_dir))) continue;
            valid.push(u);
            pairs.push([src, dst]);
        } catch (err) {
            console.warn(`[desk] Skipping invalid source URI ${u}: ${err.message}`);
        }
    }
    if (trash_srcs.length > 0) {
        run_bounded(trash_srcs, 4, ([u, src], next) => src.trash_async(GLib.PRIORITY_DEFAULT, cancel, (f, tres) => {
            let ok = false;
            try { ok = Boolean(f.trash_finish(tres)); } catch (err) {
                if (!is_cancelled_err(err, cancel)) console.warn(`[desk] Failed to trash ${u}: ${err.message}`);
            }
            next(ok);
        }), (ok) => !cancel?.is_cancelled() && on_done?.(ok), cancel);
    }
    if (pairs.length > 0) dispatch_dbus_transfer(pairs, target_uri, copy, on_done, cancel);
    return valid;
}
