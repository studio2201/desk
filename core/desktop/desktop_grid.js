// SPDX-License-Identifier: GPL-3.0-or-later
// Pure 4-corner desktop grid slot coordinate and drop-placement calculator.

import { resolve_multi_drag_slots } from './clipboard_rules.js';

function compute_grid_metrics(workarea, cell_width, cell_height, start_corner = 'top-left', gap = 8, pad = 16) {
    const p = Math.max(0, Math.floor(Number.isFinite(pad) ? pad : 16));
    const wx = Number(workarea?.x) || 0;
    const wy = Number(workarea?.y) || 0;
    const ww = Math.max(120, (Number(workarea?.width) || 1920) - p * 2);
    const wh = Math.max(120, (Number(workarea?.height) || 1080) - p * 2);

    const cw = Math.max(64, Math.floor(Number(cell_width) || 112));
    const ch = Math.max(64, Math.floor(Number(cell_height) || 108));
    const sp = Math.max(0, Math.floor(Number(gap) || 8));
    const step_x = cw + sp;
    const step_y = ch + sp;

    const max_cols = Math.max(1, Math.floor((ww + sp) / step_x));
    const max_rows = Math.max(1, Math.floor((wh + sp) / step_y));
    const right_anchored = start_corner === 'top-right' || start_corner === 'bottom-right';
    const bottom_anchored = start_corner === 'bottom-left' || start_corner === 'bottom-right';

    return {
        pad: p, wx, wy, ww, wh, cw, ch, sp, step_x, step_y,
        max_cols, max_rows, right_anchored, bottom_anchored,
    };
}

function slot_to_pixel(col, row, m) {
    const c = Math.max(0, Math.min(m.max_cols - 1, Math.floor(Number(col) || 0)));
    const r = Math.max(0, Math.min(m.max_rows - 1, Math.floor(Number(row) || 0)));
    const x = m.right_anchored ? m.wx + m.pad + m.ww - m.cw - c * m.step_x : m.wx + m.pad + c * m.step_x;
    const y = m.bottom_anchored ? m.wy + m.pad + m.wh - m.ch - r * m.step_y : m.wy + m.pad + r * m.step_y;
    return { x: Math.round(x), y: Math.round(y), col: c, row: r };
}

export function snap_pixel_to_slot(px, py, workarea, cell_width, cell_height, start_corner = 'top-left', gap = 8, pad = 16) {
    const m = compute_grid_metrics(workarea, cell_width, cell_height, start_corner, gap, pad);
    const rx = m.right_anchored
        ? (m.wx + m.pad + m.ww - m.cw - (Number(px) || 0))
        : ((Number(px) || 0) - (m.wx + m.pad));
    const ry = m.bottom_anchored
        ? (m.wy + m.pad + m.wh - m.ch - (Number(py) || 0))
        : ((Number(py) || 0) - (m.wy + m.pad));
    const col = Math.max(0, Math.min(m.max_cols - 1, Math.round(rx / m.step_x)));
    const row = Math.max(0, Math.min(m.max_rows - 1, Math.round(ry / m.step_y)));
    return slot_to_pixel(col, row, m);
}

export function compute_grid_positions(
    count_or_entries, workarea, cell_width, cell_height, start_corner = 'top-left', gap = 8, custom_slots = null, pad = 16,
) {
    const is_arr = Array.isArray(count_or_entries);
    const raw_len = is_arr ? count_or_entries.length : (Number(count_or_entries) || 0);
    const total = Math.max(0, Math.min(320, Math.floor(raw_len)));
    if (total === 0) {
        return [];
    }

    const m = compute_grid_metrics(workarea, cell_width, cell_height, start_corner, gap, pad);
    const positions = new Array(total);
    const occupied = new Set();

    if (is_arr && custom_slots && typeof custom_slots === 'object') {
        for (let idx = 0; idx < total; idx += 1) {
            const id = count_or_entries[idx]?.id;
            const slot = id ? custom_slots[id] : null;
            if (slot && typeof slot.col === 'number' && typeof slot.row === 'number') {
                const pos = slot_to_pixel(slot.col, slot.row, m);
                const key = `${pos.col},${pos.row}`;
                if (!occupied.has(key)) {
                    occupied.add(key);
                    positions[idx] = pos;
                }
            }
        }
    }

    let scan = 0;
    const max_slots = m.max_cols * m.max_rows;
    for (let idx = 0; idx < total; idx += 1) {
        if (positions[idx]) {
            continue;
        }
        while (scan < max_slots) {
            const c = Math.min(m.max_cols - 1, Math.floor(scan / m.max_rows));
            const r = scan % m.max_rows;
            scan += 1;
            const key = `${c},${r}`;
            if (!occupied.has(key)) {
                occupied.add(key);
                positions[idx] = slot_to_pixel(c, r, m);
                break;
            }
        }
        if (!positions[idx]) {
            const c = Math.min(m.max_cols - 1, Math.floor(idx / m.max_rows));
            const r = idx % m.max_rows;
            positions[idx] = slot_to_pixel(c, r, m);
        }
    }
    return positions;
}

function collect_occupied_slots(drop, layout, m) {
    const occupied = new Set();
    const { entries = null, custom_slots = null } = drop;
    if (Array.isArray(entries) && entries.length > 0) {
        const placed = compute_grid_positions(
            entries, layout.workarea, layout.cell_width, layout.cell_height,
            layout.start_corner ?? 'top-left', layout.gap ?? 8, custom_slots, layout.pad ?? 16,
        );
        for (const p of placed) occupied.add(`${p.col},${p.row}`);
    }
    if (custom_slots && typeof custom_slots === 'object') {
        for (const s of Object.values(custom_slots)) {
            if (s && typeof s.col === 'number' && typeof s.row === 'number') {
                const p = slot_to_pixel(s.col, s.row, m);
                occupied.add(`${p.col},${p.row}`);
            }
        }
    }
    return occupied;
}

