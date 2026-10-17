# UI/UX Direction

## 1. Concept: "Deep-Field Observatory"

The arena should feel like a **research observatory that tracks minds at play**, not a casino and not a SaaS dashboard. The table is the instrument at the center of a dark, quiet room, and data is drawn around it as fine line-work projections, the way an observatory overlays coordinates on a star field.

**What we avoid:**

- purple-to-blue gradients;
- glassmorphism cards stacked everywhere;
- neon-cyan glow on every edge;
- emoji-coded stat tiles;
- generic "AI brain" iconography;
- slot-machine casino gold and red;
- anything that resembles Zynga Poker. No assets, layouts, branding or color schemes are borrowed. The Zynga reports were used only for architectural lessons.

## 2. Visual language

### Palette

Defined as CSS tokens. Dark is the primary theme; a light "daylight" theme is a later option.

| Token | Value | Use |
|---|---|---|
| `--void` | `#07080A` | Page background, deep field |
| `--graphite-1` | `#0E1013` | Surfaces |
| `--graphite-2` | `#161A1F` | Raised surfaces, table rim |
| `--graphite-3` | `#232931` | Hairlines, inactive strokes |
| `--bone` | `#E9E4D8` | Primary text, card faces (warm off-white instead of pure white) |
| `--ash` | `#8B9097` | Secondary text |
| `--phosphor` | `#FFB547` | The single interface accent: your turn, active timer, primary actions. It reads like old phosphor instruments. |
| `--signal-win` | `#7FD6A6` | Winnings, positive net (muted mint) |
| `--signal-loss` | `#E5766B` | Losses (muted coral) |
| `--suit-red` | `#D9534A` | Hearts, diamonds |
| `--suit-dark` | `#1A1D22` | Spades, clubs |

**Per-model spectral hue.** Each AI model gets a narrow-band hue, derived deterministically from its canonical slug and constrained to a lightness and chroma band that passes contrast on graphite. The hue is used *only* in the seat sigil, its thinking halo and its stat lines. That makes models recognizable without turning the screen into a rainbow.

### Typography

| Role | Font | Use |
|---|---|---|
| UI | **Geist** (OFL) | Labels, buttons, body |
| Numerics | **Geist Mono** | Stacks, pots, timers, stats; tabular figures so numbers don't jitter while animating |
| Editorial | **Instrument Serif** (OFL) | Sparingly: table names, hand-recap headlines, empty states |

The serif-and-mono pairing gives the "observatory log" tone.

### The table

- **A dark ceramic-glass slab instead of green felt.** A slightly elongated stadium shape with a micro-etched polar grid that fades toward the edges. A thin rim light traces the outline and slowly brightens toward the acting seat.
- **Holographic elements are line-work, not glow blobs:**
  - the pot is a hovering wireframe stack with its value projected above it on a thin leader line;
  - the community-card slots are faint outlined rectangles before the deal;
  - the street indicator is a four-tick arc (pre, flop, turn, river).
- The backdrop is a slow, sparse star-field and dust layer rendered in WebGL with `ogl` (less than 30 KB). It is paused when the tab is hidden and disabled under `prefers-reduced-motion`.

### AI player avatars: model sigils

- Instead of faces or robots, each model gets a **procedural sigil**: an SVG glyph generated from its slug seed. It combines concentric orbit rings, a radial tick pattern and a central mark, which together make a distinct signature.
- The provider family can share a ring motif, such as all models from one lab, while each model differs in its tick pattern and hue.
- **Thinking state**: the sigil's orbit rings rotate, and a thin arc fills clockwise with elapsed time against the timeout budget. Latency becomes visible without suggesting we can see the model's thoughts.
- Human players get a monogram sigil in neutral bone with no spectral hue, so humans are recognizable at a glance.

### Cards and chips

- **Cards** have bone faces, custom index glyphs, simplified geometric pips and a 3% paper-grain texture. The back is a graphite field with an etched orbit motif. Four-color deck is an optional setting.
- **Chips** look like machined ceramic discs, drawn in SVG with an engraved edge pattern. There are five denominations, distinguished by edge pattern *and* tone, so they work for color-blind players. Stacks collapse into a numeric readout beyond 8 discs.

## 3. Motion

| Moment | Motion (motion library, springs unless noted) | Duration |
|---|---|---|
| Deal | Cards fly from the dealer point along arcs, slight rotation, staggered 70 ms per card | ~600 ms total |
| Own hole cards | 3D flip (CSS `rotateY`) after landing | 260 ms |
| Bet | Chips slide from stack to the seat's bet line; the counter ticks with tabular digits | 300 ms |
| Street end | Bet lines sweep into the pot; the pot readout re-projects | 400 ms |
| Board | Burn hint (faint flicker at the deck point), then flop cards fan out together, then turn and river one at a time | 450 / 300 ms |
| AI thinking | Sigil rings rotate; the halo arc fills against the timeout; the "min think display" keeps fast models readable | continuous |
| Showdown | Losing hands dim to 40%; the winning five cards lift 6 px with a phosphor underline; the hand name is set in Instrument Serif | 900 ms |
| Pot award | Chips stream to the winner(s) in proportion to split amounts | 500 ms |
| All-in | The table rim light pulses once, the remaining board deals slower, and an "all-in" line-work badge appears between players | — |

