# Claude Code / Clawd mascot discovery

## Identity and naming

Claude Code is Anthropic’s agentic coding product: it reads a codebase, edits files, runs commands, searches, and verifies results across terminal, IDE, desktop, and browser surfaces. Anthropic’s documentation describes its operating loop as gathering context, taking action, and verifying results.

The small pixel mascot associated with Claude Code is called **Clawd** in the Claude Code ecosystem. Although the user described it as an “octopus,” the strongest available evidence calls it a crab/crustacean and uses the crab emoji. Its wide shell, side appendages, and short lower legs also read more like a friendly abstract crab than a literal eight-tentacled octopus. For the rebuild, “octopus” should be treated as the user’s informal name for the character, not a direction to replace Clawd with anatomically realistic tentacles.

Evidence:

- **Official product evidence, high confidence:** [Claude Code overview](https://code.claude.com/docs/en/overview) defines the product and its supported surfaces.
- **Official product evidence, high confidence:** [How Claude Code works](https://code.claude.com/docs/en/how-claude-code-works) defines the gather-context → act → verify loop and the importance of tool use.
- **Official repository context, medium confidence:** [anthropics/claude-code issue #8536](https://github.com/anthropics/claude-code/issues/8536) records the name “Clawd,” a crab emoji, and a linked social introduction. This is a community-authored issue hosted in Anthropic’s official repository, not formal brand documentation.
- **Brand-operated storefront evidence, medium confidence:** [Claude Code’s Sticker Mule listing for “Clawd”](https://www.stickermule.com/claudecode/item/19156131) presents the mascot under a Claude Code seller profile. It is useful visual evidence but is not an Anthropic brand-guideline page.

## Audience and use context

Claude Code serves developers delegating work that may take many tool calls and several iterations. A desktop pet derived from Clawd should function as a peripheral status signal rather than a decorative illustration: recognizable at a glance, calm during long-running work, and emotionally clear when Claude needs input, encounters a failure, enters review, or finishes.

The most faithful state model follows Claude Code’s documented agentic loop rather than pretending to know a numeric completion percentage:

- gathering context: reading, searching, inspecting
- taking action: editing, invoking tools, running commands
- verifying: testing, reviewing, checking results
- waiting: requesting permission or user input
- failed: blocked or unsuccessful
- complete/review: work finished and ready for the user

This workflow mapping is **inferred mascot guidance** from official product behavior, not an official animation specification.

## Visual system and exact mascot cues

### Strongly evidenced cues

- **Pixel-native construction:** hard square steps, no antialiasing-dependent detail, and a deliberately retro terminal/game feel.
- **Warm terracotta-orange body:** the mascot is repeatedly shown as an orange/terracotta figure. A reverse-engineered community reference reports `rgb(215,119,87)` / `#D77757`; treat that exact value as a useful starting estimate, not a formally published Anthropic token.
- **Broad, low shell silhouette:** the body is wider than it is tall, with stepped shoulders and small side projections.
- **Minimal face:** two small square or rectangular eyes placed symmetrically in the upper half of the body. Facial changes should be made with a few pixels.
- **Short blocky appendages:** compact side arms/claws and four stubby lower legs/feet create the recognizable Clawd outline. They should remain connected to the body.
- **Compact symmetry:** neutral poses are nearly bilateral, giving the character a stable, friendly, toy-like read.

### Treatment decisions for CC-Pet

These are **inferences for animation production**, not official brand rules:

- Use a restrained four-color core: terracotta shell, one darker terracotta shadow, a very dark navy/brown outline and pupils, and warm cream eye whites/highlights.
- Keep outlines one consistent pixel weight at source scale. Avoid smooth vector curves, gradients, glossy 3D rendering, fur, suction-cup detail, or realistic seafood anatomy.
- Preserve the shell/body as the dominant mass in every state. Eyes and attached limbs may move, but the silhouette should never become a humanoid figure.
- A white contour seen on physical sticker imagery may be a die-cut sticker border; do not assume it belongs inside the sprite artwork.
- Do not introduce the Claude starburst logo, the word “Claude,” terminal text, readable code, or UI panels into the mascot.

## Personality

Clawd should feel:

- capable and focused rather than frantic
- friendly, compact, and slightly playful
- persistent during repetitive tool work
- visibly attentive when waiting for the user
- disappointed but recoverable on failure
- quietly satisfied on completion

The character’s charm comes from economical pixel acting: eye shape, shell squash, leg cadence, and claw position. Large props, floating symbols, or exaggerated effects would weaken both the terminal-native identity and tiny-size readability.

## Translation into tiny animated states

All states should retain the same shell dimensions, eye spacing, palette, outline weight, and connected appendage layout. Each loop should communicate through pose and cadence rather than detached icons.

- **Idle:** subtle two-step breathing/shell bob, one occasional blink, feet planted.
- **Gathering context / thinking:** eyes shift or narrow with a slight forward lean; claws stay close to the shell as if concentrating.
- **Reading/searching:** alternate a restrained left/right eye lead and small upper-body tilt. Do not add books, documents, magnifiers, or floating code.
- **Editing/tool use / working:** faster eye cadence and alternating attached claw movement near the front of the body; keep it distinct from literal locomotion.
- **Running command:** firmer planted stance with a rhythmic shell pulse or claw tap; no terminal panel, speed lines, smoke, or sparks.
- **Directional movement:** side-facing shell with alternating short leg steps. Maintain the wide body and avoid changing it into a walking humanoid.
- **Waiting for permission/input:** open, expectant eyes; one claw slightly raised toward the viewer; loop should pause naturally at the asking pose.
- **Failed:** lower shell posture, inward claws, softened or downcast eyes. If tears are used, they must touch the face/body and remain chunky opaque pixels.
- **Reviewing:** narrowed attentive eyes, small head/shell tilt, claws gathered near the chest. No paper, magnifier, punctuation, or detached check mark.
- **Complete:** upright restored posture, pleased/squinting eyes, hands/claws touching or overlapping the front of the shell. Completion should read from expression and posture, not a floating check icon.
- **Look directions:** keep the feet/lower shell anchored; eyes lead, then the upper shell and nearest claw follow slightly. Screen-left and screen-right must be visually opposed, with consistent incremental movement across the 16-direction loop.

For “various progress states,” use these discrete semantic phases. Do not encode arbitrary percentages into the mascot because Claude Code does not expose a reliable total-work denominator.

## Avoidances

- Do not convert Clawd into a literal round octopus with eight flowing tentacles.
- Do not copy the Claude/Anthropic logo, readable names, slogans, terminal UI, screenshots, or code.
- Do not use realistic crab anatomy, claws large enough to dominate the face, glossy 3D materials, gradients, or soft antialiasing.
- Do not add detached checkmarks, question marks, stars, hearts, books, magnifiers, smoke clouds, progress bars, or percentage numerals.
- Do not let hands, completion cues, tears, or effects float apart from the shell.
- Do not change body color by state; use pose and expression so identity remains stable.
- Do not infer that the mascot’s precise orange, outline color, or state props are formally standardized when the public evidence is incomplete.

## Evidence and confidence summary

| Finding | Confidence | Basis |
|---|---:|---|
| Canonical product name is Claude Code | High | Official Claude Code documentation |
| Product loop is context gathering, action, and verification | High | Official “How Claude Code works” documentation |
| Mascot name is Clawd | Medium-high | Repeated on the official repository and Claude Code storefront |
| Mascot is intended as a crab/crustacean rather than a literal octopus | Medium-high | Name pun, crab emoji, and visible shell/leg silhouette |
| Pixel-art, broad body, minimal eyes, short blocky legs | High | Consistent visual evidence from image search and storefront imagery |
| Terracotta/orange is the primary historical color | Medium-high | Storefront imagery and official-repository reports |
| Exact shell color is approximately `#D77757` | Medium | Community reverse-engineering; not an official published token |
| Proposed state poses and four-color sprite palette | Inference | Tiny-sprite production guidance based on the product loop and visible mascot |

## Generation handoff

- brand_name=Claude Code
- brand_brief=Claude Code is an agentic coding tool whose Clawd mascot uses warm terracotta pixel art, chunky crustacean geometry, and a friendly focused personality suited to context gathering, tool use, verification, waiting, failure, and completion.
- avatar_seed=A compact terracotta pixel-crustacean coder with square eyes, a wide shell body, attached side claws, and four anchored legs.
- avoid=logos or readable text, literal octopus anatomy, realistic seafood detail, detached effects, floating completion icons, progress bars or percentages, gradients, palette drift
- brand_sources=https://code.claude.com/docs/en/overview, https://code.claude.com/docs/en/how-claude-code-works, https://github.com/anthropics/claude-code/issues/8536, https://www.stickermule.com/claudecode/item/19156131
