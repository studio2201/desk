// SPDX-License-Identifier: GPL-3.0-or-later
// Pure clipboard payload parsing, unique naming, rename validation, marquee hit-testing, and multi-drag grid math.

const MAX_CLIPBOARD_URIS = 256;

function is_valid_file_uri(uri) {
    return typeof uri === 'string' && uri.startsWith('file://') && uri.length > 7;
}

function dedupe_file_uris(lines) {
    const out = [];
    const seen = new Set();
    for (const raw of lines) {
        const s = String(raw || '').trim();
        if (!s || s.startsWith('#') || !is_valid_file_uri(s) || seen.has(s)) {
            continue;
        }
        seen.add(s);
        out.push(s);
        if (out.length >= MAX_CLIPBOARD_URIS) {
            break;
        }
    }
    return out;
}

export function parse_gnome_copied_files(text) {
    if (typeof text !== 'string' || text.length === 0) {
        return { action: 'copy', uris: [] };
    }
    const lines = text.replace(/\0/g, '').split(/\r?\n/);
    const head = (lines[0] || '').trim().toLowerCase();
    if (head !== 'copy' && head !== 'cut') {
        return { action: 'copy', uris: [] };
    }
    return {
        action: head,
        uris: dedupe_file_uris(lines.slice(1)),
    };
}

export function format_gnome_copied_files(action, uris) {
    const act = action === 'cut' ? 'cut' : 'copy';
    const clean = Array.isArray(uris) ? dedupe_file_uris(uris) : [];
    return [act, ...clean].join('\n');
}

export function parse_uri_list(text) {
    if (typeof text !== 'string' || text.length === 0) {
        return [];
    }
    return dedupe_file_uris(text.replace(/\0/g, '').split(/\r?\n/));
}

export function next_unique_name(base_name, existing_set, preserve_ext = true) {
    const name = typeof base_name === 'string' ? base_name : '';
    const taken = existing_set instanceof Set ? existing_set : new Set(existing_set || []);
    if (!name || !taken.has(name)) {
        return name;
    }
    const dot = preserve_ext ? name.lastIndexOf('.') : -1;
    const has_ext = dot > 0 && dot < name.length - 1;
    const stem = has_ext ? name.slice(0, dot) : name;
    const ext = has_ext ? name.slice(dot) : '';
    const first = `${stem} (copy)${ext}`;
    if (!taken.has(first)) {
        return first;
    }
    for (let i = 2; i <= 1024; i += 1) {
        const cand = `${stem} (copy ${i})${ext}`;
        if (!taken.has(cand)) {
            return cand;
        }
    }
    return `${stem} (${Date.now()})${ext}`;
}

export function screenshot_filename(date = new Date()) {
    const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    const pad2 = (n) => String(n).padStart(2, '0');
    const yr = String(d.getFullYear()).padStart(4, '0');
    const mo = pad2(d.getMonth() + 1);
    const dy = pad2(d.getDate());
    const hr = pad2(d.getHours());
    const mn = pad2(d.getMinutes());
    const sc = pad2(d.getSeconds());
    return `Screenshot ${yr}-${mo}-${dy} ${hr}-${mn}-${sc}.png`;
}

export function validate_rename(name) {
    if (typeof name !== 'string' || name.includes('/') || name.includes('\0')) {
        return false;
    }
    const trimmed = name.trim();
    return trimmed.length > 0 && trimmed !== '.' && trimmed !== '..';
}

export function is_self_or_descendant_path(src_path, dst_dir_path) {
    if (typeof src_path !== 'string' || typeof dst_dir_path !== 'string') {
        return false;
    }
    const norm = (p) => (p.length > 1 ? p.replace(/\/+$/, '') : p);
    const src = norm(src_path);
    const dst = norm(dst_dir_path);
    if (!src || !dst) {
        return false;
    }
    if (src === '/') {
        return dst.startsWith('/');
    }
    return dst === src || dst.startsWith(`${src}/`);
}

export function intersect_marquee(marquee_rect, tile_boxes) {
    const mx = Number(marquee_rect?.x) || 0;
    const my = Number(marquee_rect?.y) || 0;
    const mw = Number(marquee_rect?.width) || 0;
    const mh = Number(marquee_rect?.height) || 0;
    const ax = mw >= 0 ? mx : mx + mw;
    const ay = mh >= 0 ? my : my + mh;
    const aw = Math.abs(mw);
    const ah = Math.abs(mh);
    if (aw <= 0 || ah <= 0 || !tile_boxes) {
        return [];
    }
    const hits = [];
    for (const box of tile_boxes) {
        const key = box?.key ?? box?.id;
        if (!key) {
            continue;
        }
        const bx = Number(box?.x) || 0;
        const by = Number(box?.y) || 0;
        const bw = Number(box?.width) || 0;
        const bh = Number(box?.height) || 0;
        if (bw > 0 && bh > 0 && ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by) {
            hits.push(key);
        }
    }
    return hits;
}

function find_nearest_free_slot(tc, tr, used, max_c, max_r) {
    if (!used.has(`${tc},${tr}`)) {
        return [tc, tr];
    }
    let best = null;
    let best_d = Infinity;
    for (let c = 0; c < max_c; c += 1) {
        for (let r = 0; r < max_r; r += 1) {
            if (used.has(`${c},${r}`)) {
                continue;
            }
            const d = (c - tc) ** 2 + (r - tr) ** 2;
            if (d < best_d) {
                best_d = d;
                best = [c, r];
                if (d === 1) {
                    return best;
                }
            }
        }
    }
    return best || [tc, tr];
}

export function resolve_multi_drag_slots(anchor_delta, dragged_slots, occupied_set, cols, rows) {
    const max_c = Math.max(1, Math.floor(Number(cols) || 1));
    const max_r = Math.max(1, Math.floor(Number(rows) || 1));
    const dc = Math.trunc(Number(anchor_delta?.dcol ?? anchor_delta?.col) || 0);
    const dr = Math.trunc(Number(anchor_delta?.drow ?? anchor_delta?.row) || 0);
    const used = new Set(occupied_set instanceof Set ? occupied_set : (occupied_set || []));
    const out = [];
    for (const item of dragged_slots || []) {
        const tc = Math.max(0, Math.min(max_c - 1, Math.floor(Number(item?.col) || 0) + dc));
        const tr = Math.max(0, Math.min(max_r - 1, Math.floor(Number(item?.row) || 0) + dr));
        const [fc, fr] = find_nearest_free_slot(tc, tr, used, max_c, max_r);
        used.add(`${fc},${fr}`);
        const entry = { col: fc, row: fr };
        if (item?.id !== undefined) {
            entry.id = item.id;
        }
        if (item?.key !== undefined) {
            entry.key = item.key;
        }
        out.push(entry);
    }
    return out;
}
