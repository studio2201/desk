// SPDX-License-Identifier: GPL-3.0-or-later
// Public API surface for the Desk Libadwaita preference pages and their shared row builders.

export {
    bind_settings_keys,
    make_combo_row,
    make_switch_row,
} from './prefs_rows.js';

export {
    BORDER_PRESETS,
    build_appearance_page,
} from './appearance_page.js';

export {
    build_about_page,
} from './about_page.js';
