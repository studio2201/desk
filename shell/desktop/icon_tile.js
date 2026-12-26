// SPDX-License-Identifier: GPL-3.0-or-later
// St.Button desktop icon tile actor with symlink badge, DnD, hover/selection border, and click dispatch.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {
    build_label_inline_style, build_tile_inline_style, compute_cell_dimensions, compute_tile_label_max_height,
} from '../../core/ui/tile_style.js';
import { is_drop_target_entry } from './files/desktop_entries.js';
import { launch_desktop_entry } from './files/desktop_launch.js';

const DOUBLE_CLICK_MS = 400;

export class DesktopIconTile {
    constructor(entry, settings, callbacks) {
        Object.assign(this, {
            entry, settings, callbacks, selected: false, hovered: false, drop_hovered: false, is_cut: false,
            _dragging: false, last_click_us: 0, _drag_begin_sig: 0, _drag_end_sig: 0, _drag_end_idle: 0,
            _destroyed: false, _right_gesture: null, _draggable: null,
            _last_icon_px: 0, _last_actor_css: '', _last_label_key: '', _last_label_css: '',
        });
        this._build_actor(entry);
        this.actor._delegate = this;
        this._bind_interactions();
        this._setup_draggable();
        this.sync_style();
    }

    _build_actor(entry) {
        this.actor = new St.Button({
            style_class: 'desk-icon-tile', reactive: true, can_focus: true,
            track_hover: true, button_mask: St.ButtonMask.PRIMARY,
        });
        const vbox = new St.BoxLayout({
            style_class: 'desk-icon-box', orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.START,
        });
        this.icon_stack = new St.Widget({ layout_manager: new Clutter.BinLayout(), x_align: Clutter.ActorAlign.CENTER });
        const dims = compute_cell_dimensions(this.settings.icon_size());
        this.icon = new St.Icon({
            gicon: entry.gicon, icon_size: dims.icon_px, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
        });
        this.emblem = new St.Icon({
            icon_name: 'emblem-symbolic-link', style_class: 'desk-emblem-badge',
            icon_size: Math.max(12, Math.round(dims.icon_px * 0.32)),
            x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.END,
        });
        this.icon_stack.add_child(this.icon);
        this.icon_stack.add_child(this.emblem);
        vbox.add_child(this.icon_stack);
        this.label = new St.Label({ text: entry.name, style_class: 'desk-icon-label', x_align: Clutter.ActorAlign.CENTER });
        const ct = this.label.clutter_text;
        if (ct) {
            ct.set_line_wrap(true);
            ct.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
            ct.set_ellipsize(Pango.EllipsizeMode.END);
            ct.set_single_line_mode(false);
        }
        vbox.add_child(this.label);
        this.actor.set_child(vbox);
    }

    _bind_interactions() {
        this._hover_sig = this.actor.connect('notify::hover', () => {
            if (this._destroyed || !this.actor) return;
            this.hovered = Boolean(this.actor.hover);
            this.sync_style();
        });
        this._click_sig = this.actor.connect('clicked', () => this._activate_primary());
        this._right_gesture = new Clutter.ClickGesture({ required_button: Clutter.BUTTON_SECONDARY, recognize_on_press: true });
        this._right_gesture.connect('recognize', () => {
            if (this._destroyed || !this.actor) return;
            this.actor.grab_key_focus();
            this.callbacks?.on_select?.(this, true);
            const { x, y } = this._right_gesture.get_coords_abs();
            this.callbacks?.on_context_menu?.(this, x, y);
        });
        this.actor.add_action(this._right_gesture);
    }

