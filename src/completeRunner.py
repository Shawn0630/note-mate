"""Python code completion for notebook cells (Jedi, static analysis only).

Usage: python3 completeRunner.py <input.json> <output.json>
  input.json:  {"code": "...", "line": 1, "column": 0}
               line is 1-based, column is 0-based chars-before-cursor on
               that line (Jedi's own convention).
  output.json: {"completions": [{"name", "type", "description"}]}
               Jedi's order, capped at 50.

Static analysis only: Jedi never executes the code, so completing can
never run user code or produce side effects. The notebook's repo files
are staged as the working directory (like /api/execute), and the CWD
goes on sys.path first so project-local imports resolve.

Never crashes the caller: a Jedi timeout (8s alarm), a missing Jedi,
or any other failure writes {"completions": [], "error": ...} and
exits 0 — completion must never break typing.
"""

import json
import os
import signal
import sys

MAX_COMPLETIONS = 50
TIMEOUT_SECONDS = 8


class _CompletionTimeout(Exception):
    pass


def _on_alarm(signum, frame):
    raise _CompletionTimeout()


def complete(code, line, column):
    """Jedi completions at (line, column); [] on any failure."""
    # Defensive clamp: Jedi raises on out-of-range positions.
    lines = code.split('\n')
    line = max(1, min(int(line), len(lines)))
    column = max(0, min(int(column), len(lines[line - 1])))
    import jedi
    # path= puts the CWD on Jedi's sys.path (project-local imports
    # resolve); the file itself need not exist.
    script = jedi.Script(code, path=os.path.join(os.getcwd(), 'snippet.py'))
    out = []
    for c in script.complete(line, column)[:MAX_COMPLETIONS]:
        try:
            desc = c.description or ''
        except Exception:
            desc = ''
        # Jedi's description often restates the type ('module codecs',
        # 'class Foo') — drop a leading type word, and drop the
        # description entirely when it only repeats the name, so the
        # popup row reads 'codecs · module' instead of
        # 'codecs · module · module codecs'.
        parts = desc.split(None, 1)
        if parts and parts[0].lower() == c.type.lower():
            desc = parts[1] if len(parts) > 1 else ''
        if desc == c.name:
            desc = ''
        out.append({
            'name': c.name,
            'type': c.type,
            'description': desc,
        })
    return out


def main():
    input_path, output_path = sys.argv[1], sys.argv[2]
    with open(input_path, 'r', encoding='utf-8') as f:
        req = json.load(f)
    code = req.get('code', '')
    if not isinstance(code, str):
        code = ''
    line = req.get('line', 1)
    column = req.get('column', 0)

    # The run's working directory is first on sys.path (repo files are
    # staged there, like /api/execute) so local modules complete too.
    workdir = os.getcwd()
    if workdir not in sys.path:
        sys.path.insert(0, workdir)

    completions = []
    error = None
    try:
        signal.signal(signal.SIGALRM, _on_alarm)
        signal.alarm(TIMEOUT_SECONDS)
        try:
            completions = complete(code, line, column)
        finally:
            signal.alarm(0)
    except _CompletionTimeout:
        error = 'completion timed out'
    except ImportError:
        error = 'jedi is not installed'
    except Exception as e:  # noqa: BLE001 — completion never crashes
        error = str(e)[:500]

    with open(output_path, 'w', encoding='utf-8') as f:
        json.dump({'completions': completions, 'error': error}, f)


if __name__ == '__main__':
    main()
