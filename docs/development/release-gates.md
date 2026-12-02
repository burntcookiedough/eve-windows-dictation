# Release acceptance gates

Tiered acceptance gates for **beta**, **release candidate (RC)**, and **stable** Windows releases. Numerical thresholds stay frozen in the [frozen pass/fail limits](../architecture/eve-beta1-release-plan.md#frozen-beta-passfail-limits) and are enforced by [`scripts/sim_acceptance/score.py`](../../scripts/sim_acceptance/score.py); do not copy or loosen them here. Publication still requires owner approval and promotes verified 3-asset drafts through [`.github/workflows/release.yml`](../../.github/workflows/release.yml) ([release operations](agent-workflow.md#release-operations)).

## Beta

**Target:** at most 1 agent hour and 5 minutes of owner time. Minor bot review findings alone do not block a beta.

| Gate | Workflow or command | Pass rule |
| --- | --- | --- |
| Version consistency | `python scripts/version.py check --tag v<version>` | Zero version or CTranslate2 pin drift on the candidate commit. |
| Required CI | [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) | All required `trunk` checks green on the exact candidate head (`Trunk Integration Target`, `Version Consistency`, `App Test And Build`, `Server Tests`). |
| Packaged smoke | [`.github/workflows/simulated-acceptance.yml`](../../.github/workflows/simulated-acceptance.yml) (`--smoke`) | Runs packaged `Eve.exe` end-to-end on `close-quiet` (`Q01`) through fake-mic capture, F9 hotkey, transcription, Win32 editor insertion (exactly once matching final), clipboard restore, and History (`scripts/sim_acceptance/hosted.py`). On `pull_request` it runs only for harness/workflow changes against a pinned published build; for a beta candidate, dispatch on `trunk` against the retained lifecycle artifact (`smoke_only=true` for smoke, `smoke_only=false` for the 4-config matrix). |
| Installer upgrade and rollback | [`.github/workflows/installer-lifecycle-ci.yml`](../../.github/workflows/installer-lifecycle-ci.yml) (`retain_candidate=true`) | All phases pass on the exact candidate commit (clean install, upgrade and rollback from both pinned baselines `v0.8.2-alpha.5` and `v0.9.0-beta.3`, uninstall, and profile/cache/GPU-pack carry-over) and retain the verified 3-asset bundle + manifest. |
| Retained History | [`.github/workflows/retained-history-ci.yml`](../../.github/workflows/retained-history-ci.yml) | Seeded History, settings, profile, cache, and GPU-pack sentinels survive upgrade, relaunch, and rollback from both pinned baselines (`v0.8.2-alpha.5` and `v0.9.0-beta.3`) on the same retained candidate bytes. |
| Text-integrity replay | Multi-sentence replay on candidate commit + `server/tests/test_incremental_commit.py` | 0 dropped sentences and 0 doubled sentences. |
| Sim score vs previous beta | [`scripts/sim_acceptance/score.py`](../../scripts/sim_acceptance/score.py) | Compare every scored row against the previous published beta's report; any `PASS → FAIL` regression blocks publishing unless the owner signs it off. |
| Artifact integrity and size | [`scripts/release-artifacts.ps1`](../../scripts/release-artifacts.ps1), [release sizes](../releases/release-sizes.md) | The 3 assets (`Eve.Web.Setup.<ver>.exe`, `murmur-<ver>-x64.nsis.7z`, `SHA256SUMS.txt`) verify against provenance-bound `SHA256SUMS.txt`; download or unpacked growth above 5% is reviewed before publish. |

Note: While `trunk` remains on `0.9.0-beta.3`, the `v0.9.0-beta.3` leg exercises a same-version reinstall until `trunk`'s version is bumped.

## Release candidate (RC)

Requires every **Beta** gate, plus full simulation, GPU pack lifecycle, and real-world physical verification:

| Gate | Reference and tracking | Pass rule |
| --- | --- | --- |
| Full simulation matrix | [`.github/workflows/simulated-acceptance.yml`](../../.github/workflows/simulated-acceptance.yml) (`smoke_only=false`) | All 4 CPU configs (`far-quiet`, `far-moderate`, `close-moderate`, `close-quiet`) scored against the [frozen pass/fail limits](../architecture/eve-beta1-release-plan.md#frozen-beta-passfail-limits). |
| GPU pack lifecycle (G9) | [GPU lifecycle validation](gpu-pack-lifecycle-validation.md), [#210](https://github.com/burntcookiedough/eve-windows-dictation/issues/210) | All 7 checks pass (install, interrupt, corrupt, wrong-version, repair, remove, CPU fallback). |
| Laptop GPU latency | [Simulated acceptance README](../../scripts/sim_acceptance/README.md), [#206](https://github.com/burntcookiedough/eve-windows-dictation/issues/206) | Measured against the frozen GPU latency limits or covered by a recorded waiver. |
| Physical and real-world checks | [Microphone protocol](microphone-validation-protocol.md), [B4 gates](alpha-quality-gates.md), [#225](https://github.com/burntcookiedough/eve-windows-dictation/issues/225) | Physical mics, 10-app paste, external testers (CPU-only and non-NVIDIA), and 14-day daily use with zero lost or wrong-window insertions. |
| Windows accessibility | [#224](https://github.com/burntcookiedough/eve-windows-dictation/issues/224) | Zero Narrator or keyboard navigation blockers. |
| Installer visual evidence | [`.github/workflows/installer-visual.yml`](../../.github/workflows/installer-visual.yml), [#222](https://github.com/burntcookiedough/eve-windows-dictation/issues/222) | Installer screenshots verified on the RC build. |

## Stable

- **Zero FAIL:** every scored row against the [frozen pass/fail limits](../architecture/eve-beta1-release-plan.md#frozen-beta-passfail-limits) has 0 `FAIL`.
- **No unresolved OPEN:** every `OPEN` row is covered by physical evidence or explicitly signed off by the owner as N/A.
- **Unchanged RC bytes:** stable promotion publishes the exact verified RC installer and payload bytes unchanged through [`.github/workflows/release.yml`](../../.github/workflows/release.yml) (`publish_prerelease=false`, marked latest) ([#226](https://github.com/burntcookiedough/eve-windows-dictation/issues/226)).

## References

- [Frozen pass/fail limits](../architecture/eve-beta1-release-plan.md#frozen-beta-passfail-limits) — authoritative numerical bounds (unchanged).
- [Alpha quality gates and B4 runbook](alpha-quality-gates.md) — detailed G1–G10 physical gate definitions and verification procedures A–E referenced by RC and historical beta plans.
- [Release notes format](../releases/README.md) and [release sizes](../releases/release-sizes.md) — plain-language notes template and 5% size-growth review.
