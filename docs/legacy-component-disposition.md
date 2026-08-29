# Legacy component disposition

This document decides what Foobaka Next does with the read-only installation at
`E:\foobaka`. It is an evidence source, not a component feed.

## Disposition vocabulary

| Status | Meaning |
| --- | --- |
| **mainline replaced** | Foobaka Next or its managed, pinned foobar2000 backend already owns the capability. The legacy artifact is not copied. |
| **port concept** | Preserve a narrow behavior or data contract in new code, without carrying the old binary, configuration, or script implementation. |
| **defer on demand** | Not part of the current product baseline. Re-evaluate only after a concrete format, device, or workflow request, using a current compatible implementation. |
| **reject** | Deliberately outside the migration boundary because it is obsolete, unsafe, incompatible, or non-product state. |

These labels never authorize copying a DLL. **No DLL from `E:\foobaka\components`,
`user-components`, or `user-components-x64` is copied into the repository or the
managed backend.** `mainline replaced` means replaced by maintained mainline
code or by the pinned official backend installation. `defer on demand` means a
fresh compatibility and licensing review, not a later blind copy.

The legacy tree is architecture-mixed rather than uniformly 32-bit: the current
foobar executable and several components are x64, while some old packages keep
32-bit DLLs or helper hosts beside x64 companions. Configuration files also
outlive missing DLLs. Therefore neither a `.cfg` nor a directory name proves a
component is loadable or active; every binary remains outside the migration
boundary regardless of bitness.

## Equalizer preset evidence and contract

