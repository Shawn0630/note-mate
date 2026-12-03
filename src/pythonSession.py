"""Persistent per-notebook Python session (the Jupyter model).

One long-lived process per notebook, speaking JSON lines over stdio:

  in:  {"id": 1, "code": "x = 5\\n"}            (one line per cell run)
  out: {"id": 1, "stdout": "", "stderr": "", "exitCode": 0, "images": []}

All cells share one `__main__` namespace, so a later cell sees the
variables an earlier one defined — ad-hoc single-cell runs keep
context, no Run All required. The per-cell semantics (last-expression
display, matplotlib show/harvest, PNG attribution) are exactly the
one-shot runner's: both go through cellExec.CellRunner.

The process prints nothing to stdout except reply lines. A cell that
raises is reported as exitCode 1 with the traceback in stderr — it
never kills the session. stdin EOF (the server went away) ends the
process. A reply is written and flushed per request; the server
matches replies by id.
"""

import json
import os
import sys

from cellExec import CellRunner


def main():
    workdir = os.getcwd()
    runner = CellRunner(workdir)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        code = req.get('code', '') if isinstance(req, dict) else ''
        if not isinstance(code, str):
            code = str(code)
        try:
            result = runner.run(code, f"<cell {req.get('id', 0)}>")
        except BaseException as e:  # never let one cell kill the session
            result = {'stdout': '', 'stderr': f'{type(e).__name__}: {e}\n',
                      'exitCode': 1, 'images': []}
        result['id'] = req.get('id') if isinstance(req, dict) else None
        sys.stdout.write(json.dumps(result) + '\n')
        sys.stdout.flush()


if __name__ == '__main__':
    main()
