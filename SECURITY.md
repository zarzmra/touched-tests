# Security Policy

## Reporting a vulnerability

Please report security issues privately through GitHub's private vulnerability reporting for this repository. Do not open a public issue until the report has been reviewed.

Include:
- affected version
- steps to reproduce
- impact

## In scope

- Path traversal or arbitrary file read when analyzing repositories
- Command injection through git or test runner arguments
- Exposure of secrets present in the working tree that the tool should not print or log

## Out of scope

- Running the tool on untrusted repositories (the tool executes local test runners; treat untrusted code as untrusted)
- Denial of service via extremely large repositories (practical limits apply)

## Supported versions

Only the latest release receives security fixes.

Maintained by zarzmra.
