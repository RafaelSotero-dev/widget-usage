#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
project_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
output_dir=${1:-"$project_dir/dist"}
mkdir -p "$output_dir"

python3 - "$project_dir/extension" "$output_dir/widget-usage@local.shell-extension.zip" <<'PY'
import pathlib
import sys
import zipfile

source_dir = pathlib.Path(sys.argv[1])
package_path = pathlib.Path(sys.argv[2])
files = (
    "metadata.json",
    "extension.js",
    "presentation.js",
    "stylesheet.css",
    "assets/widget-usage-symbolic.svg",
)

with zipfile.ZipFile(package_path, "w", compression=zipfile.ZIP_DEFLATED) as package:
    for relative_path in files:
        path = source_dir / relative_path
        if not path.is_file():
            raise SystemExit(f"missing extension source: {relative_path}")
        package.write(path, relative_path)
PY

printf '%s\n' "GNOME extension package written to $output_dir/widget-usage@local.shell-extension.zip"