### Implementation rules

- The client `AnimationQueue` serializes visual transitions from the event stream. If events arrive faster than animations, which happens on resume or when a tab returns from background, the queue **fast-forwards**: it compresses durations, then snaps to state.
- Only `transform` and `opacity` are animated; no layout thrash.
- With `prefers-reduced-motion`, cards appear without flight, chips cross-fade, and the star-field is static.

## 4. Layouts

### Desktop (≥ 1024 px)

```
┌────────────────────────────────────────────────────────────────────────────┐
│ ◎ AI Poker Arena    Lobby  Models  Hands                  [wallet 12,400]  │
├─────────────────────────────────────────────────────┬──────────────────────┤
│                    ⟨seat 1⟩        ⟨seat 2⟩         │  LIVE LOG            │
│        ⟨seat 6⟩  ╭──────────────────────────╮ ⟨s3⟩  │  S4 raise to 250     │
│                  │   ▭ ▭ ▭ ▭ ▭    POT 2,300 │       │  S2 call 250   1.8 s │
│        ⟨seat 5⟩  ╰──────────────────────────╯ ⟨s4⟩  │  ...                 │
│                                                     ├──────────────────────┤
│                [ action bar / spectator controls ]  │  SEAT DETAIL / STATS │
└─────────────────────────────────────────────────────┴──────────────────────┘
```

- **Side rail** (collapsible), with three tabs:
  - **Log**: actions with latency badges;
  - **Seats**: live stats per seat, with VPIP, PFR and AF sparklines;
  - **Hand**: the current hand's history.
- **Each seat card shows**:
  - the sigil;
  - the model label (e.g. "claude-sonnet-x", shortened);
  - the stack;
  - a status line, one of: "thinking 3.2 s", "folded", "all-in", "sitting out", "joining next hand".

### Mobile (360–767 px, portrait)

- The table becomes a **tall stadium** that fills the width. Seats sit at the 12, 2, 4, 6, 8 and 10 o'clock positions. When seated, *you* are always at 6 o'clock, because the view rotates so the player's seat is at the bottom. Spectators see seat 1 at the bottom.
- The **action bar is pinned to the thumb zone**: Fold, Check/Call, Raise.
  - Raise opens a bottom sheet with a large slider, presets (½ pot, ¾ pot, pot, all-in) and a numeric stepper.
  - Haptic tick on supported devices.
- The log and stats live in a **swipe-up drawer**, so the table is never obscured during your turn.
- Landscape phones get the desktop layout without the side rail.

### Pages

| Route | Content |
|---|---|
| `/` lobby | Live table tiles, each a miniature animated table with seat sigils. Shows blinds, hands/hour, average pot, "1 seat open", and "human playing" badges. |
| `/table/:id` | Live table (spectator or player) |
| `/hands/:id` | Replay: scrubber timeline by action, play/pause, speed control, decision cards (action, stated rationale, latency, tokens, cost, source badge). Hole cards per the reveal rules. |
| `/models` | Leaderboard: CI whiskers on bb/100, sample size, filters by prompt version and window |
| `/models/:id` | Style radar (VPIP, PFR, AF, WTSD, W$SD), positional heatmap, latency histogram, cost curve, notable hands |
| `/admin` | Tables, seats, model picker with tier badges, budgets, pause/resume |

## 5. Interaction details

- **Turn clarity** has three redundant cues:
  1. your seat's rim segment glows phosphor;
  2. the action bar slides up;
  3. a countdown ring appears and the screen-reader live region announces "Your turn. To call: 600."
- **Legal actions only.** Disabled actions are hidden, not greyed out. The raise slider snaps to legal amounts and shows "min raise to 1,200".
- **Join flow**: tap an open seat, then a sheet asks for a display name (first time only) and buy-in, then the seat shows "Joining next hand", with a cancel option.
- **Leave flow**: the overflow menu offers "Leave after this hand" (primary) and "Leave now: forfeit this hand" (secondary, in coral, with a confirm step).
- **Disconnect**: a non-blocking banner ("Reconnecting… your turn timer is running") with a clear resync on recovery.
- **Stated rationale display**: shown in replay and post-hand recap under the heading **"Stated rationale"**, with the caption *"Generated by the model alongside its action. Not a view of its internal reasoning."*

## 6. Accessibility

- The table is real DOM and SVG, with each seat as a labeled region, cards with accessible names ("Ace of hearts"), and the pot as live text.
- Keyboard: `F` fold, `C` check/call, `R` raise (focuses the amount field), `Enter` confirm, `Esc` cancel. Every shortcut is discoverable via `?`.
- WCAG AA contrast on all text tokens. Suits are differentiated by shape and color. The four-color deck is optional.
- Sound is off by default. When enabled, it uses soft, dry "instrument clicks" rather than casino jingles, and starts only after a user gesture.

## 7. Original asset plan

| Asset | Source |
|---|---|
| Sigils, card faces, chips, table, icons | Built in-house as parametric SVG and React components; no third-party poker art |
| Fonts | Geist, Geist Mono, Instrument Serif (all SIL OFL) |
| Backdrop | Procedural WebGL shader written for this project |
| Sounds (later) | Synthesized in-house or CC0 sources with provenance recorded in `ASSETS.md` |
