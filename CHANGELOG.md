# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Clean-room project configuration, Node 24 toolchain, and multi-tier test setup (unit, contract, integration, api-e2e, browser).
- Configuration schema (`core/config`) with `X_FILE` support, typo warnings, secret redaction, and `chart-search config print` CLI.
- Core statistical helpers (`wilson`, `pairedOutcome`, `adopt`) in `core/domain/stats.ts`.
- Release hygiene gates: `check:boundaries`, `check:licences`, `check:secrets`, `check:coverage`, `check:criteria`, `check:test-diff`, `mutation-replay`, `release:check`, and `release-export.sh`.
- Apache-2.0 `LICENSE`, `NOTICE`, `THIRD_PARTY_LICENSES`, `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, and PDF/sample-corpus manifests.
