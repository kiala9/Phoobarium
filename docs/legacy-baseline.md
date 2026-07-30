# Legacy Foobaka baseline

Captured on 2026-07-30. The source installation at `E:\foobaka` is a read-only
compatibility fixture for Foobaka Next.

## Host

- Executable: `E:\foobaka\foobar2000.exe`
- Product version: `2.25.10.0`
- Architecture: x64
- Size: 4,789,128 bytes
- SHA-256: `653CC120C146AAAE9E6DB9B6F19E5A1588407B8940BC1521F0CED739FF8924B0`

The legacy `foobaka.exe` launcher is x64 but does not create a visible main
window in the current installation. Its SHA-256 is
`C4BDCB10E6F85EF0BA690ECC9B9CD19675C30873811A090B7124914ACE082D6D`.

## Legacy GUI component mismatch

The UI stack below is x86 and cannot load into the current x64 host:

- `foo_ui_columns.dll`
- `foo_uie_panel_splitter.dll`
- `foo_uie_wsh_panel_mod_plus.dll`
- `foo_uie_eslyric.dll`

This is the compatibility failure Foobaka Next avoids by keeping only a small,
versioned SDK Bridge inside foobar2000.

The failed-state screenshot also shows foobar2000 v2.25.10 falling back to the
default empty playlist UI with a blank `Information` dialog. The upgraded
portable tree still stores `config.sqlite`, `configuration`, and the x86
`user-components` directory at the executable root, while new x64 components
belong under the active profile's `user-components-x64`. Foobaka Next therefore
detects both legacy-root and modern `profile` layouts instead of unconditionally
creating a blank profile.

## Preserved visual asset

- Source: `E:\foobaka\foobaka-BG\BG.png`
- Size: 1,439,719 bytes
- SHA-256: `5EF6F08821F6A1DBFD32CBA31A7697BA0BCB718321A00568D9666758D0405FEE`
- Copy: `public/assets/BG.png`
