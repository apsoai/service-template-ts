@issue-68
Feature: Align @apso/crud and @apso/mcp ranges with CLI minimums
  As a developer who scaffolds an Apso TypeScript service
  I want package.json and package-lock.json to match the CLI minimum ranges for @apso/crud and @apso/mcp
  So that a fresh install gets tenant-safe CRUD packages and /mcp/internal support

  @api @smoke @positive
  Scenario: [68.1] Declare each @apso/crud and @apso/mcp range at or above the CLI minimum
    Given "package.json" lists the service dependencies
    When the dependency validator checks "package.json" against the CLI minimums
    Then the validator accepts the manifest with zero errors
    And "@apso/crud" is "^1.5.0"
    And "@apso/crud-core" is "^1.3.0"
    And "@apso/crud-typeorm" is "^1.5.0"
    And "@apso/crud-request" starts at or above "1.0.1"
    And "@apso/postgrest-request" is "^1.1.0"
    And "@apso/mcp" is "^0.5.0"

  @api @critical @positive
  Scenario: [68.2] Resolve every @apso/* package in package-lock.json inside its declared range
    Given "package.json" and "package-lock.json" are loaded from the repo root
    When the dependency validator checks all "@apso/*" entries in "package-lock.json"
    Then the validator accepts the lockfile with zero errors
    And "packages[''].dependencies" in "package-lock.json" matches each "@apso/*" range in "package.json"
    And each top-level "node_modules/@apso/*" entry resolves to a version inside its declared range
    And each consumer "@apso/*" dependency resolves upward through nested and ancestor lockfile entries to a version inside its consumer range

  @api @critical @positive
  Scenario: [68.3] Resolve @apso/mcp to a 0.5.x version that supports /mcp/internal
    Given "package-lock.json" and the installed "@apso/mcp" package are present
    When the test reads the locked "@apso/mcp" version and imports "@apso/mcp"
    Then the locked "@apso/mcp" version is at least "0.5.0" and less than "0.6.0"
    And the exported constant "MCP_INTERNAL_AUTH" from "@apso/mcp" equals "APSO_MCP_INTERNAL_AUTH"

  @e2e @critical @positive
  Scenario: [68.4] Pass clean install, lint, type check, build, and tests with the updated @apso packages
    When I run "npm ci --dry-run --ignore-scripts" in the repo root
    Then the command exits with code 0
    And the output does not contain "ERESOLVE"
    When I run "npm run lint" in the repo root
    Then the command exits with code 0
    When I run "./node_modules/.bin/tsc --noEmit --listFiles -p tsconfig.json" in the repo root
    Then the command exits with code 0
    And the listed files include "src/config/apso-deps.spec.ts"
    When I run "npm run build" in the repo root
    Then the command exits with code 0
    And no file under "dist" has a name ending in "spec.js"
    When I run "npm test" in the repo root
    Then the command exits with code 0

  @api @regression @edge-case
  Scenario: [68.5] Keep @apso/crud-request at ^1.0.2 and @apso/postgrest-request at ^1.1.0
    Given "package.json" lists the service dependencies
    When the test reads "@apso/crud-request" and "@apso/postgrest-request" from "package.json"
    Then "@apso/crud-request" equals "^1.0.2"
    And "@apso/postgrest-request" equals "^1.1.0"
    And "@apso/logging" equals "^0.2.0"

  @api @critical @negative
  Scenario Outline: [68.6] Reject a declared @apso/* range below the CLI minimum
    Given a test manifest declares "<package>" at "<range>" and keeps all other CLI minimums
    When the dependency validator checks the test manifest against the CLI minimums
    Then the validator reports an error naming "<package>" and "<minimum>"

    Examples:
      | package                 | range  | minimum |
      | @apso/crud              | ^1.1.0 | 1.2.0   |
      | @apso/crud-core         | ^1.1.0 | 1.2.0   |
      | @apso/crud-typeorm      | ^1.1.2 | 1.2.0   |
      | @apso/crud-request      | ^1.0.0 | 1.0.1   |
      | @apso/postgrest-request | ^1.0.9 | 1.1.0   |
      | @apso/mcp               | ^0.2.0 | 0.3.0   |

  @api @critical @negative
  Scenario Outline: [68.7] Reject a lockfile @apso/* version outside its declared range
    Given a test manifest declares "<package>" at "<range>"
    And a test lockfile declares consumer "<consumer>" requiring "<package>" at "<range>"
    And the lockfile resolves "<entry>" to version "<version>"
    When the dependency validator checks the test lockfile against the test manifest
    Then the validator reports an error naming "<package>" and "<version>"

    Examples:
      | package         | consumer                | entry                                                | range  | version |
      | @apso/crud      |                         | node_modules/@apso/crud                              | ^1.2.0 | 1.1.0   |
      | @apso/mcp       |                         | node_modules/@apso/mcp                               | ^0.3.0 | 0.4.0   |
      | @apso/crud-core | node_modules/@apso/crud | node_modules/@apso/crud/node_modules/@apso/crud-core | ^1.2.0 | 1.1.0   |
      | @apso/crud-core | node_modules/@apso/crud | node_modules/@apso/crud-core                         | ^1.2.0 | 1.1.0   |

  @api @critical @security
  Scenario Outline: [68.8] Refuse a lockfile that resolves @apso/crud or @apso/mcp packages below the security minimum
    Given a test manifest declares the CLI minimum ranges for all "@apso/*" packages
    And a test lockfile has "<entry>" at version "<version>" for "<package>"
    When the dependency validator checks every installed copy against the security minimums
    Then the validator refuses the lockfile with an error naming "<package>" and "<minimum>"

    Examples:
      | package            | entry                                                | version | minimum |
      | @apso/crud         | node_modules/@apso/crud                              | 1.1.0   | 1.2.0   |
      | @apso/crud-core    | node_modules/@apso/crud/node_modules/@apso/crud-core | 1.1.0   | 1.2.0   |
      | @apso/crud-typeorm | node_modules/@apso/crud-typeorm                      | 1.1.2   | 1.2.0   |
      | @apso/mcp          | node_modules/@apso/mcp                               | 0.2.0   | 0.3.0   |

  @api @critical @negative
  Scenario Outline: [68.9] Reject missing @apso/* declarations, missing lockfile entries, and invalid versions
    Given a test fixture represents case "<case>" for "<package>"
    When the dependency validator checks the test manifest and test lockfile
    Then the validator reports an error naming "<package>"

    Examples:
      | case                         | package    |
      | missing-manifest-dependency  | @apso/mcp  |
      | missing-root-lock-dependency | @apso/crud |
      | missing-lockfile-entry       | @apso/mcp  |
      | invalid-lockfile-version     | @apso/crud |

  @api @critical @negative
  Scenario Outline: [68.10] Reject unsupported semver syntax, prereleases, and upper-boundary violations
    Given a test manifest declares "@apso/mcp" at "<range>" and a lockfile resolves it to "<version>"
    When the dependency validator checks the test manifest and test lockfile
    Then the validator reports an error naming "@apso/mcp"

    Examples:
      | range               | version       |
      | >=0.3.0             | 0.3.0         |
      | ~0.3.0              | 0.3.0         |
      | ^0.3.0 \|\| ^0.4.0  | 0.3.0         |
      | ^0.3.0-alpha.1      | 0.3.0-alpha.1 |
      | file:../mcp         | 0.3.0         |
      | ^0.3.0              | 0.3.0-rc.1    |
      | ^0.3.0              | 0.4.0         |
      | ^0.0.1              | 0.0.2         |

  @e2e @critical @positive
  Scenario: [68.11] Pass real npm ci without peer dependency overrides and npm run test:e2e
    When I run "npm ci" in the repo root
    Then the command exits with code 0
    And the output does not contain "ERESOLVE"
    And ".npmrc" does not set "legacy-peer-deps" or "force"
    When I run "npm run test:e2e" in the repo root
    Then the command exits with code 0

  @api @critical @positive
  Scenario: [68.12] Serve /mcp/internal through configureNestApp and enforce MCP_INTERNAL_AUTH
    Given a test Nest module has a controller route decorated with "@McpTool()" named "ping_tool"
    And the test Nest module provides "MCP_INTERNAL_AUTH" that accepts only header "x-api-key" equal to "test-internal-key"
    And the test Nest module provides no "MCP_AUTH" token
    When the test app boots with "configureNestApp"
    And I send POST "/mcp" with JSON-RPC "tools/list"
    Then the response status is 404
    When I send POST "/mcp/internal" with JSON-RPC "tools/list" and no "x-api-key" header
    Then the response status is 401
    When I send POST "/mcp/internal" with JSON-RPC "tools/list" and header "x-api-key" "test-internal-key"
    Then the response status is 200
    And the response body contains "ping_tool"
