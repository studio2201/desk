// SPDX-License-Identifier: GPL-3.0-or-later
// Bounded-concurrency async task runner and clean-closing GIO directory enumerator.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

export function is_cancelled_err(err, cancel) {
    return Boolean(cancel?.is_cancelled() || err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));
}

export function run_bounded(items, limit, worker, on_done, cancel = null) {
    if (items.length === 0) {
        if (!cancel?.is_cancelled()) on_done(true);
        return;
    }
    let [idx, active, all_ok, pumping, done] = [0, 0, true, false, false];
    const pump = () => {
        if (pumping || done) return;
        pumping = true;
        while (!cancel?.is_cancelled() && active < limit && idx < items.length) {
            const item = items[idx];
            idx += 1;
            active += 1;
            worker(item, (ok) => {
                active -= 1;
                all_ok = all_ok && Boolean(ok);
                if (!cancel?.is_cancelled()) pump();
            });
        }
        pumping = false;
        if (!done && active === 0 && idx >= items.length && !cancel?.is_cancelled()) {
            done = true;
            on_done(all_ok);
        }
    };
    pump();
}

export function list_dir_entries_async(dir, attrs, flags, batch_size, cancel, on_end) {
    dir.enumerate_children_async(attrs, flags, GLib.PRIORITY_DEFAULT, cancel, (src, eres) => {
        let en;
        try {
            en = src.enumerate_children_finish(eres);
        } catch (err) {
            if (!is_cancelled_err(err, cancel)) console.warn(`[desk] Enumerate failed for ${dir.get_uri()}: ${err.message}`);
            if (!cancel?.is_cancelled()) on_end(false, []);
            return;
        }
        const out = [];
        const step = () => {
            en.next_files_async(batch_size, GLib.PRIORITY_DEFAULT, cancel, (es, nres) => {
                let [infos, ok] = [[], true];
                try {
                    infos = es.next_files_finish(nres) || [];
                } catch (err) {
                    if (!is_cancelled_err(err, cancel)) console.warn(`[desk] Batch read failed: ${err.message}`);
                    ok = false;
                }
                if (cancel?.is_cancelled() || !ok || infos.length === 0) {
                    es.close_async(GLib.PRIORITY_DEFAULT, null, null);
                    if (!cancel?.is_cancelled()) on_end(ok, out);
                    return;
                }
                for (const info of infos) out.push([dir.get_child(info.get_name()), info]);
                step();
            });
        };
        step();
    });
}
