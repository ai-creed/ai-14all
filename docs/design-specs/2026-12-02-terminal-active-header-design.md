# Terminal active pane — running header gradient instead of a coloured border

**Date:** 2026-12-02 · **Status:** design approved and implemented (2026-12-02)
**Prototype (approved 2026-12-02):** `docs/design-specs/2026-12-02-terminal-active-header-prototype.html`
— chosen settings: variant **A · running gradient**, sweep **slow (4 s)**, strength **soft**, motion **full**.
**Replaces:** the border half of the hybrid focus indicator in
`docs/superpowers/specs/2026-07-18-terminal-ux-hardening-design.md` §6 (`data-focus` stays as is).

## Why

The selected terminal pane is marked by a light `--primary` border. In a grid of panes the
border reads as noise next to the neutral borders of the others. The user wants the signal
moved into the selected pane's header as a running left-to-right gradient.

## Decisions

| Area | Current (master) | Target |
| --- | --- | --- |
| Slot border, `data-focus="typing"` | `border-color: var(--primary)` | neutral `--panel-border` (no change from idle) |
| Slot border, `data-focus="active"` | `color-mix(--primary 45%, --panel-border)` | neutral `--panel-border` |
| Header, `typing` | plain header fill | a soft `--primary` band (22 % mix → transparent, 50 % of header width) sweeps left → right, 4 s linear loop |
| Header, `active` (selected, focus elsewhere) | plain header fill | band at rest: a static wash from the left edge (≈13 % `--primary` mix → transparent at 70 %) |
| Header, `none` | plain | plain (unchanged) |
| Reduced motion (`prefers-reduced-motion: reduce`) | — | no sweep; `typing` shows a static left wash at 22 %, so typing still reads stronger than `active` |
| Themes | — | same rule in dark, light, warm, tui; `--primary` carries the per-theme colour |

- The band is painted on a `::before` overlay of `.shell-terminal-slot__header` with
  `pointer-events: none`, below the label/badge/buttons (they get `position: relative`), so
  header layout, height and hit targets do not change.
- Only `background-position` animates (compositor-cheap). One keyframe,
  `terminal-slot-header-sweep`, defined once in `src/styles/modules/terminals.css`.
- `data-focus` computation in `TerminalPanel`/`TerminalPane` is unchanged; this is CSS only.

## Design-language exception (recorded)

`design-language.md` says "no gradient decoration on components". The user chose the gradient
deliberately over a rule-conforming alternative (variant B, a running solid underline, shown in
the prototype). The exception is scoped to the **selected terminal pane header** only, as a
state signal, not decoration. Every other component stays gradient-free.

## Verification

- Existing `data-focus` unit/e2e tests keep passing (no DOM change).
- Check all four themes: header text, badge and buttons stay readable over the band (AA);
  the band is visible but quieter than the previous border.
- Reduced-motion check: no animation, typing vs active still distinguishable.
