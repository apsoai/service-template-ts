@issue-53
Feature: Do not record SQL statement text on database spans by default
  As an Apso service owner whose traces export to an Apso collector
  I want SQL statement text, bound query parameters, and database error literals stripped from exported spans unless APSO_TRACE_SQL is truthy
  So that customer data in SQL queries and errors is not leaked in traces

  Background:
    Given OpenTelemetry spans are exported through wrapTraceExporter in "src/tracing.ts"

  @api @critical @security
  Scenario: [53.1] Strip db.statement, db.query.text, and bound parameter attributes from exported database spans by default
    Given APSO_TRACE_SQL is unset
    When PgInstrumentation is registered before loading pg and a pg Client runs literal query "SELECT * FROM users WHERE email = 'alice@example.com'" and parameterized query "SELECT * FROM users WHERE email = $1" with parameter "alice@example.com"
    And a database span with attribute "db.system.name" "postgresql", attribute "db.query.text" "SELECT * FROM users WHERE email = 'alice@example.com'", attribute "db.postgresql.values" ["alice@example.com"], and attribute "db.query.parameter.0" "alice@example.com" is exported
    Then exactly 2 pg spans and 1 synthetic database span are exported
    And none of the exported spans have attribute "db.statement", "db.query.text", "db.postgresql.values", or any "db.query.parameter." attribute
    And the JsonTraceSerializer OTLP JSON output contains no "alice@example.com"

  @api @smoke @positive
  Scenario: [53.2] Keep database span name, timing, and non-statement attributes when SQL capture is off
    Given APSO_TRACE_SQL is unset
    When PgInstrumentation is registered before loading pg and a pg Client connected to database "appdb" runs query "SELECT id FROM users WHERE email = 'alice@example.com'"
    Then exactly 1 pg span is exported with name "pg.query:SELECT appdb"
    And the exported span has attribute "db.system.name" equal to "postgresql" and attribute "db.namespace" equal to "appdb"
    And the exported span endTime is at or after startTime, duration is non-negative, and startTime, endTime, duration, resource, instrumentationLibrary, and spanContext match the original span

  @api @critical @security
  Scenario: [53.3] Strip database error text from DB spans, attribute-limited DB spans, and propagated NestJS DB errors when SQL capture is off
    Given APSO_TRACE_SQL is unset
    When a pg Client query fails with error "duplicate key value violates unique constraint: Key (email)=(alice@example.com) already exists"
    And a failing pg span is recorded under OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT=0 so all attributes are dropped while instrumentationLibrary.name is "@opentelemetry/instrumentation-pg"
    And a database span with attribute "db.system.name" "postgresql" records error status "Key (email)=(alice@example.com) already exists" and an exception event for that error
    And a NestJS handler span with attribute "component" "@nestjs/core" records status and exception event for a TypeORM QueryFailedError whose message is "Key (email)=(alice@example.com) already exists"
    Then all 4 exported spans keep status code ERROR with status message undefined
    And each exported exception event removes "exception.message" and "exception.stacktrace"
    And each exported exception event on a span that is not from "@opentelemetry/instrumentation-pg" keeps attribute "exception.type"
    And the JsonTraceSerializer OTLP JSON output for all 4 spans contains no "alice@example.com"

  @api @critical @positive
  Scenario: [53.4] Preserve SQL statement attributes and DB error details when APSO_TRACE_SQL is true
    Given APSO_TRACE_SQL is "true"
    When PgInstrumentation is registered before loading pg and a pg Client runs query "SELECT * FROM users WHERE email = 'alice@example.com'"
    And a database span with attribute "db.system.name" "postgresql", attribute "db.query.text" "SELECT 1", status message "db error", and an exception event is exported
    Then the exported pg span has attribute "db.query.text" containing "alice@example.com"
    And the exported database span preserves attribute "db.query.text" "SELECT 1", status message "db error", and "exception.message"

  @api @regression @negative
  Scenario Outline: [53.5] Keep SQL statement capture off when APSO_TRACE_SQL has a falsy or unrecognized value
    Given APSO_TRACE_SQL is "<value>"
    When PgInstrumentation is registered before loading pg and a pg Client runs query "SELECT * FROM users WHERE email = 'alice@example.com'"
    And a database span with attribute "db.system.name" "postgresql" and attribute "db.query.text" "SELECT 1" is exported
    Then exactly 1 pg span and 1 synthetic database span are exported
    And neither exported span has attribute "db.statement" or "db.query.text"

    Examples:
      | value  |
      | false  |
      | 0      |
      | no     |
      |        |
      | on     |
      | random |

  @api @regression @edge-case
  Scenario Outline: [53.6] Enable SQL statement capture for all case-insensitive truthy APSO_TRACE_SQL values
    Given APSO_TRACE_SQL is "<value>"
    When PgInstrumentation is registered before loading pg and a pg Client runs query "SELECT * FROM users WHERE email = 'alice@example.com'"
    Then exactly 1 pg span is exported with attribute "db.query.text" containing "alice@example.com"

    Examples:
      | value |
      | true  |
      | TRUE  |
      |  Yes  |
      | yes   |
      | 1     |

  @api @regression @edge-case
  Scenario: [53.7] Leave non-database spans and their non-DB error messages unchanged when SQL capture is off
    Given APSO_TRACE_SQL is unset
    When an HTTP span with attribute "http.route" "/api/users", status code ERROR with message "boom", and an exception event for Error("boom") is exported
    Then the exported HTTP span keeps attribute "http.route" equal to "/api/users"
    And the exported HTTP span keeps status code ERROR with status message "boom"
    And the exported HTTP span exception event keeps "exception.message" equal to "boom"

  @api @regression @edge-case
  Scenario: [53.8] Forward export results, forceFlush, and shutdown without mutating original spans
    Given APSO_TRACE_SQL is unset
    And an inner SpanExporter whose export callback returns ExportResultCode.FAILED with error "collector down", whose forceFlush rejects with "flush failed", and whose shutdown rejects with "collector down"
    When wrapTraceExporter exports a batch containing one database span with "db.query.text" "SELECT 1" and status message "db err" and one non-database span with "http.route" "/health"
    Then the inner SpanExporter receives 2 spans with "db.query.text" and DB status message stripped from the first span
    And the original input database span still retains attribute "db.query.text" "SELECT 1" and status message "db err"
    And the export callback receives ExportResultCode.FAILED with error "collector down"
    And wrapTraceExporter.forceFlush() rejects with "flush failed" and wrapTraceExporter.shutdown() rejects with "collector down"

  @api @critical @security
  Scenario: [53.9] Sanitize unsafe database span names containing inline SQL literals or newlines when SQL capture is off
    Given APSO_TRACE_SQL is unset
    When PgInstrumentation is registered before loading pg and a pg Client connected to database "appdb" runs compact query "SELECT('alice@example.com')" and multiline query "SELECT\n* FROM users WHERE email = 'alice@example.com'"
    Then 2 pg spans are exported and neither exported span name contains "alice@example.com" case-insensitively
    And both exported spans have safe span name "pg.query:SELECT appdb"

  @api @smoke @positive
  Scenario: [53.10] Wire wrapTraceExporter and enhancedDatabaseReporting false in startTracing when tracing is enabled
    Given OTEL_ENABLED is "true" and APSO_TELEMETRY is unset
    And @opentelemetry/sdk-node and @opentelemetry/exporter-trace-otlp-http are mocked in an isolated Jest module registry
    When src/tracing.ts is imported and startTracing() runs
    Then NodeSDK is constructed with a traceExporter produced by wrapTraceExporter wrapping the OTLPTraceExporter instance
    And getNodeAutoInstrumentations configures @opentelemetry/instrumentation-pg with enhancedDatabaseReporting false
