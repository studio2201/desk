// SPDX-License-Identifier: GPL-3.0-or-later
// Pure desktop entry sorting, trust predicates, directory guards, and URI list parsing.

const SPECIAL_RANK = Object.freeze({
    home: 1,
    trash: 2,
    volume: 3,
});

function compare_names(a, b) {
    const na = String(a?.name || '').toLowerCase();
    const nb = String(b?.name || '').toLowerCase();
    if (na < nb) {
        return -1;
    }
    if (na > nb) {
        return 1;
    }
    const raw_a = String(a?.name || '');
    const raw_b = String(b?.name || '');
    if (raw_a < raw_b) {
        return -1;
    }
    if (raw_a > raw_b) {
        return 1;
    }
    return 0;
}

function compare_by_order(a, b, arrange_order) {
    if (arrange_order === 'DESCENDINGNAME') {
        return -compare_names(a, b);
    }
    if (arrange_order === 'MODIFIEDTIME') {
        const diff = (Number(b?.mtime) || 0) - (Number(a?.mtime) || 0);
        return diff !== 0 ? diff : compare_names(a, b);
    }
    if (arrange_order === 'SIZE') {
        const diff = (Number(b?.size) || 0) - (Number(a?.size) || 0);
        return diff !== 0 ? diff : compare_names(a, b);
    }
    if (arrange_order === 'KIND') {
        const ka = String(a?.kind || 'file').toLowerCase();
        const kb = String(b?.kind || 'file').toLowerCase();
        if (ka < kb) {
            return -1;
        }
        if (ka > kb) {
            return 1;
        }
        return compare_names(a, b);
    }
    return compare_names(a, b);
}

export function sort_desktop_entries(entries, arrange_order = 'NAME', sort_special = false) {
    if (!Array.isArray(entries)) {
        return [];
    }
    const copy = entries.slice();
    copy.sort((a, b) => {
        if (!sort_special) {
            const sa = Boolean(a?.is_special);
            const sb = Boolean(b?.is_special);
            if (sa !== sb) {
                return sa ? -1 : 1;
            }
            if (sa && sb) {
                const ra = SPECIAL_RANK[a?.kind] || 99;
                const rb = SPECIAL_RANK[b?.kind] || 99;
                if (ra !== rb) {
                    return ra - rb;
                }
                return compare_names(a, b);
            }
        }
        return compare_by_order(a, b, arrange_order);
    });
    return copy;
}

export function is_desktop_trust_satisfied(trusted_attr, unix_mode) {
    return trusted_attr === 'true' || ((Number(unix_mode) & 0o111) !== 0);
}

export function is_home_desktop_dir(desk_path, home_path) {
    if (typeof desk_path !== 'string' || typeof home_path !== 'string') {
        return false;
    }
    const d = desk_path.replace(/\/+$/, '');
    const h = home_path.replace(/\/+$/, '');
    return d.length > 0 && d === h;
}

export const DND_MIME_TYPES = Object.freeze(['text/uri-list', 'x-special/gnome-icon-list']);

export function select_dnd_mime(mimes) {
    if (!Array.isArray(mimes)) return null;
    return DND_MIME_TYPES.find((m) => mimes.includes(m)) || null;
}

export function parse_uri_list(raw_text) {
    if (typeof raw_text !== 'string' || raw_text.length === 0) {
        return [];
    }
    const out = [];
    const seen = new Set();
    for (const line of raw_text.replace(/\0/g, '').split(/\r?\n/)) {
        const s = line.split('\t')[0].trim();
        if (!s || s.startsWith('#') || !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
            continue;
        }
        if (!seen.has(s)) {
            seen.add(s);
            out.push(s);
            if (out.length >= 256) {
                break;
            }
        }
    }
    return out;
}

function resolve_visible_meta_window(actor) {
    for (let cur = actor; cur; cur = cur.get_parent()) {
        const win = cur.meta_window;
        if (win) return cur.visible && !win.minimized && win.showing_on_its_workspace() ? win : null;
    }
    return null;
}

export function resolve_meta_window_target(target_actor, pick_reactive) {
    return resolve_visible_meta_window(target_actor) ||
        resolve_visible_meta_window(typeof pick_reactive === 'function' ? pick_reactive() : null);
}
