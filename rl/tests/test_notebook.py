"""The committed notebook is valid, clean, current and consistent with the pinned requirements."""

import ast
import re
from pathlib import Path

import nbformat

RL = Path(__file__).resolve().parents[1]
NB = RL / "notebooks" / "overhear_rl_colab.ipynb"


def load():
    return nbformat.read(NB, as_version=4)


def test_valid_nbformat_4_with_no_outputs():
    nb = load()
    nbformat.validate(nb)
    assert nb.nbformat == 4
    for c in nb.cells:
        if c.cell_type == "code":
            assert c.outputs == [] and c.execution_count is None


def test_code_cells_parse_and_have_the_expected_order():
    nb = load()
    code = [c.source for c in nb.cells if c.cell_type == "code"]
    for src in code:
        ast.parse(src)
    assert "nvidia-smi" in code[0] and "pip" in code[0]
    assert "drive.mount" in code[1]
    assert "overhear_rl" in code[2]
    assert re.search(r'^STAGE = "smoke"', code[3], re.M)
    assert "run_stage(cfg)" in code[4]
    assert "package_results" in code[5] and "RESULTS ZIP" in code[5]


def test_notebook_is_up_to_date_with_its_generator():
    import importlib.util

    spec = importlib.util.spec_from_file_location("build_notebook", RL / "notebooks" / "build_notebook.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert NB.read_text() == nbformat.writes(mod.build()) + "\n", "run: python rl/notebooks/build_notebook.py"


def test_install_cell_pins_match_the_requirements_files():
    src = [c.source for c in load().cells if c.cell_type == "code"][0]
    for name in ("requirements-colab.txt", "requirements-vllm.txt"):
        for line in (RL / name).read_text().splitlines():
            if line.strip() and not line.startswith("#"):
                assert repr(line.strip()) in src, f"{line} missing from the install cell"


def test_stage_switch_offers_every_stage():
    from overhear_rl.config import STAGES

    cell = [c.source for c in load().cells if c.cell_type == "code"][3]
    for s in STAGES:
        assert f'"{s}"' in cell


def test_no_em_or_en_dashes_anywhere_in_rl():
    bad = []
    for p in RL.rglob("*"):
        if p.is_file() and p.suffix in {".py", ".md", ".ipynb", ".txt", ".toml", ".jsonl", ".sha256"} and ".egg-info" not in str(p) and "__pycache__" not in str(p):
            text = p.read_text(encoding="utf-8")
            if "\u2014" in text or "\u2013" in text:
                bad.append(str(p.relative_to(RL)))
    assert not bad, bad