    _setup_draggable() {
        this._draggable = DND.makeDraggable(this.actor, { restoreOnSuccess: false, dragActorOpacity: 215 });
        this._drag_begin_sig = this._draggable.connect('drag-begin', () => {
            this._dragging = true;
            this.callbacks?.on_select?.(this, true);
            this.callbacks?.on_drag_begin?.(this);
        });
        this._drag_end_sig = this._draggable.connect('drag-end', () => {
            this._dragging = false;
            if (this._drag_end_idle !== 0) GLib.Source.remove(this._drag_end_idle);
            this._drag_end_idle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._drag_end_idle = 0;
                if (!this._destroyed) this.callbacks?.on_drag_end?.(this);
                return GLib.SOURCE_REMOVE;
            });
            GLib.Source.set_name_by_id(this._drag_end_idle, '[desk] tile-drag-end');
        });
    }

    finish_external_drop(time) {
        this._dragging = false;
        const d = this._draggable;
        if (!d) return;
        d._dragCancellable = false;
        if (d._dragActor && d._dragActor.get_parent()) d._dragActor.destroy();
        d._updateCursor(Clutter.CursorType.DEFAULT);
        d.emit('drag-end', time, true);
        d._dragComplete();
    }

    getDragActor() {
        const dims = compute_cell_dimensions(this.settings.icon_size());
        return new St.Icon({ gicon: this.entry.gicon, icon_size: dims.icon_px, opacity: 220 });
    }

    getDragActorSource() { return this.icon; }

    handleDragOver(source) {
        const ext = Boolean(Main.xdndHandler && source === Main.xdndHandler);
        if (!ext && (!source || source === this || !source.entry || source.entry.is_special)) {
            return DND.DragMotionResult.CONTINUE;
        }
        if (!is_drop_target_entry(this.entry)) return DND.DragMotionResult.CONTINUE;
        const mods = global.get_pointer()[2];
        if (this.callbacks?.on_tile_drag_over?.(this, ext, mods) === false) return DND.DragMotionResult.CONTINUE;
        const is_copy = this.entry.kind !== 'trash' && Boolean(mods & Clutter.ModifierType.CONTROL_MASK);
        return is_copy ? DND.DragMotionResult.COPY_DROP : DND.DragMotionResult.MOVE_DROP;
    }

    acceptDrop(source) {
        if (!is_drop_target_entry(this.entry)) return false;
        if (!source || source === this || !source.entry || source.entry.is_special) return false;
        const mods = global.get_pointer()[2];
        const is_copy = this.entry.kind !== 'trash' && Boolean(mods & Clutter.ModifierType.CONTROL_MASK);
        return Boolean(this.callbacks?.on_drop_into_entry?.(source.entry, this.entry, is_copy));
    }

    _activate_primary() {
        if (this._destroyed || !this.actor) return;
        this.actor.grab_key_focus();
        const mods = Clutter.get_current_event()?.get_state?.() ?? global.get_pointer()[2];
        if (mods & Clutter.ModifierType.CONTROL_MASK) {
            this.callbacks?.on_toggle_select?.(this);
            return;
        }
        this.callbacks?.on_select?.(this, false);
        if (this.settings.single_click_open()) { launch_desktop_entry(this.entry); return; }
        const now_us = GLib.get_monotonic_time();
        if (now_us - this.last_click_us <= DOUBLE_CLICK_MS * 1000) {
            this.last_click_us = 0;
            launch_desktop_entry(this.entry);
        } else this.last_click_us = now_us;
    }

    update(entry, pos, selected) {
        if (this._destroyed || !this.actor) return;
        if (!this.entry.gicon?.equal(entry.gicon)) this.icon.set_gicon(entry.gicon);
        this.entry = entry;
        this.selected = Boolean(selected);
        if (this.label.text !== entry.name) this.label.text = entry.name;
        if (pos) this.set_position(pos.x, pos.y);
        this.sync_style();
    }

    set_selected(sel) {
        if (this._destroyed || !this.actor) return;
        const next = Boolean(sel);
        if (this.selected === next) return;
        this.selected = next;
        this.sync_style();
    }

    set_cut(is_cut) {
        if (this._destroyed || !this.actor) return;
        const next = Boolean(is_cut);
        if (this.is_cut === next) return;
        this.is_cut = next;
        this.actor.opacity = next ? 140 : 255;
    }

    set_drop_hover(dh) {
        if (this._destroyed || !this.actor) return;
        const next = Boolean(dh);
        if (this.drop_hovered === next) return;
        this.drop_hovered = next;
        this.sync_style();
    }

    set_position(x, y) {
        if (this._destroyed || !this.actor) return;
        const d = this._draggable;
        if (!this._dragging && !d?._grab && !d?._animationInProgress) this.actor.set_position(x, y);
    }

    sync_style() {
        if (this._destroyed || !this.actor) return;
        const dims = compute_cell_dimensions(this.settings.icon_size());
        if (this._last_icon_px !== dims.icon_px) {
            this._last_icon_px = dims.icon_px;
            this.icon.set_icon_size(dims.icon_px);
            this.emblem.set_icon_size(Math.max(12, Math.round(dims.icon_px * 0.32)));
        }
        const show_emb = Boolean(this.entry.is_symlink && this.settings.show_link_emblem());
        if (this.emblem.visible !== show_emb) this.emblem.visible = show_emb;
        const bw = this.drop_hovered ? Math.max(2, this.settings.border_width()) : this.settings.border_width();
        const actor_css = build_tile_inline_style({
            width: dims.width, selected: this.selected || this.drop_hovered,
            hovered: this.hovered || this.drop_hovered, show_border: this.settings.show_selection_border() || this.drop_hovered,
            border_width: bw, border_radius: this.settings.border_radius(), border_color: this.settings.border_color_rgba(),
        });
        if (this._last_actor_css !== actor_css) { this._last_actor_css = actor_css; this.actor.set_style(actor_css); }
        const dark = this.settings.dark_text_in_labels();
        const label_key = `${dims.icon_px}:${bw}:${dark}`;
        if (this._last_label_key !== label_key) {
            this._last_label_key = label_key;
            const label_css = `${build_label_inline_style(dark)} max-height: ${compute_tile_label_max_height(dims, bw)}px;`;
            if (this._last_label_css !== label_css) { this._last_label_css = label_css; this.label.set_style(label_css); }
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._drag_end_idle) { GLib.Source.remove(this._drag_end_idle); this._drag_end_idle = 0; }
        if (this._draggable) {
            const d = this._draggable;
            if (this._drag_begin_sig) d.disconnect(this._drag_begin_sig);
            if (this._drag_end_sig) d.disconnect(this._drag_end_sig);
            if (this._dragging || d._grab || d._animationInProgress) {
                this._dragging = false;
                d._dragCancellable = false;
                const drag_actor = d._dragActor;
                try {
                    d._updateCursor(Clutter.CursorType.DEFAULT);
                    d._animationInProgress = false;
                    d._dragComplete();
                    if (drag_actor && drag_actor !== this.actor) drag_actor.destroy();
                } catch (err) { console.warn(`[desk] Failed to cancel tile drag on destroy: ${err.message}`); }
            }
            Object.assign(this, { _drag_begin_sig: 0, _drag_end_sig: 0, _draggable: null });
        }
        if (this.actor) {
            this.actor._delegate = null;
            if (this._right_gesture) {
                try { this.actor.remove_action(this._right_gesture); } catch (_e) { /* already disposed */ }
            }
            for (const sig of ['_hover_sig', '_click_sig']) if (this[sig]) this.actor.disconnect(this[sig]);
            this.actor.destroy();
            Object.assign(this, { _hover_sig: 0, _click_sig: 0, _right_gesture: null, actor: null });
        }
    }
}
