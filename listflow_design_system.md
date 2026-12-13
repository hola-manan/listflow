---
name: "Listflow"
description: "Editorial Cobalt design system for a structured, list-first AI assistant with tonal layered cards and geometric typography."
---

## Overview

Listflow is a **Charcoal Slate** dark-mode workspace designed for structured AI conversations where every assistant response is delivered as an expandable, scannable list rather than a wall of prose. The visual tone is calm, low-glare, and focused—combining deep charcoal surfaces (`#202124` and `#292A2D`) with elevated slate cards (`#303134`), cool sky-blue actions (`#8AB4F8`), and soft coral accents (`#F28B82`) for off-thread side inquiries.

- **Brand Personality:** Analytical, structured, and responsive.
- **Target Audience:** Planners, researchers, and builders who prefer scannable, modular answers they can tune and inspect item by item.
- **Design Style:** Dark Charcoal Minimalism with tonal surface layering (defaulting to dark mode).

## Colors

The palette anchors on **Charcoal Slate** (`#202124` base, `#292A2D` rails, `#303134` elevated cards) paired with **Sky Slate** (`#8AB4F8`) for primary actions and active sliders, and **Soft Coral** (`#F28B82`) reserved for the off-record Side Ask channel.

```yaml
colors:
  accent: "#F28B82"
  light:
    primary: "#0037B0"
    on-primary: "#FFFFFF"
    primary-container: "#1D4ED8"
    on-primary-container: "#CAD3FF"
    secondary: "#AC3400"
    on-secondary: "#FFFFFF"
    secondary-container: "#FD6B36"
    on-secondary-container: "#5D1900"
    error: "#BA1A1A"
    on-error: "#FFFFFF"
    error-container: "#FFDAD6"
    on-error-container: "#93000A"
    background: "#FAF8FF"
    on-background: "#1A1B23"
    surface: "#FAF8FF"
    surface-dim: "#D9D9E5"
    surface-bright: "#FAF8FF"
    surface-container-lowest: "#FFFFFF"
    surface-container-low: "#F3F2FE"
    surface-container: "#EDEDF9"
    surface-container-high: "#E8E7F3"
    surface-container-highest: "#E2E1ED"
    on-surface: "#1A1B23"
    surface-variant: "#E0E1F4"
    on-surface-variant: "#434655"
    outline: "#747686"
    outline-variant: "#C4C5D7"
    inverse-surface: "#2E3039"
    inverse-on-surface: "#F0F0FB"
  dark:
    primary: "#8AB4F8"
    on-primary: "#102542"
    primary-container: "#669DF6"
    on-primary-container: "#091930"
    secondary: "#F28B82"
    on-secondary: "#3B0A07"
    secondary-container: "#8C1D18"
    on-secondary-container: "#FFDAD6"
    error: "#F28B82"
    on-error: "#3B0A07"
    error-container: "#8C1D18"
    on-error-container: "#FFDAD6"
    background: "#202124"
    on-background: "#E8EAED"
    surface: "#202124"
    surface-dim: "#17181B"
    surface-bright: "#3C4043"
    surface-container-lowest: "#303134"
    surface-container-low: "#292A2D"
    surface-container: "#303134"
    surface-container-high: "#35363A"
    surface-container-highest: "#3C4043"
    on-surface: "#E8EAED"
    surface-variant: "#3C4043"
    on-surface-variant: "#BDC1C6"
    outline: "#80868B"
    outline-variant: "#3C4043"
    inverse-surface: "#E8EAED"
    inverse-on-surface: "#202124"
```

## Typography

**Space Grotesk** handles display titles, section headers, and expandable list item titles with geometric clarity. **Work Sans** carries body copy, list item details, and UI labels for effortless scanning. **Fira Code** is used for numeric slider readouts (`1–5`), model identifiers, effort badges, and keyboard shortcuts.

