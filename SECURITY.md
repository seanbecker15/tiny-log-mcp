# Security

Please [report vulnerabilities privately](https://github.com/seanbecker15/tiny-log-mcp/security/advisories/new)
instead of opening an issue. Include the version, your setup and the steps to reproduce.

Fixes go into the latest release. Older versions are not patched.

The [security boundaries](docs/reference.md#security-boundaries) describe what tiny-log protects
against. A way for a website to read logs, or to crash or stall the listener, is a vulnerability.
Reading logs from a program on the same machine, or over a network address you chose to bind, is
expected.
