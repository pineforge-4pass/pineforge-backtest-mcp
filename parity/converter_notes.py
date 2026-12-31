"""What the converter warns of in a script that it takes. The release image prints none of it: it writes the C++ and nothing beside it.

    converter_notes.py < strategy.pine

Runs in the release image, on the converter that lies there, without a network. Writes one JSON list to stdout, in the converter's own
order: {"code": "PF-W2014", "line": 5, "message": ..., "hint": ... or null}. The hint is the converter's own for this place, else what it
says of the code in general. Only what the converter itself calls a warning; what it calls a note, such as that a plot has no effect in a
backtest, is left out. Of a script that it refuses the list is empty: the run says why, and better. A converter that can't be asked in this
way ends the program with an error, and the server says that the list could not be read.
"""

import json
import os
import sys

sys.path.insert(0, os.path.join(os.environ.get("PINEFORGE_PREFIX", "/opt/pineforge"), "pycodegen"))


def notes(source: str) -> list:
    from pineforge_codegen import diagnostics_catalog, transpile_full
    from pineforge_codegen.errors import CompileError

    try:
        found = transpile_full(source, filename="strategy.pine")["diagnostics"]
    except CompileError:
        return []
    general = diagnostics_catalog()["codes"]
    return [{"code": one.code, "line": one.location.line if one.location else None, "message": one.message,
             "hint": one.hint or general.get(one.code, {}).get("explanation")}
            for one in found if one.level.value == "warning"]


if __name__ == "__main__":
    json.dump(notes(sys.stdin.buffer.read().decode("utf-8")), sys.stdout)
