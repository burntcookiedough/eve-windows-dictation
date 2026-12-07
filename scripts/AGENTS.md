# Scripts guide

[Root guidance](../AGENTS.md) applies here. `scripts/` holds Windows packaging and release checks, simulated acceptance, version checks, and Git hooks.

## Invariants

- Treat candidate and baseline pins as evidence inputs. Verify manifests and file digests, and tie reported results to the tested build.
- Use public-corpus or synthetic fixtures and isolated scratch profiles. Run local script tests with desktop actions stubbed. Hosted Windows CI owns installer, lifecycle, and desktop execution.
- Follow the root release boundaries before running packaging or release tooling.
- `check_file_sizes.py` caps source files at 800 lines and test files (including test fixtures) at 1,200. Files listed in `file-size-baseline.json` keep their recorded cap, which only goes down: after shrinking one, run `python scripts/check_file_sizes.py --update`. CI runs it in `Version Consistency`; its tests are in `server/tests/test_check_file_sizes.py`.

## How to verify

Run the relevant command from the repo root in Windows PowerShell.

```powershell
python scripts/version.py check
python scripts/check_file_sizes.py
uv run --no-project --python 3.11 --with-requirements scripts/sim_acceptance/requirements.txt python -m unittest scripts.sim_acceptance.test_prepare_corpus scripts.sim_acceptance.test_score
uv run --project server pytest server/tests/test_retained_history_ci.py::test_real_retained_sentinel_initializer_and_verifier
```

For the retained History test, prepare the environment using the [server setup command](../server/AGENTS.md#how-to-verify) first.

## Known pitfalls

- Writing retained History sentinels can be mistaken for verification. Assert profile, cache, and GPU-pack sentinels after upgrade, relaunch, and rollback before claiming coverage ([test_real_history_sequence_never_passes_failed_observation](../server/tests/test_retained_history_ci.py)).
- A same-version lifecycle run can be called an upgrade. Compare the baseline and candidate versions and label matching versions as a reinstall (no test yet).
- Dead baseline branches can imply unsupported install paths. Require manifests for pinned baselines and drop checks for paths the installer never uses ([test_download_verified_baseline_enforces_pins_and_checksums](../server/tests/test_installer_lifecycle_sequence.py)).
- A helper can work in one harness and be undefined when the other runs standalone. Put shared sentinel checks in the script both harnesses dot-source ([test_real_retained_sentinel_initializer_and_verifier](../server/tests/test_retained_history_ci.py)).