The legacy directory `E:\foobaka\foobaka-Equalizer Presets` currently contains
20 `.feq` files. A read-only inspection found exactly 18 integer lines in every
file and an observed aggregate range of `-20..20` dB. These observations agree
with the [official foobar2000 Equalizer / SuperEQ source](https://www.foobar2000.org/sources/foo_dsp_eq.zip):

- `equalizer.cpp` declares `N_BANDS=18`;
- `SavePreset` writes all 18 values, one integer plus CRLF per band;
- `LoadPreset` rejects a parsed value below `-20` or above `20`;
- the runtime representation is 18 `char` values and converts a file value with
  `bands[i] = 20 - value`.

Foobaka Next intentionally tightens the legacy loader's permissive `atoi`
behavior. Import accepts exactly 18 finite, integer-valued numbers in
`[-20, 20]`; malformed, fractional, non-finite, short, and extra-value files
fail closed. This avoids silently turning bad text into zero or ignoring data.

The independent implementation is
`src-tauri/src/equalizer_presets.rs`. It:

- enumerates only direct `.feq` files from a caller-supplied source directory;
- opens the source read-only and refuses a JSON target located inside that
  source tree;
- parses the entire batch before touching the destination;
- de-duplicates names case-insensitively;
- leaves an existing same-name/same-value preset and its timestamps unchanged;
- assigns deterministic `Name (2)`, `Name (3)`, ... suffixes for same-name,
  different-value presets, and finds an already imported value anywhere in that
  suffix family before allocating a new suffix;
- writes a validated JSON array through a same-directory temporary file and an
  atomic replacement (`ReplaceFileW` for an existing target on Windows).

The local JSON item model is:

```json
{
  "name": "Air",
  "bands": [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 2],
  "source": "E:\\foobaka\\foobaka-Equalizer Presets\\Air.feq",
  "createdAt": "2026-08-08T00:00:00Z",
  "updatedAt": "2026-08-08T00:00:00Z"
}
```

`source` is provenance only. The imported JSON is self-contained and playback
must not reopen the `.feq`. The 20 legacy presets are not bundled with Foobaka
Next, and importing never changes `E:\foobaka`.

## Shipped foobar2000 components

| Legacy item | Status | Disposition |
| --- | --- | --- |
| `components/foo_converter.dll` | **defer on demand** | No conversion workflow is in the current product boundary. |
| `components/foo_dsp_eq.dll` | **mainline replaced** | Use the pinned official managed backend component; port only `.feq` values into the local model above. |
| `components/foo_dsp_std.dll` | **mainline replaced** | Standard DSP ownership stays with the pinned managed backend. |
| `components/foo_fileops.dll` | **reject** | The React frontend receives no arbitrary file-operation capability; approved-root operations remain in Rust. |
| `components/foo_freedb2.dll` | **defer on demand** | Revisit only with an explicit audio-CD metadata workflow. |
| `components/foo_input_std.dll` | **mainline replaced** | Standard decoding comes from the pinned managed backend. |
| `components/foo_out_upnp.dll` | **mainline replaced** | The pinned 2.25.10 backend owns maintained UPnP/OpenHome behavior; the legacy binary is not migrated. |
| `components/foo_ui_std.dll` | **mainline replaced** | Product UI is React/Tauri; the foobar process is a hidden implementation detail. |
| `components/foo_unpack.dll` | **defer on demand** | Archive playback is not a current product contract. |

## Legacy user components

| Legacy item | Status | Disposition |
| --- | --- | --- |
| `user-components/foo_benchmark` | **reject** | Legacy decoder benchmarking is not runtime product behavior. |
| `user-components/foo_burninate` | **reject** | Optical-disc burning is outside the player boundary; the obsolete destructive component is retired. |
| `user-components/foo_cad_plus` | **mainline replaced** | Artwork extraction/cache and the visible shell are owned by Rust and React. External skin integrations are not migrated. |
| `user-components/foo_cuefixer` | **defer on demand** | Current CUE/subsong identity is read through the managed backend; editing or repair needs a separate request. |
| `user-components/foo_dsd_converter` | **defer on demand** | DSD conversion requires concrete media and output acceptance fixtures. |
| `user-components/foo_dsd_processor` | **defer on demand** | Same DSD gate; do not inherit old processing settings. |
| `user-components/foo_hdcd` | **defer on demand** | Revisit only for verified HDCD material and current x64 compatibility. |
| `user-components/foo_input_dvda` | **defer on demand** | DVD-Audio support is not in the baseline. |
| `user-components/foo_input_exe` | **reject** | Generic external-command decoding conflicts with the narrow process/security boundary. |
| `user-components/foo_input_ffmpeg` | **defer on demand** | Add only for a demonstrated format gap after comparing the managed backend's current decoder set. |
| `user-components/foo_input_monkey` | **mainline replaced** | Monkey's Audio decoding is covered by the maintained mainline decoder set; the old component is retired. |
| `user-components/foo_input_ncm` | **defer on demand** | Proprietary NCM handling needs a separate legal, compatibility, and fixture decision. |
| `user-components/foo_input_sacd` | **defer on demand** | SACD/DSD support requires a current x64 chain and real-device acceptance. |
| `user-components/foo_input_shorten` | **defer on demand** | Revisit only for a verified Shorten fixture. |
| `user-components/foo_input_tak` | **defer on demand** | Revisit only for a verified TAK gap. |
| `user-components/foo_input_zxtune` | **defer on demand** | Tracker/chiptune formats are not in the baseline. |
| `user-components/foo_midi` | **defer on demand** | MIDI synthesis, soundfonts, helper hosts, and their licenses need a separate design. |
| `user-components/foo_mpv` | **defer on demand** | Video playback is not part of the current music-player contract. |
| `user-components/foo_out_asio` | **defer on demand** | Add only against named hardware/driver fixtures and a current compatible build. |
| `user-components/foo_out_asio+dsd` | **defer on demand** | Same hardware gate, plus explicit native-DSD acceptance. |
| `user-components/foo_out_upnp` | **reject** | The duplicate legacy UPnP output is retired in favor of 2.25.10 mainline behavior. |
| `user-components/foo_playcount` | **reject** | **Playback statistics are not migrated.** Foobaka Next listening history starts from its own persisted events. |
| `user-components/foo_scheduler` | **reject** | Legacy scheduled automation is not imported into the desktop app. |
| `user-components/foo_ui_columns` | **reject** | The old native UI panel chain is deliberately retired; React owns presentation. |
| `user-components/foo_uie_eslyric` | **port concept** | **Keep EsLyric ideas only**: synchronized/plain lyric presentation and useful resolution behavior. Do not copy its DLL, configuration, `automation.js`, providers, caches, or search scripts. Foobaka Next's Rust lyric pipeline remains authoritative. |
| `user-components/foo_uie_panel_splitter` | **reject** | The old panel-splitter chain is retired; React layout is authoritative. |
| `user-components/foo_uie_wsh_panel_mod_plus` | **reject** | WSH panels and their executable scripts are retired rather than ported. |
| `user-components/foo_upnp` | **reject** | The old UPnP server/browser component is retired in favor of maintained mainline behavior and a future explicit network-product review. |
| `user-components/foo_whatsnew` | **reject** | The legacy component update channel does not govern Foobaka Next releases. |
| `user-components-x64/foo_foobaka_bridge` | **mainline replaced** | Build the versioned Bridge from current source. Never reuse the installed DLL as a release input. |

## Data, configuration, assets, and tools

| Legacy item | Status | Disposition |
| --- | --- | --- |
| `foobaka-Equalizer Presets/*.feq` | **port concept** | Explicit, read-only import into caller-selected local JSON; never bundled and never synchronized back. |
| `config.sqlite`, `configuration/`, `config.fb2k-dsp` | **reject** | Do not bulk-copy opaque settings or DSP state into the managed backend. Narrow importers need an explicit schema and tests. |
| `library/`, `library-v2.0/`, `index-data/`, `metadb.sqlite` | **mainline replaced** | Rust scanning and Foobaka Next SQLite own durable library truth; do not copy old databases. |
| `playlists-v2.0/` | **mainline replaced** | Existing one-time Bridge migration imports playlist order/identity through validated staging, not by copying files. |
| play counts and playback-history fields in any legacy store | **reject** | No playback-statistics migration, including `foo_playcount` state or values embedded in old databases. |
| `foobaka-lyric/` and EsLyric configuration/cache/scripts | **port concept** | Preserve only product ideas; no provider scripts, executable code, cache, or configuration migration. |
| `foobaka-BG/BG.png` | **mainline replaced** | The reviewed visual asset copy is already recorded in `docs/legacy-baseline.md`; the legacy directory remains read-only. |
| `foobaka-themes/`, `themes/`, `theme.fth` | **mainline replaced** | React/CSS owns the visual system; native themes and panel layouts are not imported. |
| `foobaka-FFmpeg64/`, `foobaka-MIDI/`, `mpv/`, `encoders/` | **defer on demand** | Re-evaluate per requested format/workflow; do not copy bundled executables, codecs, or helper DLLs. |
| `foobaka-tools/`, `tools/`, root `.bat` files | **reject** | Registry, IRQ, MMCSS, DPI, driver, and system-tuning scripts are not product migration inputs. |
| root runtime DLLs and helper executables | **reject** | The managed backend installer and app build provide their own verified runtime; legacy binaries are never redistributed. |

## Core API for mainline wiring

The module is deliberately independent of Tauri commands and the Bridge. The
mainline wiring layer can call:

- `parse_feq` / `parse_feq_file` for strict format validation;
- `load_preset_library` for validated local JSON;
- `save_preset_library_atomic` for an explicit caller-provided target;
- `import_legacy_feq_directory` for normal imports;
- `import_legacy_feq_directory_at` when migration orchestration supplies a
  deterministic RFC 3339 timestamp.

The importer itself never applies DSP settings or reaches into foobar2000. The
Phoobarium settings page can load one validated local preset into the built-in
Equalizer and submit its exact 18-band array through the typed, versioned
`audio.applySettings` Bridge transaction. The old installation is only a
read-only import source and is never a runtime dependency.

## Mainline and component evidence

- [foobar2000 Windows](https://www.foobar2000.org/windows) is the pinned stable
  version source for 2.25.10.
- The [official changelog](https://www.foobar2000.org/changelog) and
  [2.25 release notes](https://www.foobar2000.org/releasenotes-2.25) are the
  authority for mainline UPnP, network-library, decoder, output, and DSP
  replacements.
- [ASIO Output](https://www.foobar2000.org/components/view/foo_out_asio) and
  [Playback Statistics](https://www.foobar2000.org/components/view/foo_playcount)
  remain separate current component decisions; this pass installs neither and
  does not migrate old statistics.
