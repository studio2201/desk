// SPDX-License-Identifier: GPL-3.0-or-later
// Compositor clipboard copy/cut/paste, PNG screenshot paste, trash, and recursive safe permanent delete.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';
import {
    format_gnome_copied_files, next_unique_name, parse_gnome_copied_files,
    parse_uri_list, screenshot_filename,
} from '../../../core/desktop/clipboard_rules.js';
import { fallback_gio_pairs_async } from './file_actions.js';
import { list_dir_entries_async, run_bounded } from './gio_traverse.js';

const GNOME_COPIED_MIME = 'x-special/gnome-copied-files';
const PASTE_MIMES = Object.freeze([GNOME_COPIED_MIME, 'text/uri-list', 'image/png']);
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder('utf-8');

const _cut_uris = new Set();
let [_writing_clipboard, _on_cut_change] = [false, null];

export const get_cut_uris = () => new Set(_cut_uris);

function clear_cut_uris() {
    if (_cut_uris.size === 0) return;
    _cut_uris.clear();
    _on_cut_change?.();
}

function with_clipboard_write(fn) {
    _writing_clipboard = true;
    try {
        fn(St.Clipboard.get_default());
    } finally {
        _writing_clipboard = false;
    }
}

function clear_cut_clipboard() {
    clear_cut_uris();
    with_clipboard_write((cb) => cb.set_text(St.ClipboardType.CLIPBOARD, ''));
}

export function bind_clipboard_owner(on_cut_change) {
    _on_cut_change = on_cut_change;
    const sel = global.display.get_selection();
    const id = sel.connect('owner-changed', (_s, sel_type) => {
        if (sel_type !== Meta.SelectionType.SELECTION_CLIPBOARD || _writing_clipboard) return;
        clear_cut_uris();
    });
    return () => {
        _on_cut_change = null;
        _cut_uris.clear();
        try {
            sel.disconnect(id);
        } catch (_e) {
            /* selection already disposed */
        }
    };
}

export function write_files_to_clipboard(action, uris) {
    const payload = format_gnome_copied_files(action, uris);
    const parsed = parse_gnome_copied_files(payload);
    if (parsed.uris.length === 0) return false;
    const bytes = GLib.Bytes.new(ENCODER.encode(payload));
    _cut_uris.clear();
    if (parsed.action === 'cut') for (const u of parsed.uris) _cut_uris.add(u);
    with_clipboard_write((cb) => cb.set_content(St.ClipboardType.CLIPBOARD, GNOME_COPIED_MIME, bytes));
    _on_cut_change?.();
    return true;
}

export function has_pasteable_clipboard() {
    const mimes = St.Clipboard.get_default().get_mimetypes(St.ClipboardType.CLIPBOARD) || [];
    return PASTE_MIMES.some((m) => mimes.includes(m));
}

function read_dir_names_async(dir, cancel, cb) {
    list_dir_entries_async(dir, 'standard::name', Gio.FileQueryInfoFlags.NONE, 64, cancel, (_ok, items) => {
        const names = new Set();
        for (const [, info] of items) names.add(info.get_name());
        cb(names);
    });
}

function paste_uris_to_dir(dst_dir, action, uris, cancel, on_done) {
    const is_cut = action === 'cut';
    if (uris.length === 0) return on_done?.(false);
    const srcs = [];
    for (const u of uris) {
        const src = Gio.File.new_for_uri(u);
        if (dst_dir.equal(src) || dst_dir.has_prefix(src)) {
            console.warn(`[desk] Skipping recursive paste of ${u} into ${dst_dir.get_uri()}`);
            continue;
        }
        const base = src.get_basename();
        if (!base || (is_cut && src.get_parent()?.equal(dst_dir))) continue;
        srcs.push([src, base]);
    }
    if (srcs.length === 0) return on_done?.(false);
    read_dir_names_async(dst_dir, cancel, (existing) => {
        if (cancel?.is_cancelled()) return;
        const is_dirs = new Array(srcs.length).fill(false);
        run_bounded(srcs.map((s, i) => [s[0], i]), 4, ([src, idx], next) => {
            src.query_info_async('standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                GLib.PRIORITY_DEFAULT, cancel, (f, res) => {
                    try {
                        is_dirs[idx] = f.query_info_finish(res).get_file_type() === Gio.FileType.DIRECTORY;
                    } catch (_e) {
                        is_dirs[idx] = false;
                    }
                    next(true);
                });
        }, () => {
            if (cancel?.is_cancelled()) return;
            const pairs = [];
            for (let i = 0; i < srcs.length; i += 1) {
                const [src, base] = srcs[i];
                const target = is_cut && !existing.has(base) ? base : next_unique_name(base, existing, !is_dirs[i]);
                existing.add(target);
                pairs.push([src, dst_dir.get_child(target)]);
            }
            fallback_gio_pairs_async(pairs, !is_cut, (ok) => {
                if (cancel?.is_cancelled()) return;
                if (is_cut && ok) clear_cut_clipboard();
                on_done?.(ok);
            }, cancel);
        }, cancel);
    });
    return undefined;
}

