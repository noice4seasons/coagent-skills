"""Development entry point. The installer ships the shared reader as this standalone command."""
from pathlib import Path
import runpy

if __name__ == "__main__":
    runpy.run_path(str(Path(__file__).resolve().parents[2] / "bridge/dist/table-check.py"), run_name="__main__")
