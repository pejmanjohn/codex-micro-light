# Compatibility and troubleshooting

This skill currently targets macOS, the Codex desktop app, and the Work Louder Codex Micro. Keep the Codex Micro connected and assigned to a visible Agent key before invoking it.

The launcher prefers the signed runtime bundled with Work Louder Input and falls back to the installed Node.js runtime. The HID driver is discovered from either Work Louder Input or ChatGPT. If neither app contains a compatible driver, install or update Work Louder Input.

The implementation sends the private `v.oai.thstatus` RPC to one Agent slot or `v.oai.rgbcfg` to the device-global ambient ring over the Codex Micro's non-exclusive HID interface. It never flashes firmware or writes a keyboard layout. Because these are not public APIs, an Input, ChatGPT, or firmware update can require a compatibility update.

`snake` and `gradient` are spatial LED-strip effects. They render dark on an isolated Agent LED and are therefore available only with `--zone ambient`. Agent keys support `solid`, `breath`, `shallow-breath`, and `rainbow`.

Direct writes are visible on the physical device but not in the Codex Micro Settings preview. That preview reflects Codex's own logical task state rather than hardware readback.

If targeting cannot be resolved automatically:

1. Confirm the task is one of the six tasks selected by the Agent keys.
2. Use **Custom assignments** for automations. **Most recent chats** is available for interactive best-effort use. Pinned and Priority ordering cannot be reconstructed safely and fail closed.
3. Run `scripts/set-micro-light resolve --dry-run` from the skill directory.
4. Use `--slot 1` through `--slot 6` only after identifying the physical Agent key.

The background hold uses per-user temporary generation records so a newer command for the same task or physical slot supersedes an older one. If a best-effort mapping moves during the hold, the helper relinquishes. After the hold expires, it stops reasserting and lets the next Codex lighting update take control; it does not attempt to reconstruct Codex's complete six-key state.

Ambient commands use a separate device-global generation record, so ring and Agent-key holds can run concurrently. The supported ambient RPC requires a complete general-keys side as well as the ring side. The helper sends Codex's normal steady-state general-keys configuration (off), which preserves Agent LEDs because those use a separate RPC, but it can briefly replace Codex's four-second selected-key preview or an arbitrary key-light configuration made outside Codex. There is no lighting readback from which to reconstruct that prior state. The next normal Codex repaint regains control after the hold.
