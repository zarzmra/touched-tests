# Security Policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub Security Advisories
("Report a vulnerability" in the repository Security tab). Do not open a public
issue with exploit details, tokens, passwords, or private configuration.

Include the affected version, reproduction steps with fictional data, and impact.

## Scope and limitations

touched-tests is a local developer tool. It is not a certified security product and does
not guarantee detection of every problem. It never transmits your configuration
or code to external services.

## Development-only advisories

`pnpm audit` (all dependencies) reports moderate advisories for `glob` and
`minimatch` reached only through `jest` (`babel-plugin-istanbul` →
`test-exclude`), a development dependency used to test the Jest integration.
They are not part of the published package (`pnpm audit --prod` is clean).
The fixed versions are new majors (`glob` ≥ 14.0.6, `minimatch` ≥ 11.0.8)
that even the latest `test-exclude` (8.0.0) does not accept, so they are not
forced with `overrides`; they will be picked up when Jest updates.
