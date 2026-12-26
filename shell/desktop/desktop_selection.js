// SPDX-License-Identifier: GPL-3.0-or-later
// Desktop selection model tracking selected/cut tile keys, anchor, and rubber-band marquee actor.

import St from 'gi://St';
import { intersect_marquee } from '../../core/desktop/clipboard_rules.js';
import { parse_rgba } from '../ui/settings/color.js';

export class DesktopSelection {
    constructor(settings, get_canvases, get_entries) {
        this.settings = settings;
        this._get_canvases = get_canvases;
        this._get_entries = get_entries;
        this._selected = new Set();
        this._cut = new Set();
        this.anchor = null;
        this._marquee = null;
    }

    get size() {
        return this._selected.size;
    }

    has(key) {
        return Boolean(key && this._selected.has(key));
    }

    is_cut(key) {
        return Boolean(key && this._cut.has(key));
    }

    selected_ids() {
        return new Set(this._selected);
    }

    _sync_tiles() {
        for (const canvas of this._get_canvases()) {
            for (const [id, tile] of canvas.tiles.entries()) {
                tile.set_selected(this._selected.has(id));
                tile.set_cut(this._cut.has(id));
            }
        }
    }

    select_only(key) {
        if (!key) {
            this.clear();
            return;
        }
        if (this._selected.size === 1 && this._selected.has(key)) {
            this.anchor = key;
            return;
        }
        this._selected.clear();
        this._selected.add(key);
        this.anchor = key;
        this._sync_tiles();
    }

    toggle(key) {
        if (!key) return;
        if (this._selected.has(key)) {
            this._selected.delete(key);
            if (this.anchor === key) this.anchor = null;
        } else {
            this._selected.add(key);
            this.anchor = key;
        }
        this._sync_tiles();
    }

    select_all() {
        const entries = this._get_entries();
        this._selected.clear();
        for (const e of entries) {
            if (e?.id) this._selected.add(e.id);
        }
        this.anchor = entries[0]?.id ?? null;
        this._sync_tiles();
    }

    clear() {
        if (this._selected.size === 0 && this.anchor === null) return;
        this._selected.clear();
        this.anchor = null;
        this._sync_tiles();
    }

    get_selected_entries() {
        if (this._selected.size === 0) return [];
        return this._get_entries().filter((e) => e?.id && this._selected.has(e.id));
    }

    prune(valid_ids) {
        if (!(valid_ids instanceof Set)) return;
        let changed = false;
        for (const id of this._selected) {
            if (!valid_ids.has(id)) {
                this._selected.delete(id);
                changed = true;
            }
        }
        if (this.anchor && !this._selected.has(this.anchor)) this.anchor = null;
        if (changed) this._sync_tiles();
    }

    sync_cut_state(cut_uris) {
        const next = new Set();
        if (cut_uris) {
            for (const uri of cut_uris) if (uri) next.add(`file:${uri}`);
        }
        let changed = next.size !== this._cut.size;
        if (!changed) {
            for (const id of next) if (!this._cut.has(id)) { changed = true; break; }
        }
        if (!changed) return;
        this._cut = next;
        this._sync_tiles();
    }

    begin_marquee(canvas, start_x, start_y, additive = false) {
        this.end_marquee();
        if (!canvas?.actor) return;
        const rgba = parse_rgba(this.settings.border_color_rgba());
        const bdr = `rgba(${rgba.red}, ${rgba.green}, ${rgba.blue}, ${Math.max(0.75, rgba.alpha)})`;
        const fill = `rgba(${rgba.red}, ${rgba.green}, ${rgba.blue}, 0.18)`;
        const actor = new St.Widget({
            style_class: 'desk-marquee',
            reactive: false,
            visible: false,
            style: `border: 1px solid ${bdr}; background-color: ${fill}; border-radius: 4px;`,
        });
        canvas.actor.add_child(actor);
        const boxes = [];
        for (const [key, tile] of canvas.tiles.entries()) {
            const [tx, ty] = tile.actor.get_position();
            const [tw, th] = tile.actor.get_size();
            boxes.push({ key, x: tx, y: ty, width: tw, height: th });
        }
        const pre_selected = additive ? new Set(this._selected) : new Set();
        if (!additive) this.clear();
        const marquee = {
            actor, destroyed: false, destroy_sig: 0, canvas, start_x, start_y, boxes, pre_selected, last_rect: null,
        };
        marquee.destroy_sig = actor.connect('destroy', () => {
            marquee.destroyed = true;
            marquee.destroy_sig = 0;
            if (this._marquee === marquee) this._marquee = null;
        });
        this._marquee = marquee;
    }

    update_marquee(cur_x, cur_y) {
        const m = this._marquee;
        if (!m || m.destroyed) return;
        const wa = m.canvas.local_wa;
        const cx = Math.max(0, Math.min(wa.width, cur_x));
        const cy = Math.max(0, Math.min(wa.height, cur_y));
        const x = Math.min(m.start_x, cx);
        const y = Math.min(m.start_y, cy);
        const width = Math.abs(cx - m.start_x);
        const height = Math.abs(cy - m.start_y);
        const [rx, ry, rw, rh] = [Math.round(x), Math.round(y), Math.round(width), Math.round(height)];
        const lr = m.last_rect;
        if (lr && lr.rx === rx && lr.ry === ry && lr.rw === rw && lr.rh === rh) return;
        m.last_rect = { rx, ry, rw, rh };
        m.actor.set_position(rx, ry);
        m.actor.set_size(rw, rh);
        if (rw > 1 || rh > 1) m.actor.show();
        const hits = intersect_marquee({ x, y, width, height }, m.boxes);
        const next = new Set(m.pre_selected);
        for (const key of hits) next.add(key);
        let changed = next.size !== this._selected.size;
        if (!changed) {
            for (const id of next) if (!this._selected.has(id)) { changed = true; break; }
        }
        if (changed) {
            this._selected = next;
            if (hits.length > 0 && (!this.anchor || !this._selected.has(this.anchor))) this.anchor = hits[0];
            else if (this.anchor && !this._selected.has(this.anchor)) this.anchor = null;
            this._sync_tiles();
        }
    }

    end_marquee() {
        const m = this._marquee;
        if (!m) return;
        this._marquee = null;
        if (m.destroy_sig && !m.destroyed) m.actor.disconnect(m.destroy_sig);
        m.destroy_sig = 0;
        if (!m.destroyed) {
            m.destroyed = true;
            m.actor.destroy();
        }
    }

    destroy() {
        this.end_marquee();
        this._selected.clear();
        this._cut.clear();
        this.anchor = null;
        this._get_canvases = null;
        this._get_entries = null;
        this.settings = null;
    }
}
