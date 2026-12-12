// SPDX-License-Identifier: GPL-3.0-or-later
// Typed wrapper (ExtensionSettings) around Seabed desktop icon GSettings schema.

import { format_rgba, parse_rgba } from '../../../shell/ui/settings/color.js';

export const ICON_SIZES = Object.freeze(['tiny', 'small', 'standard', 'large']);
export const START_CORNERS = Object.freeze(['top-left', 'top-right', 'bottom-left', 'bottom-right']);
export const ARRANGE_ORDERS = Object.freeze(['NAME', 'DESCENDINGNAME', 'MODIFIEDTIME', 'KIND', 'SIZE']);

const BOOL_KEYS = Object.freeze([
    'sort-special-folders', 'show-home', 'show-trash', 'show-volumes', 'show-network-volumes',
    'show-hidden-files', 'show-link-emblem', 'dark-text-in-labels', 'single-click-open',
    'multi-monitor', 'show-selection-border',
]);

const UINT_BOUNDS = Object.freeze({
    'border-width': [0, 8],
    'border-radius': [0, 24],
});

const ENUM_SPEC = Object.freeze({
    'icon-size': [ICON_SIZES, 'standard'],
    'start-corner': [START_CORNERS, 'top-left'],
    'arrange-order': [ARRANGE_ORDERS, 'NAME'],
});

export class ExtensionSettings {
    constructor(ext_settings) {
        this.ext = ext_settings;
        this._cache = new Map();
        this._pos_cache = null;
        this._pos_json = null;
        this._changed_sig = this.ext.connect('changed', (_s, key) => {
            this._cache.delete(key);
            if (key === 'icon-positions') {
                this._pos_cache = null;
                this._pos_json = null;
            }
        });

        for (const key of BOOL_KEYS) {
            const prop = key.replace(/-/g, '_');
            this[prop] = () => {
                if (!this._cache.has(key)) this._cache.set(key, this.ext.get_boolean(key));
                return this._cache.get(key);
            };
            this[`set_${prop}`] = (v) => {
                const b = Boolean(v);
                if (this[prop]() !== b) {
                    this._cache.set(key, b);
                    this.ext.set_boolean(key, b);
                }
            };
        }

        for (const [key, [min, max]] of Object.entries(UINT_BOUNDS)) {
            const prop = key.replace(/-/g, '_');
            this[prop] = () => {
                if (!this._cache.has(key)) {
                    this._cache.set(key, Math.max(min, Math.min(max, this.ext.get_uint(key))));
                }
                return this._cache.get(key);
            };
            this[`set_${prop}`] = (v) => {
                const clamped = Math.max(min, Math.min(max, Math.round(Number(v) || 0)));
                if (this[prop]() !== clamped) {
                    this._cache.set(key, clamped);
                    this.ext.set_uint(key, clamped);
                }
            };
        }

        for (const [key, [allowed, def]] of Object.entries(ENUM_SPEC)) {
            const prop = key.replace(/-/g, '_');
            this[prop] = () => {
                if (!this._cache.has(key)) {
                    const raw = this.ext.get_string(key);
                    this._cache.set(key, allowed.includes(raw) ? raw : def);
                }
                return this._cache.get(key);
            };
            this[`set_${prop}`] = (v) => {
                const valid = allowed.includes(v) ? v : def;
                if (this[prop]() !== valid) {
                    this._cache.set(key, valid);
                    this.ext.set_string(key, valid);
                }
            };
        }
    }

    border_color_rgba() {
        if (!this._cache.has('border-color-rgba')) {
            this._cache.set('border-color-rgba', format_rgba(parse_rgba(this.ext.get_string('border-color-rgba'))));
        }
        return this._cache.get('border-color-rgba');
    }

    set_border_color_rgba(css_str) {
        const normalized = format_rgba(parse_rgba(css_str));
        if (this.border_color_rgba() !== normalized) {
            this._cache.set('border-color-rgba', normalized);
            this.ext.set_string('border-color-rgba', normalized);
        }
    }

    icon_positions() {
        if (this._pos_cache === null) {
            const json = this.ext.get_string('icon-positions') || '{}';
            this._pos_json = json;
            try {
                const parsed = JSON.parse(json);
                this._pos_cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
            } catch (_e) {
                this._pos_cache = {};
            }
        }
        const out = {};
        for (const [k, v] of Object.entries(this._pos_cache)) {
            if (v && typeof v.col === 'number' && typeof v.row === 'number') out[k] = { col: v.col, row: v.row };
        }
        return out;
    }

    set_icon_positions(map) {
        const clean = {};
        if (map && typeof map === 'object') {
            for (const [k, v] of Object.entries(map).slice(-320)) {
                if (v && typeof v.col === 'number' && typeof v.row === 'number') {
                    clean[k] = {
                        col: Math.max(0, Math.min(128, Math.floor(v.col))),
                        row: Math.max(0, Math.min(128, Math.floor(v.row))),
                    };
                }
            }
        }
        const json = JSON.stringify(clean);
        if (this._pos_json === null) this.icon_positions();
        if (this._pos_json !== json) {
            this._pos_cache = clean;
            this._pos_json = json;
            this.ext.set_string('icon-positions', json);
        }
    }

    prune_icon_positions(valid_ids) {
        if (!(valid_ids instanceof Set)) return;
        const current = this.icon_positions();
        const hide_dotfiles = !this.show_hidden_files();
        let changed = false;
        for (const key of Object.keys(current)) {
            if (!key.startsWith('file:')) continue;
            const base = key.replace(/\/+$/, '').split('/').pop() || '';
            if (hide_dotfiles && base.startsWith('.')) continue;
            if (!valid_ids.has(key)) {
                delete current[key];
                changed = true;
            }
        }
        if (changed) this.set_icon_positions(current);
    }

    clear_icon_positions() {
        this.set_icon_positions({});
    }

    reset_defaults() {
        this.ext.delay();
        try {
            this.set_icon_size('standard');
            this.set_start_corner('top-left');
            this.set_arrange_order('NAME');
            this.set_sort_special_folders(false);
            this.set_show_home(true);
            this.set_show_trash(true);
            this.set_show_volumes(true);
            this.set_show_network_volumes(false);
            this.set_show_hidden_files(false);
            this.set_show_link_emblem(true);
            this.set_dark_text_in_labels(false);
            this.set_single_click_open(false);
            this.set_multi_monitor(false);
            this.set_show_selection_border(true);
            this.set_border_width(2);
            this.set_border_radius(12);
            this.set_border_color_rgba('rgb(255,0,0)');
            this.clear_icon_positions();
        } finally {
            this.ext.apply();
        }
    }

    destroy() {
        if (this._changed_sig && this.ext) {
            this.ext.disconnect(this._changed_sig);
            this._changed_sig = 0;
        }
        this._cache.clear();
        this._pos_cache = null;
        this._pos_json = null;
    }
}
