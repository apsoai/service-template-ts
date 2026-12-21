@issue-56
Feature: Upgrade to NestJS 11, Apollo Server 5 and current OpenTelemetry, and gate CI on npm audit
  As a developer who scaffolds a service from the TypeScript template
  I want the template on supported framework versions with no high production advisories
  So that a new service starts without known high or critical vulnerabilities

  @e2e @smoke @positive
  Scenario: [56.1] Install the template with NestJS 11, Apollo Server 5 and OpenTelemetry 2 without peer conflicts
    When I run "npm ci --dry-run --ignore-scripts" in the repo root
    Then the command exits with status 0
    And the output does not contain "ERESOLVE"
    And ".npmrc" does not set "legacy-peer-deps" or "force"
    And "package-lock.json" resolves "@nestjs/core" to a version in "^11"
    And "package-lock.json" resolves "@apollo/server" to a version in "^5"
    And "package-lock.json" resolves "@opentelemetry/sdk-node" to a version in "^0.223.0"
    And "package.json" lists "@as-integrations/express5" at "^1.1.2" in "dependencies"

  @e2e @regression @positive
  Scenario: [56.2] Declare the @apso packages that accept NestJS 11 as a peer
    Given "package.json" lists the service dependencies
    When the test reads "@apso/crud", "@apso/crud-typeorm", "@apso/mcp" and "@apso/logging" from "package.json"
    Then "@apso/crud" is "^1.5.0" and "@apso/crud-typeorm" is "^1.5.0"
    And "@apso/mcp" is "^0.5.0" and "@apso/logging" is "^0.2.0"
    And the dependency validator in "src/config/apso-deps.spec.ts" reports no error

  @e2e @critical @positive
  Scenario: [56.3] Report zero high or critical production advisories on a fresh install
    When I run "npm audit --omit=dev --audit-level=high --json" in the repo root
    Then the command exits with status 0
    And "metadata.vulnerabilities.high" is 0
    And "metadata.vulnerabilities.critical" is 0
    And the report has no "handlebars" entry with severity "critical"

  @api @critical @positive
  Scenario: [56.4] Serve REST requests after the upgrade to NestJS 11
    Given the REST Note CRUD fixture boots on the pglite database through configureNestApp
    And the "notes" table has rows with title "First", "Second" and "Third"
    When I GET "/notes?filter=title||$eq||First"
    Then the response status is 200
    And the response body has exactly 1 row with title "First"
    And GET "/notes?filter=title||$ne||First&filter=title||$ne||Second" returns exactly 1 row with title "Third"
    And GET "/health" returns status 200 with text "I am up!"
    And GET "/_docs-json" returns status 200 with an "openapi" field

  @api @regression @positive
  Scenario: [56.5] Boot the GraphQL app module with Apollo Server 5
    Given a temporary ".apsorc" sets "apiType" to "graphql" through useTempApsorc
    When I POST "/graphql" with query "{ health }"
    Then the response status is 200
    And the response has no "errors" field
    And a create and a list query on the Note GraphQL fixture return the created note
    And "src/app.module.graphql.ts" has no change other than the imports the new package versions require

  @api @regression @positive
  Scenario: [56.6] Export traces with the OpenTelemetry 2 SDK
    Given OTEL_ENABLED is "true" and an in-memory span exporter is wrapped by wrapTraceExporter
    When src/tracing.ts is imported and startTracing() runs
    Then the SDK starts without an error
    And an exported span has resource attribute "service.name" set to the resolved service name
    And an exported pg span has no "db.statement" attribute

  @e2e @critical @negative
  Scenario: [56.7] Fail the audit when a production dependency has a high advisory
    Given the fixture "test/fixtures/audit/prod-high" lists "lodash" at "4.17.20" in "dependencies"
    When I run "npm audit --omit=dev --audit-level=high --package-lock-only --json" in the fixture directory
    Then the command exits with a status other than 0
    And the JSON report has a "lodash" entry with severity "high" or "critical"
    And the JSON report has no "error" field

  @e2e @regression @edge-case
  Scenario: [56.8] Pass the audit when only dev dependencies have advisories
    Given the fixture "test/fixtures/audit/dev-only" lists "lodash" at "4.17.20" in "devDependencies" only
    And "npm audit --audit-level=high --package-lock-only --json" in the fixture directory reports a "lodash" entry with severity "high" or "critical"
    When I run "npm audit --omit=dev --audit-level=high --package-lock-only --json" in the fixture directory
    Then the command exits with status 0
    And the JSON report has no "lodash" entry
    And the JSON report has no "error" field

  @e2e @critical @security
  Scenario: [56.9] Run the audit step in CI before the build with no bypass
    When I read ".github/workflows/ci.yml" in the repo root
    Then a step runs "npm audit --omit=dev --audit-level=high"
    And that step comes after "Install dependencies" and before "Build"
    And that step does not set "continue-on-error"
    And the run line does not contain "|| true"

  @e2e @critical @positive
  Scenario: [56.10] Pass the existing CI checks on the upgraded packages
    When the "CI/CD" workflow executes on GitHub Actions
    Then "npm run lint", the type check, "npm run build", "npm run test" and "npm run test:e2e" pass on Node 22.x and Node 24.x

  @e2e @critical @positive
  Scenario: [56.11] Start the built service from a production-only install
    Given "npm run build" has written "dist/main.js"
    And a temporary directory holds "dist", "package.json" and "package-lock.json" after "npm ci --omit=dev --ignore-scripts"
    When I start "node dist/main.js" in that directory with DATABASE_TYPE "pglite" and DATABASE_SYNC "true"
    Then GET "/health" returns status 200 with text "I am up!"
    And the process log has no "Cannot find module" error