function paste_png_to_dir(dst_dir, bytes, cancel, on_done) {
    read_dir_names_async(dst_dir, cancel, (existing) => {
        if (cancel?.is_cancelled()) return;
        const dst = dst_dir.get_child(next_unique_name(screenshot_filename(new Date()), existing));
        dst.replace_contents_bytes_async(bytes, null, false, Gio.FileCreateFlags.NONE, cancel, (f, res) => {
            if (cancel?.is_cancelled()) return;
            try {
                f.replace_contents_finish(res);
                on_done?.(true);
            } catch (err) {
                console.warn(`[desk] Failed to paste clipboard image: ${err.message}`);
                on_done?.(false);
            }
        });
    });
}

export function paste_from_clipboard_async(dest_dir, cancel, on_done) {
    if (cancel?.is_cancelled()) return;
    const cb = St.Clipboard.get_default();
    const mimes = cb.get_mimetypes(St.ClipboardType.CLIPBOARD) || [];
    const mime = PASTE_MIMES.find((m) => mimes.includes(m));
    if (!mime) return on_done?.(false);
    const dst_dir = typeof dest_dir === 'string' ? Gio.File.new_for_path(dest_dir) : dest_dir;
    cb.get_content(St.ClipboardType.CLIPBOARD, mime, (_c, bytes) => {
        if (cancel?.is_cancelled()) return;
        if (!bytes || bytes.get_size() === 0) return on_done?.(false);
        if (mime === 'image/png') return paste_png_to_dir(dst_dir, bytes, cancel, on_done);
        const text = DECODER.decode(bytes.toArray());
        const parsed = mime === GNOME_COPIED_MIME
            ? parse_gnome_copied_files(text) : { action: 'copy', uris: parse_uri_list(text) };
        return paste_uris_to_dir(dst_dir, parsed.action, parsed.uris, cancel, on_done);
    });
    return undefined;
}

function run_entry_batch(targets, cancel, on_done, fn) {
    if (targets.length === 0 || cancel?.is_cancelled()) return on_done?.(false);
    run_bounded(targets, 4, fn, (ok) => !cancel?.is_cancelled() && on_done?.(ok), cancel);
    return undefined;
}

export function trash_entries_async(entries, cancel, on_done) {
    const targets = (entries || []).filter((e) => e && !e.is_special && e.uri);
    run_entry_batch(targets, cancel, on_done, (entry, done) => {
        Gio.File.new_for_uri(entry.uri).trash_async(GLib.PRIORITY_DEFAULT, cancel, (f, res) => {
            try {
                f.trash_finish(res);
                done(true);
            } catch (err) {
                if (!cancel?.is_cancelled()) console.warn(`[desk] Failed to trash ${entry.uri}: ${err.message}`);
                done(false);
            }
        });
    });
}

function delete_tree_safe_async(file, cancel, cb) {
    if (cancel?.is_cancelled()) return;
    file.delete_async(GLib.PRIORITY_DEFAULT, cancel, (f, res) => {
        if (cancel?.is_cancelled()) return;
        try {
            f.delete_finish(res);
            cb(true);
            return;
        } catch (err) {
            if (!err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_EMPTY)) {
                console.warn(`[desk] Delete failed for ${file.get_uri()}: ${err.message}`);
                cb(false);
                return;
            }
        }
        list_dir_entries_async(file, 'standard::name,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            64, cancel, (enum_ok, items) => {
                const [files, dirs] = [[], []];
                for (const [child, info] of items) {
                    if (info.get_file_type() === Gio.FileType.DIRECTORY) dirs.push(child);
                    else files.push(child);
                }
                const finish = (ok) => {
                    if (!ok || cancel?.is_cancelled()) {
                        if (!cancel?.is_cancelled()) cb(false);
                        return;
                    }
                    file.delete_async(GLib.PRIORITY_DEFAULT, cancel, (df, dr) => {
                        if (cancel?.is_cancelled()) return;
                        try {
                            df.delete_finish(dr);
                            cb(true);
                        } catch (_e) {
                            cb(false);
                        }
                    });
                };
                run_bounded(files, 2, (c, next) => delete_tree_safe_async(c, cancel, next),
                    (f_ok) => run_bounded(dirs, 1, (d, next) => delete_tree_safe_async(d, cancel, next),
                        (d_ok) => finish(enum_ok && f_ok && d_ok), cancel), cancel);
            });
    });
}

export function delete_entries_permanently_async(entries, cancel, on_done) {
    const targets = (entries || []).filter((e) => e && !e.is_special && e.uri?.startsWith('file://'));
    run_entry_batch(targets, cancel, on_done,
        (entry, done) => delete_tree_safe_async(Gio.File.new_for_uri(entry.uri), cancel, done));
}
