"""Run notebook cells 0..N in ONE python process with a shared namespace.

Usage: python3 pythonRunner.py <cells.json> <results.json>
  cells.json:   [{"source": "..."}, ...]   (read from argv[1])
  results.json: {"results": [...]}         (written to argv[2])

One result per input cell, in order:
  {"stdout", "stderr", "exitCode", "images": [{"data", "mime"}], "skipped"}

This is the one-shot driver for runs with no notebook session (a
single code block, or a run-all with no notebook context). The
per-cell Jupyter-like semantics live in cellExec.py, shared with
pythonSession.py (the persistent per-notebook process) — the two
drivers differ only in transport, never in what a cell means.

A cell that raises stops the run: later cells are marked skipped.
The runner prints nothing; all output goes to results.json.
"""

import json
import os
import sys

from cellExec import CellRunner


def main():
    cells_path, results_path = sys.argv[1], sys.argv[2]
    with open(cells_path, 'r', encoding='utf-8') as f:
        cells = json.load(f)
    workdir = os.getcwd()

    runner = CellRunner(workdir)
    results = []
    stopped = False
    for i, cell in enumerate(cells):
        if stopped:
            results.append({'stdout': '', 'stderr': '', 'exitCode': None,
                            'images': [], 'skipped': True})
            continue
        src = cell.get('source', '') if isinstance(cell, dict) else str(cell)
        result = runner.run(src, f'<cell {i}>', cell_index=i)
        result['skipped'] = False
        results.append(result)
        if result['exitCode'] != 0:
            stopped = True

    with open(results_path, 'w', encoding='utf-8') as f:
        json.dump({'results': results}, f)


if __name__ == '__main__':
    main()
