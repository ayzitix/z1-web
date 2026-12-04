# z1-web

Public web utilities for Z1 workers. The `com.z1.web` module exposes:

- `web.fetch` for reading a public page as text or Markdown.
- `stack.search` for searching Stack Exchange.
- `github.issues` for searching GitHub issues and pull requests.

Z1 CLI provides general web search and search status through its local Phrona tool. This module makes network requests through Z1's public-host broker.

## Install

```sh
z1 module propose ./module
z1 module approve com.z1.web@0.4.0
```

See the [module documentation](module/README.md) for tool arguments, configuration, and tests.
