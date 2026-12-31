# Security Policy

## Supported Versions

Only the latest release on the default branch receives security fixes.

## Reporting a Vulnerability

Please do not open public issues for security vulnerabilities.
Report suspected vulnerabilities privately via GitHub Security Advisories on
`github.com/jsogarro/exhibit` with reproduction steps, affected versions, and
impact details. We acknowledge reports within 5 business days.

## Scope Notes

- Keep API keys out of source control and logs; supply credentials via
  environment variables or `<VAR>_FILE` paths.
- Local builds are intended for loopback-only single-user operation.
