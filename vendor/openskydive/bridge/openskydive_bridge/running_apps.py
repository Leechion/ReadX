"""Prints the names of the running apps, one JSON list, for the Private mode picker."""

import json
from typing import Iterable, Mapping


def running_names(apps: Iterable[Mapping[str, object]]) -> list[str]:
    """The display names computer.app() accepts, of the running apps, in the catalogue's order."""
    names = (app.get("display_name") for app in apps if app.get("is_running") is True)
    return list(dict.fromkeys(name for name in names if isinstance(name, str) and name != ""))


def main() -> None:
    from computer_use import Computer

    with Computer() as computer:
        print(json.dumps(running_names(computer.list_apps())))


if __name__ == "__main__":
    main()