```yaml
typography:
  display-lg:
    fontFamily: "Space Grotesk"
    fontSize: 36px
    fontWeight: 700
    lineHeight: 42px
    letterSpacing: -0.5px
  display-lg-mobile:
    fontFamily: "Space Grotesk"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 34px
    letterSpacing: -0.25px
  headline-lg:
    fontFamily: "Space Grotesk"
    fontSize: 24px
    fontWeight: 600
    lineHeight: 30px
    letterSpacing: -0.25px
  headline-md:
    fontFamily: "Space Grotesk"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: -0.15px
  title-md:
    fontFamily: "Space Grotesk"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 22px
    letterSpacing: 0px
  body-lg:
    fontFamily: "Work Sans"
    fontSize: 15px
    fontWeight: 400
    lineHeight: 24px
    letterSpacing: 0px
  body-md:
    fontFamily: "Work Sans"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 21px
    letterSpacing: 0px
  body-sm:
    fontFamily: "Work Sans"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 18px
    letterSpacing: 0px
  label-lg:
    fontFamily: "Work Sans"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: 0.1px
  label-md:
    fontFamily: "Work Sans"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0.2px
  label-sm:
    fontFamily: "Work Sans"
    fontSize: 11px
    fontWeight: 500
    lineHeight: 14px
    letterSpacing: 0.3px
  mono-md:
    fontFamily: "Fira Code"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0px
```

## Layout & Spacing

Listflow uses a **Three-Zone Workspace** on desktop: a collapsible left thread rail (`240px`), a fluid central conversation stream (`max-w-3xl` content column) anchored by a persistent bottom composer, and a docked right-hand Side Ask drawer (`340px`) for off-record questions. A strict `4px` base unit (`8px` primary rhythm) governs all component padding and grid gaps.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 12px
  gutter-lg: 16px
  gutter-xl: 24px
  section: 32px
  page-margin: 24px
```

## Elevation & Depth

Hierarchy is expressed through **Tonal Layers** rather than heavy drop shadows. The workspace base uses `surface` (`#FAF8FF`), side rails and the Side Ask drawer sit on `surface-container-low` (`#F3F2FE`), and interactive cards (such as expandable list items and the bottom composer) lift cleanly onto `surface-container-lowest` (`#FFFFFF`) with subtle `1px` `outline-variant` hairlines only where interactive boundaries need definition.

## Shapes

**Layered Cards** define the shape language: `12px`–`16px` radii on primary containers, expandable list items, and the composer dock, paired with `8px` radii on buttons and `9999px` pill badges for model, effort, permission, and off-record status indicators.

```yaml
rounded:
  sm: 6px
  DEFAULT: 8px
  md: 12px
  lg: 16px
  xl: 20px
  full: 9999px
```

## Motion & Micro-interaction

Motion is crisp and functional. Expanding or collapsing a list item, toggling slider steps (`1–5`), and switching model/permission states respond within `120ms`. Side Ask drawer transitions decelerate smoothly over `220ms` without layout-thrashing animations.

```yaml
motion:
  state-change:
    duration: 120ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 220ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  surface-exit:
    duration: 160ms
    delay: 0ms
    timingFunction: cubic-bezier(0.3, 0, 1, 1)
```

## Voice & Content Strategy

- **Tone of voice:** Direct, structured, and helpful. Assistant responses never pad with conversational filler; they open with a one-line summary and immediately present the expandable list.
- **Capitalisation:** Sentence case for list items, prompts, and descriptions; concise title case for panel headers and model/permission labels.
- **Terminology:** Use "Side Ask" (with an "Off-record" indicator) for ephemeral questions that do not enter the main chat history. Use "Effort" and "Permissions" in the composer toolbar.
- **Numbers & scales:** Slider controls always display integer steps `1` through `5` in `Fira Code` monospace with `tabular-nums`.

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Accordion** → `@components/accordion.html` — `accordion-single`, `accordion-group`
- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Chip** → `@components/chip.html` — `chip-action`, `chip-input`, `chip-with-icon`
- **Input Field** → `@components/input-field.html` — `input-field-text`, `input-field-icon`
- **Slider** → `@components/slider.html` — `slider-continuous`, `slider-discrete`, `slider-range`
