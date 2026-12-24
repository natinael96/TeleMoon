# TeleMoon — Design Principles

The single source of truth for how TeleMoon looks and feels. Every page and every
new component is checked against this file before it ships. Tokens live in
`web/src/styles.css` `:root` and are referenced here by name.

## 1. The scene: quiet night sky or warm creamy day

- **Dark Mode (Blue-Black — Default)**: The app is a dark indigo sky (`--ink` #0E1220) with faint stars. Content never floats on the sky directly — it lives in **boxes**. The sky is scenery, not surface.
- **Light Mode (Simple Creamy Look)**: A warm, minimalist cream parchment canvas (`--ink` #FAF7F2, `--ink-2` #F0EAE1) with subtle warm ambient glow. Crisp white boxes float gently on the cream.

## 2. Everything is a box

One container idiom everywhere: `--panel` (or `--panel-2`) background,
1px `--line` border, radius 12–18px. Auth is a box. A channel you can pick is a
box. A file is a box. A preview is a box. If a new feature needs a surface, it
gets this box — not a new style.

- Hover: border brightens to `--line-strong` / `--moon-deep`. No lifts, no shadows
  except overlays (upload panel, modal).
- Boxes align to a grid with 12–16px gaps. Padding steps: 8 / 12 / 16 / 24 / 32.

## 3. One accent, spent carefully

- **Moon gold (`--moon`)** = the one primary action per screen (`.btn-moon`),
  the brand crescent, folder icons, and signature moments (MoonProgress).
  - Dark Mode: pale moonlight gold (`#F0D9A8`, hover `#C9A96A`).
  - Light Mode: warm honey amber / caramel gold (`#C48722`, hover `#966310`).
  If two things on a screen are gold-filled, one of them is wrong.
- **Sky blue (`--sky`)** = links only (`#8FB4FF` dark, `#1D64D8` light).
- Everything else: `--text` on panels, `--muted` for secondary, `--danger` only
  for destructive/error.

## 4. Type

- **Space Grotesk** for UI: names, buttons, headings. Headings 1.4–1.6rem,
  weight 700, tight letter-spacing (−0.02em). Body 0.9–0.95rem.
- **JetBrains Mono** for data: sizes, dates, ids, `@handles`, error details.
  Always 0.78–0.85rem, usually `--muted`.
- Never more than two sizes of heading on a screen.

## 5. Motion

- Transitions ≤ 150ms, opacity / color / border only. Nothing moves position.
- `prefers-reduced-motion` kills everything.
- The **MoonProgress waxing moon** is the only playful element in the app.
  It stays. Nothing else animates for fun.

## 6. States

- **Loading / empty**: centered, `--muted`, one quiet line ("Reading the sky…",
  "This folder is empty…"). No spinners.
- **Errors**: `--danger` text *inside the box they belong to*, never a browser
  alert for flow errors. Plain language, say what to do next.
- **Focus**: 2px `--moon` outline, always visible for keyboard users.

## 7. Words

Short, warm, lowercase-calm. "Enter", "Link storage", "stored ✓". No jargon on
screen (no "MTProto", no "session string") — jargon goes in tooltips or docs.
The moon/night metaphor is used sparingly, in microcopy only.

## 8. Per-page checklists

**Enter (Auth)** — one box, centered. Crescent + wordmark, one-line promise,
`@handle` + password, one gold button. Signing up is a clearly labelled second
choice ("Sign up"), never something that happens by mistyping a name. The
sign-up form says it is step 1 of 2; connecting Telegram is step 2.

**Link storage (Connect)** — one hero box: three short steps and one gold
"Connect Telegram" button that opens the bot. Pasting a link or id is an extra
for the server's admins, below and not gold. With a user session instead of a
bot, the paste-a-link input is the hero. Below it, the user's channels/groups as a grid of simple
boxes (title, `@name` or "private", channel/group tag); the current one is
gold-bordered. Guidance (bot mode, offline) replaces the grid as a quiet box,
never a wall of text.

**Drive** — sticky topbar (brand, search pill, New folder, gold Upload,
avatar, which opens the account window). Under it the places (Home, Shared with
me, Trash) as quiet tabs, then breadcrumbs. Right click (long press on a phone) on a card opens a menu with everything its
buttons do, in words; on empty space it offers New folder and Upload. Actions someone may not use are not shown on cards. Content is a responsive grid of file/folder
boxes: icon, name (one line, ellipsis), mono meta line, actions appear on
hover/focus. Statusbar pinned bottom: connection dot, channel name, storage
link. Uploads panel bottom-right with MoonProgress rows.