// Computes the free grid slots for a file drop (`drop` + `layout` geometry).
export function compute_dropped_file_slots(drop, layout) {
    const { count, start_col, start_row } = drop;
    const { workarea, cell_width, cell_height, start_corner = 'top-left', gap = 8, pad = 16 } = layout;
    const n = Math.max(0, Math.min(256, Math.floor(Number(count) || 0)));
    if (n === 0) {
        return [];
    }
    const m = compute_grid_metrics(workarea, cell_width, cell_height, start_corner, gap, pad);
    const occupied = collect_occupied_slots(drop, layout, m);
    const out = [];
    const max_slots = m.max_cols * m.max_rows;
    const sc = Math.max(0, Math.min(m.max_cols - 1, Math.floor(Number.isFinite(start_col) ? start_col : 0)));
    const sr = Math.max(0, Math.min(m.max_rows - 1, Math.floor(Number.isFinite(start_row) ? start_row : 0)));
    const cursor = sc * m.max_rows + sr;
    for (let step = 0; step < max_slots && out.length < n; step += 1) {
        const idx = (cursor + step) % max_slots;
        const pos = slot_to_pixel(Math.floor(idx / m.max_rows), idx % m.max_rows, m);
        const key = `${pos.col},${pos.row}`;
        if (!occupied.has(key)) {
            occupied.add(key);
            out.push({ col: pos.col, row: pos.row, x: pos.x, y: pos.y });
        }
    }
    while (out.length < n) {
        const i = out.length;
        const pos = slot_to_pixel(sc + Math.floor((sr + i) / m.max_rows), (sr + i) % m.max_rows, m);
        out.push({ col: pos.col, row: pos.row, x: pos.x, y: pos.y });
    }
    return out;
}

export function resolve_tile_slot_drop(req, layout) {
    const { src_id, target_col, target_row, sorted = [], coords = [], custom_slots = {} } = req;
    const map = { ...(custom_slots && typeof custom_slots === 'object' ? custom_slots : {}) };
    if (!src_id) return map;
    const m = compute_grid_metrics(
        layout.workarea, layout.cell_width, layout.cell_height,
        layout.start_corner ?? 'top-left', layout.gap ?? 8, layout.pad ?? 16,
    );
    const target = slot_to_pixel(target_col, target_row, m);
    const src_idx = sorted.findIndex((e) => e?.id === src_id);
    const occ_idx = coords.findIndex((p, i) => p && p.col === target.col && p.row === target.row && sorted[i]?.id !== src_id);
    const prev = src_idx >= 0 ? coords[src_idx] : map[src_id];
    map[src_id] = { col: target.col, row: target.row };
    if (occ_idx >= 0) {
        const occ_id = sorted[occ_idx].id;
        if (prev && (prev.col !== target.col || prev.row !== target.row)) {
            map[occ_id] = { col: prev.col, row: prev.row };
        } else {
            const free = compute_dropped_file_slots(
                { count: 1, start_col: target.col, start_row: target.row, custom_slots: map, entries: sorted }, layout,
            );
            if (free[0]) map[occ_id] = { col: free[0].col, row: free[0].row };
        }
    }
    for (const [k, v] of Object.entries(map)) {
        if (k !== src_id && v && v.col === target.col && v.row === target.row) {
            const free = compute_dropped_file_slots(
                { count: 1, start_col: target.col, start_row: target.row, custom_slots: map, entries: sorted }, layout,
            );
            if (free[0]) map[k] = { col: free[0].col, row: free[0].row };
            else delete map[k];
        }
    }
    return map;
}

export function resolve_multi_tile_drop(req, layout) {
    const {
        src_id, selected_ids, target_col, target_row,
        sorted = [], coords = [], custom_slots = {},
    } = req;
    const map = { ...(custom_slots && typeof custom_slots === 'object' ? custom_slots : {}) };
    if (!src_id || !(selected_ids instanceof Set) || selected_ids.size <= 1 || !selected_ids.has(src_id)) {
        return resolve_tile_slot_drop(req, layout);
    }
    const m = compute_grid_metrics(
        layout.workarea, layout.cell_width, layout.cell_height,
        layout.start_corner ?? 'top-left', layout.gap ?? 8, layout.pad ?? 16,
    );
    const target = slot_to_pixel(target_col, target_row, m);
    const src_idx = sorted.findIndex((e) => e?.id === src_id);
    const anchor = src_idx >= 0 ? coords[src_idx] : map[src_id];
    if (!anchor) return resolve_tile_slot_drop(req, layout);
    const dragged = [];
    const occupied = new Set();
    for (let i = 0; i < sorted.length; i += 1) {
        const id = sorted[i]?.id;
        const p = coords[i];
        if (!id || !p) continue;
        if (selected_ids.has(id)) dragged.push({ id, col: p.col, row: p.row });
        else occupied.add(`${p.col},${p.row}`);
    }
    for (const [k, s] of Object.entries(map)) {
        if (!selected_ids.has(k) && s && typeof s.col === 'number' && typeof s.row === 'number') {
            const p = slot_to_pixel(s.col, s.row, m);
            occupied.add(`${p.col},${p.row}`);
        }
    }
    const delta = { dcol: target.col - anchor.col, drow: target.row - anchor.row };
    const placed = resolve_multi_drag_slots(delta, dragged, occupied, m.max_cols, m.max_rows);
    for (const s of placed) map[s.id] = { col: s.col, row: s.row };
    return map;
}
