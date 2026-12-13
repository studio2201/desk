// SPDX-License-Identifier: GPL-3.0-or-later
// Compositor clipboard copy/cut/paste, PNG screenshot paste, trash, and recursive safe permanent delete.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';
import { format_gnome_copied_files, next_unique_name, parse_gnome_copied_files,
    parse_uri_list, screenshot_filename } from '../../../core/desktop/clipboard_rules.js';
import { fallback_gio_pairs_async } from './file_actions.js';

const GNOME_COPIED_MIME = 'x-special/gnome-copied-files';
const PASTE_MIMES = Object.freeze([GNOME_COPIED_MIME, 'text/uri-list', 'image/png']);
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder('utf-8');

const _cut_uris = new Set();
let [_writing_clipboard, _on_cut_change] = [false, null];

export const get_cut_uris = () => new Set(_cut_uris);

export function clear_cut_uris() {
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

function enum_dir_entries_async(dir, attrs, flags, cancel, on_item, on_end) {
    dir.enumerate_children_async(attrs, flags, GLib.PRIORITY_DEFAULT, cancel, (s, er) => {
        if (cancel?.is_cancelled()) return undefined;
        let en;
        try {
            en = s.enumerate_children_finish(er);
        } catch (_e) {
            on_end(false);
            return undefined;
        }
        let ok = true;
        const step = () => {
            en.next_files_async(32, GLib.PRIORITY_DEFAULT, cancel, (es, nr) => {
                let list = [];
                try {
                    list = es.next_files_finish(nr) || [];
                } catch (_e) {
                    ok = false;
                }
                if (cancel?.is_cancelled() || list.length === 0) {
                    es.close_async(GLib.PRIORITY_DEFAULT, null, null);
                    if (!cancel?.is_cancelled()) on_end(ok);
                    return;
                }
                let rem = list.length;
                for (const info of list) {
                    on_item(dir.get_child(info.get_name()), info, (item_ok) => {
                        ok = ok && item_ok;
                        if ((rem -= 1) === 0) step();
                    });
                }
            });
        };
        step();
        return undefined;
    });
}

function read_dir_names_async(dir, cancel, cb) {
    const names = new Set();
    enum_dir_entries_async(dir, 'standard::name', Gio.FileQueryInfoFlags.NONE, cancel,
        (_child, info, next) => next(Boolean(names.add(info.get_name()))), () => cb(names));
}

function paste_uris_to_dir(dst_dir, action, uris, cancel, on_done) {
    const is_cut = action === 'cut';
    const fail_empty = () => {
        if (is_cut) clear_cut_clipboard();
        on_done?.(false);
    };
    if (uris.length === 0) return fail_empty();
    read_dir_names_async(dst_dir, cancel, (existing) => {
        if (cancel?.is_cancelled()) return undefined;
        const pairs = [];
        for (const u of uris) {
            const src = Gio.File.new_for_uri(u);
            if (dst_dir.equal(src) || dst_dir.has_prefix(src)) {
                console.warn(`[seabed] Skipping recursive paste of ${u} into ${dst_dir.get_uri()}`);
                continue;
            }
            const base = src.get_basename();
            if (!base || (is_cut && src.get_parent()?.equal(dst_dir))) continue;
            const target = is_cut && !existing.has(base) ? base : next_unique_name(base, existing);
            existing.add(target);
            pairs.push([src, dst_dir.get_child(target)]);
        }
        if (pairs.length === 0) return fail_empty();
        fallback_gio_pairs_async(pairs, !is_cut, (ok) => {
            if (cancel?.is_cancelled()) return;
            if (is_cut) clear_cut_clipboard();
            on_done?.(ok);
        }, cancel);
        return undefined;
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
                console.warn(`[seabed] Failed to paste clipboard image: ${err.message}`);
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
    let [left, all_ok] = [targets.length, true];
    for (const entry of targets) {
        fn(entry, (ok) => {
            all_ok = all_ok && ok;
            if ((left -= 1) === 0 && !cancel?.is_cancelled()) on_done?.(all_ok);
        });
    }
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
                if (!cancel?.is_cancelled()) console.warn(`[seabed] Failed to trash ${entry.uri}: ${err.message}`);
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
                console.warn(`[seabed] Delete failed for ${file.get_uri()}: ${err.message}`);
                cb(false);
                return;
            }
        }
        enum_dir_entries_async(file, 'standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, cancel,
            (child, _info, next) => delete_tree_safe_async(child, cancel, next),
            (ok) => {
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
            });
    });
}

export function delete_entries_permanently_async(entries, cancel, on_done) {
    const targets = (entries || []).filter((e) => e && !e.is_special && e.uri?.startsWith('file://'));
    run_entry_batch(targets, cancel, on_done,
        (entry, done) => delete_tree_safe_async(Gio.File.new_for_uri(entry.uri), cancel, done));
}
