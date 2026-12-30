import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "looper" / "src"))  # the Looper runner (needs goaly-looper to import)


import pytest  # noqa: E402


@pytest.fixture(autouse=True)
def _fake_service_workers_may_run_unregistered_configs(monkeypatch):
    """The test suite runs short configs on a FAKE service. The real workers refuse `registered_plan=false` (see gates.worker_problems);
    only this fixture, never a config file or command line, lets a test through."""
    try:
        from overhear_looper import gates
    except Exception:  # noqa: BLE001 - the first experiment's tests may run without the Looper SDK
        yield
        return
    monkeypatch.setattr(gates, "UNREGISTERED_WORKERS_OK", True)
    yield
