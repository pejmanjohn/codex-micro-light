---
name: setmicrolight
description: Flash or set an arbitrary color on the Codex Micro Agent key assigned to the current task or on the outer ambient ring. Use when a user or automation says to set, blink, pulse, or clear a Micro light, including phrases such as "/setmicrolight green", or when a workflow should signal that criteria were met.
---

# Set Micro Light

Signal a result on the Agent key for the task running this skill. Keep every other Agent key under Codex's normal control. Target the device-global outer ring only when the user explicitly asks for the ambient ring.

## Run the command

Treat the directory containing this file as `SKILL_DIR`. For a normal notification, run:

```bash
"$SKILL_DIR/scripts/set-micro-light" flash --color green --hold-seconds 30
```

The command reads `CODEX_THREAD_ID`, finds this task in the current Codex Micro Agent-key layout, writes only that one LED, and briefly reasserts the color in a detached helper so the task-completion repaint does not immediately erase it. `--hold-seconds` is the reassert window, not an exact visibility timer: after it expires, the last color can remain until Codex's next normal repaint.

Use these variations only when requested:

```bash
# Any six-digit RGB color and a solid effect
"$SKILL_DIR/scripts/set-micro-light" flash --color '#A855F7' --effect solid

# One write without a background hold
"$SKILL_DIR/scripts/set-micro-light" set --color blue

# Stop an active hold and turn this task's key off
"$SKILL_DIR/scripts/set-micro-light" clear

# Preview task-to-slot resolution without touching hardware
"$SKILL_DIR/scripts/set-micro-light" resolve --dry-run

# Preview a complete notification without touching hardware
"$SKILL_DIR/scripts/set-micro-light" flash --color purple --hold-seconds 20 --dry-run

# Animate the outer ambient ring instead of an Agent key
"$SKILL_DIR/scripts/set-micro-light" flash --zone ambient --color green --effect snake --hold-seconds 30

# Stop an ambient hold and turn the outer ring off
"$SKILL_DIR/scripts/set-micro-light" clear --zone ambient
```

Named colors are `green`, `blue`, `red`, `orange`, `yellow`, `purple`, `pink`, `cyan`, and `white`. Agent-key effects are `solid`, `breath`, `shallow-breath`, and `rainbow`. Ambient-ring effects also include the spatial `snake` and `gradient` effects. Default Agent-key notifications to green, `breath`, and a 30-second hold; default ambient notifications to green, `snake`, and a 30-second hold.

## Use in workflows

Evaluate the workflow's condition first. If it is true, run the light command as the final side effect before replying. If it is false or the check failed, do not change the light. Never put email bodies, message text, credentials, or other source data in command arguments; only pass the chosen color and display options.

Examples of valid instructions:

- "When a VIP email arrives, use `$setmicrolight` to flash this task green."
- "If the build fails, set this task's Micro light to red."
- "Clear this task's custom Micro light."
- "When every check passes, run a green snake around the Codex Micro ambient ring."

Codex desktop invokes skills with `$setmicrolight` or by natural-language matching. A literal custom `/setmicrolight` slash command is not currently an extensible desktop surface; interpret that phrase as a request to use this skill.

## Handle targeting errors

Do not guess a slot. If the command says the current task is not assigned to one of the six Agent keys, explain that the task must appear in the selected Agent-key source or be given a Custom assignment. An explicit `--slot 1` through `--slot 6` is allowed only when the user identifies the physical key.

The ambient ring is device-global and does not resolve a task or slot. Use `--zone ambient` only when the user explicitly identifies the outer ring. Do not combine it with `--slot`, `--thread-id`, or `resolve`.

Require Custom assignments for durable automations, and verify `resolve --dry-run` reports `source: "custom"` plus the expected slot. Most recent is available for interactive use and relinquishes if the task moves during a hold. Pinned and Priority modes fail closed because their physical ordering cannot be reconstructed safely.

This is an experimental private-protocol integration. It does not modify firmware or the keymap. Codex may reclaim an Agent LED or the ambient ring after the hold ends, reconnects, or its lighting state changes. Read [references/compatibility.md](references/compatibility.md) only when setup or hardware troubleshooting is needed.
